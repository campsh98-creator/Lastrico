import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeOsmFeature } from "../scripts/osm/normalize.mjs";
import { createRoadIntelligenceIndex, scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { applyRoadEvidence, overlayRoadEvidence, validateRoadEvidence } from "../lib/road-evidence.ts";
import { evidenceFromRow } from "../lib/road-evidence-store.ts";

const coordinates = [[9.183,45.463], [9.183,45.464]];
const makeRoad = (surface) => normalizeOsmFeature({ id: 456, tags: { highway: "residential", surface, oneway: "yes" }, geometry: coordinates.map(([lon,lat]) => ({lon,lat})) }, {ingestedAt:"2026-11-28T00:00:00Z"}).segments[0];
const evidence = (overrides={}) => ({ id:"test:verified",segmentHash:null,coordinates,material:"cobblestone",status:"verified",source:"survey:test",confidence:.9,observedAt:null,ingestedAt:"2026-11-28T00:00:00Z",...overrides });

test("verified observations change real spatial scoring without changing OSM geometry/access/directions", () => {
  const road=makeRoad("asphalt"), base=createRoadIntelligenceIndex([road]);
  const overlay=overlayRoadEvidence(base,[evidence()]);
  const score=scoreRoadIntelligence(coordinates,overlay,12,"car");
  assert.ok(score.paveMeters > 90);
  assert.equal(scoreRoadIntelligence(coordinates,base,12,"car").paveMeters,0);
  const amended=applyRoadEvidence(road,[evidence()]);
  assert.deepEqual(amended.coordinates,road.coordinates);
  assert.deepEqual(amended.modeDirections,road.modeDirections);
  assert.deepEqual(amended.modeAccess,road.modeAccess);
  assert.equal(amended.surface.state,"conflicting");
  assert.equal(amended.surface.sourceId,"survey:test");
  assert.equal(amended.surface.observedAt,null);
});

test("pending, rejected, low confidence and GPS-only evidence cannot classify a surface", () => {
  const road=makeRoad("asphalt");
  for(const patch of [{status:"pending"},{status:"rejected"},{confidence:.3},{material:null,gpsEvidence:{fixes:[coordinates]}}]) {
    assert.equal(applyRoadEvidence(road,[evidence(patch)]),road);
  }
});

test("hash or geometric mismatch and parallel carriageway do not inherit a survey", () => {
  const road=makeRoad("asphalt");
  assert.equal(applyRoadEvidence(road,[evidence({segmentHash:"other-edge"})]),road);
  assert.equal(applyRoadEvidence(road,[evidence({coordinates: coordinates.map(([lon,lat])=>[lon+.0001,lat])})]),road);
  assert.equal(applyRoadEvidence(road,[evidence({coordinates:[coordinates[0],[9.183,45.4632]]})]),road);
});

test("smooth report does not silently erase conflicting OSM or survey stone", () => {
  const road=makeRoad("sett");
  const result=applyRoadEvidence(road,[evidence({material:"asphalt"})]);
  assert.equal(result.surfaceCategory,"confirmed_rough");
  assert.equal(result.surface.state,"conflicting");
  assert.ok(result.surface.conflicts.some(c=>c.value==="asphalt"));
});

test("invalid confidence, fabricated dates and invalid materials fail ingestion", () => {
  for(const patch of [{confidence:2},{observedAt:"not-a-date"},{material:"butter"},{source:""}]) assert.throws(()=>validateRoadEvidence(evidence(patch)));
});

test("CLI persists attributed surfaces and GPS across separate processes and reuses them after restart", () => {
  const dir=mkdtempSync(join(tmpdir(),"lastrico-evidence-"));
  try {
    const input=join(dir,"evidence.json"), file=join(dir,"roads.sqlite"), trace=join(dir,"trace.json");
    writeFileSync(input,JSON.stringify([evidence(),evidence({id:"pending",status:"pending",gpsEvidence:{reference:"original-attachment"}})]));
    const run=(command,path)=>execFileSync(process.execPath,["scripts/road-evidence.mjs",command,path,file],{cwd:new URL("../",import.meta.url),encoding:"utf8",stdio:"pipe"});
    run("import",input); run("import",input);
    writeFileSync(trace,JSON.stringify({schema:"lastrico-gps-trace",id:"gps-test",routes:[{coordinates}]}));
    run("trace",trace);
    writeFileSync(input,JSON.stringify(evidence({id:"pending",status:"verified",source:"survey:reviewer"})));
    run("review",input);
    assert.throws(()=>run("review",input),"verified history must not be overwritten");
    const db=new DatabaseSync(file);
    const rows=db.prepare("SELECT * FROM road_evidence ORDER BY id").all();
    assert.equal(rows.length,3);
    const saved=rows.map(evidenceFromRow);
    assert.equal(saved.find(e=>e.id.startsWith("gps:")).material,null);
    assert.equal(saved.find(e=>e.id.startsWith("gps:")).status,"pending");
    assert.equal(saved.find(e=>e.id.startsWith("gps:")).gpsEvidence.id,"gps-test");
    assert.equal(saved.find(e=>e.id==="pending").status,"verified");
    assert.equal(saved.find(e=>e.id==="pending").gpsEvidence.reference,"original-attachment");
    assert.match(saved.find(e=>e.id==="pending").source,/survey:reviewer.*survey:test/);
    assert.ok(scoreRoadIntelligence(coordinates,overlayRoadEvidence(createRoadIntelligenceIndex([makeRoad("asphalt")]),saved),12,"car").paveMeters>90);
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
