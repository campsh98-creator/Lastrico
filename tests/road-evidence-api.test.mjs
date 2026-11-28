import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { roadEvidenceSource } from "../lib/road-evidence-store.ts";
import { loadApi, encodePolyline } from "./helpers/load-api.mjs";
import { mockRoadWays } from "./helpers/road-fixtures.mjs";

const { GET } = await loadApi("app/api/routes/route.ts");
const points = [[9.29,45.53],[9.295,45.53]];
const detour = [points[0],[9.29,45.531],[9.295,45.531],points[1]];
const trip = (coordinates,time) => ({status:0,summary:{length:1,time},legs:[{shape:encodePolyline(coordinates),maneuvers:[]} ]});
const observation = {id:"reviewed",segmentHash:null,coordinates:points,material:"cobblestone",status:"verified",source:"survey:fixture",confidence:.9,observedAt:null,ingestedAt:"2026-11-28T00:00:00Z"};

test("API uses verified persistent surfaces for scoring, candidate search and route selection", async t => {
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  mockRoadWays(t,[{id:9000501,tags:{highway:"residential",surface:"asphalt"},geometry:points.map(([lon,lat])=>({lon,lat}))},
    {id:9000502,tags:{highway:"residential",surface:"asphalt"},geometry:detour.map(([lon,lat])=>({lon,lat}))}]);
  t.mock.method(roadEvidenceSource,"load",async()=>({evidence:[observation],status:"available"}));
  const calls=[];
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    now+=2000;calls.push({url:String(url),init});
    assert.match(String(url),/valhalla/);
    return Response.json({trip:trip(calls.length===1?points:detour,calls.length===1?600:650)});
  });
  const response=await GET(new NextRequest(`http://localhost/api/routes?start=${points[0]}&end=${points[1]}&mode=car&avoid=maximum`));
  assert.equal(response.status,200);
  const data=await response.json();
  assert.ok(data.fast.paveMeters>300,JSON.stringify(data.fast));
  assert.ok(data.safe.paveMeters<data.fast.paveMeters);
  assert.equal(data.roadIntelligence.persistenceStatus,"available");
  assert.equal(data.roadIntelligence.verifiedObservationsLoaded,1);
  assert.ok(calls.length>=2,"persistent roughness must trigger a provider avoidance request");
  assert.match(JSON.stringify(calls.slice(1)),/linear_cost_factors|exclude_locations/,"new evidence must drive candidate generation, not just rescore a supplied alternate");
});

test("unavailable persistent evidence is explicitly disclosed while OSM remains usable",async t=>{
  let now=Date.now()+100000;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(roadEvidenceSource,"load",async()=>({evidence:[],status:"unavailable"}));
  t.mock.method(globalThis,"fetch",async()=>{now+=2000;return Response.json({trip:trip(points,600)});});
  const response=await GET(new NextRequest(`http://localhost/api/routes?start=${points[0]}&end=${points[1]}&mode=car`));
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.roadIntelligence.persistenceStatus,"unavailable");
  assert.match(data.dataNotice,/Archivio osservazioni non disponibile/);
});
