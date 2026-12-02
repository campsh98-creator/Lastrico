import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server.js";
import {
  D1_ROAD_PREDICTIONS_DDL,
  D1_ROAD_TILES_DDL,
  applyProbablePrediction,
  createD1OverlayIndex,
  d1RoadIntelligenceSource,
  getMetroTileKeysForCoordinates,
  loadD1RoadTiles,
  loadProbablePredictions,
} from "../lib/d1-road-tiles.ts";
import { createRoadIntelligenceIndex, EdgeMemo, scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { normalizeOsmFeature } from "../scripts/osm/normalize.mjs";
import { parseLocalDeparture } from "../lib/access-conditions.ts";
import { roadEvidenceSource } from "../lib/road-evidence-store.ts";
import { MILAN_METRO_COVERAGE_BOUNDS, metersOutsideSurfaceData } from "../lib/surface-coverage.ts";
import {
  CLI_RESERVED_PREVIEWS,
  FORBIDDEN_D1_IDS,
  FORBIDDEN_D1_NAMES,
  isolatedPreviewConfig,
  isolatedPreviewProblems,
} from "../scripts/preview-isolated-config.mjs";
import { loadApi, encodePolyline } from "./helpers/load-api.mjs";

const { GET } = await loadApi("app/api/routes/route.ts");

function sqliteToD1Adapter(db) {
  return {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { db.prepare(sql).run(...params); return { success: true }; },
      };
    },
  };
}

test("probable AI predictions never overwrite verified surfaces and never become confirmed", () => {
  const coords = [[9.265, 45.405], [9.267, 45.405]];
  const unknownRoad = normalizeOsmFeature({
    id: 70001, tags: { highway: "residential" }, geometry: coords.map(([lon, lat]) => ({ lon, lat })),
  }, { surfaceRules: "2026-11" }).segments[0];
  const verifiedAsphalt = normalizeOsmFeature({
    id: 70002, tags: { highway: "residential", surface: "asphalt" }, geometry: coords.map(([lon, lat]) => ({ lon, lat })),
  }, { surfaceRules: "2026-11" }).segments[0];

  const roughPred = {
    id: "ai:rough:70001", area: "milan", tileKey: "926_4540", osmWayId: 70001, segmentHash: null,
    coordinates: coords, material: "sett", verificationStatus: "probable", confidence: 0.91,
    source: "ai:panoramax:test", modelVersion: "v1", imageryLicense: "CC BY-SA 4.0",
    imageCount: 2, observedAt: "2025-06-01T10:00:00Z", ingestedAt: "2026-12-01T00:00:00Z",
  };
  const smoothPred = {
    ...roughPred, id: "ai:smooth:70001", material: "asphalt", confidence: 0.93,
  };

  // Verified OSM road ignores AI prediction completely
  assert.equal(applyProbablePrediction(verifiedAsphalt, [{ ...roughPred, osmWayId: 70002 }]), verifiedAsphalt);

  // Unknown road + high-confidence rough prediction => probable_rough only, NEVER confirmed_rough
  const probableRough = applyProbablePrediction(unknownRoad, [roughPred]);
  assert.equal(probableRough.surfaceCategory, "probable_rough");
  assert.equal(probableRough.surface.state, "inferred");
  assert.equal(probableRough.surface.authority, "inferred_heuristic");

  const roughScore = scoreRoadIntelligence(coords, createRoadIntelligenceIndex([probableRough]), 12, "car");
  assert.equal(roughScore.confirmedMeters, 0);
  assert.ok(roughScore.probableMeters > 100);
  assert.equal(roughScore.inferredProbableRoughMeters, roughScore.probableMeters);
  assert.deepEqual(roughScore.evidenceSeparation, {
    fieldVerifiedMeters: 0,
    osmClassifiedMeters: 0,
    aiPredictedMeters: roughScore.probableMeters,
    unknownMeters: 0,
  });

  // Unknown road + high-confidence smooth prediction => stays unknown surfaceCategory (never confirmed_smooth), tracks probableSmoothMeters separately
  const probableSmooth = applyProbablePrediction(unknownRoad, [smoothPred]);
  assert.equal(probableSmooth.surfaceCategory, "unknown");
  assert.equal(probableSmooth.surface.state, "inferred");
  const smoothScore = scoreRoadIntelligence(coords, createRoadIntelligenceIndex([probableSmooth]), 12, "car");
  assert.equal(smoothScore.smoothMeters, 0);
  assert.equal(smoothScore.unknownMeters, smoothScore.totalMeters);
  assert.ok((smoothScore.probableSmoothMeters ?? 0) > 100);
  assert.deepEqual(smoothScore.evidenceSeparation, {
    fieldVerifiedMeters: 0,
    osmClassifiedMeters: 0,
    aiPredictedMeters: smoothScore.probableSmoothMeters,
    unknownMeters: 0,
  });

  // OSM-classified asphalt is NOT field-verified
  const osmScore = scoreRoadIntelligence(coords, createRoadIntelligenceIndex([verifiedAsphalt]), 12, "car");
  assert.deepEqual(osmScore.evidenceSeparation, {
    fieldVerifiedMeters: 0,
    osmClassifiedMeters: osmScore.totalMeters,
    aiPredictedMeters: 0,
    unknownMeters: 0,
  });
});

test("D1 road_surface_tiles + predictions persist, load with SQLite, and evaluate conditional access", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(D1_ROAD_TILES_DDL);
    db.exec(D1_ROAD_PREDICTIONS_DDL);
    const coords = [[9.265, 45.405], [9.267, 45.405]];
    const condSeg = normalizeOsmFeature({
      id: 88001,
      tags: { highway: "trunk", surface: "asphalt", "vehicle:conditional": "no @ (22:00-06:00)" },
      geometry: coords.map(([lon, lat]) => ({ lon, lat })),
    }, { surfaceRules: "2026-11" }).segments[0];

    const payload = JSON.stringify({
      v: 1, names: ["Via Test"], surfaceVals: ["asphalt"],
      tagSets: [{ "vehicle:conditional": "no @ (22:00-06:00)" }],
      tuples: [[88001, 0, [9.265, 45.405, 9.267, 45.405], 2, 0, 0, 6, 0, 0, 3, 0]],
    });
    db.prepare(`INSERT INTO road_surface_tiles VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      "milan", "926_4540", payload, 1, Math.round(condSeg.lengthMeters), 0,
      "geofabrik:test", "ODbL 1.0", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
    );

    const adapter = sqliteToD1Adapter(db);
    const { tiles, status } = await loadD1RoadTiles("milan", ["926_4540", "bad; DROP TABLE"], adapter);
    assert.equal(status, "available");
    assert.equal(tiles.length, 1);

    const overlay = createD1OverlayIndex(createRoadIntelligenceIndex([]), tiles, []);
    const dayScore = scoreRoadIntelligence(coords, overlay, 12, "car", false, {
      departure: parseLocalDeparture("2026-12-01T14:00"),
    });
    assert.ok(dayScore.smoothMeters > 100);
    assert.equal(dayScore.timedClosureMeters, 0);

    const nightScore = scoreRoadIntelligence(coords, overlay, 12, "car", false, {
      departure: parseLocalDeparture("2026-12-01T23:00"),
    });
    assert.ok(nightScore.smoothMeters > 100);
    assert.ok((nightScore.timedClosureMeters ?? 0) > 100);

    // Graceful degradation when DB or tables are unavailable
    const missing = await loadProbablePredictions("milan", ["926_4540"], undefined);
    assert.equal(missing.status, "unavailable");
    assert.equal(missing.predictions.length, 0);
  } finally {
    db.close();
  }
});

test("/api/routes uses D1 metro tiles outside static bounds and exposes strict evidenceSeparation", async (t) => {
  const outerCoords = [[9.268, 45.402], [9.272, 45.402]]; // San Donato / outer SE Milan, outside static 117 tiles
  const trip = { status: 0, summary: { length: 0.35, time: 45 }, legs: [{ shape: encodePolyline(outerCoords), maneuvers: [] }] };
  const tileKeys = getMetroTileKeysForCoordinates(outerCoords, MILAN_METRO_COVERAGE_BOUNDS, 50);
  assert.ok(tileKeys.includes("926_4540") && tileKeys.includes("927_4540"));

  let now = Date.now() + 250_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(roadEvidenceSource, "load", async () => ({ evidence: [], status: "available" }));
  t.mock.method(d1RoadIntelligenceSource, "loadTiles", async (_area, keys) => ({
    status: "available",
    tiles: keys.map((tileKey) => ({
      area: "milan",
      tileKey,
      payload: {
        v: 1,
        names: ["Via Outer Metro", "Via Unknown Metro"],
        surfaceVals: ["asphalt"],
        tagSets: [],
        tuples: [
          [910001, 0, [9.268, 45.402, 9.270, 45.402], 2, 0, 0, 6, 0, 7, 5, -1],
          [910002, 1, [9.270, 45.402, 9.272, 45.402], 4, 0, -1, 6, 0, 7, 5, -1],
        ],
      },
      segmentCount: 2,
      knownMeters: 160,
      unknownMeters: 0,
      source: "geofabrik:nord-ovest-latest",
      license: "ODbL 1.0",
      sourceTimestamp: "2026-12-01T00:00:00Z",
      ingestedAt: "2026-12-01T00:00:00Z",
    })),
  }));
  t.mock.method(d1RoadIntelligenceSource, "loadPredictions", async () => ({
    status: "available",
    predictions: [{
      id: "ai:p443:910002",
      area: "milan",
      tileKey: "927_4540",
      osmWayId: null,
      segmentHash: null,
      coordinates: [[9.270, 45.402], [9.272, 45.402]],
      material: "asphalt",
      verificationStatus: "probable",
      confidence: 0.90,
      source: "ai:panoramax:v1",
      modelVersion: "v1",
      imageryLicense: "CC BY-SA 4.0",
      imageCount: 2,
      observedAt: "2025-06-01T00:00:00Z",
      ingestedAt: "2026-12-01T00:00:00Z",
    }],
  }));
  t.mock.method(globalThis, "fetch", async () => {
    now += 2000;
    return Response.json({ trip });
  });

  const res = await GET(new NextRequest(`http://localhost/api/routes?start=${outerCoords[0]}&end=${outerCoords[1]}&mode=car`));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.roadIntelligence.d1TilesStatus, "available");
  assert.ok(body.roadIntelligence.d1TilesLoaded > 0);
  assert.ok(body.fast.smoothSurfaceMeters > 100);
  assert.equal("verifiedMeters" in body.roadIntelligence.evidenceSeparation, false);
  assert.equal("probableMeters" in body.roadIntelligence.evidenceSeparation, false);
  assert.equal(body.roadIntelligence.evidenceSeparation.fieldVerifiedMeters, 0);
  assert.equal(body.roadIntelligence.evidenceSeparation.osmClassifiedMeters, body.fast.smoothSurfaceMeters);
  assert.ok(body.roadIntelligence.evidenceSeparation.aiPredictedMeters > 100);
  assert.equal(body.roadIntelligence.evidenceSeparation.unknownMeters, 0);
  assert.equal(metersOutsideSurfaceData(outerCoords, "milan", true), 0);
  assert.ok(metersOutsideSurfaceData(outerCoords, "milan", false) > 200);
});

test("preview-isolated-config accepts dedicated preview D1 and blocks pilot/442/production D1", () => {
  const base = {
    name: "lastrico", topLevelName: "lastrico", main: "index.js", no_bundle: true,
    compatibility_flags: ["nodejs_compat"],
    durable_objects: { bindings: [{ name: "ROUTE_ENGINE", class_name: "RouteEngine" }] },
    migrations: [{ tag: "v1-route-engine", new_sqlite_classes: ["RouteEngine"] }],
    assets: { directory: "../client" },
    d1_databases: [{ binding: "DB", database_name: "site-creator-d1", database_id: "50683df2-b9fe-41f3-b542-638c7392f4f9" }],
  };
  assert.ok(CLI_RESERVED_PREVIEWS.includes("lastrico-preview-442"));
  const validD1 = { databaseName: "lastrico-preview-443-d1", databaseId: "11111111-2222-4333-8444-555555555555" };
  const cfg = isolatedPreviewConfig(base, "lastrico-preview-443", validD1);
  assert.deepEqual(isolatedPreviewProblems(cfg, "lastrico-preview-443", validD1), []);
  for (const badName of FORBIDDEN_D1_NAMES) {
    assert.throws(() => isolatedPreviewConfig(base, "lastrico-preview-443", { databaseName: badName, databaseId: validD1.databaseId }));
  }
  for (const badId of FORBIDDEN_D1_IDS) {
    assert.throws(() => isolatedPreviewConfig(base, "lastrico-preview-443", { databaseName: validD1.databaseName, databaseId: badId }));
  }
});

test("verified road_evidence overrides AI probable predictions on D1-only segments and conflicting/paved tags stay protected", async () => {
  const coords = [[9.265, 45.405], [9.267, 45.405]];
  const tile = {
    area: "milan",
    tileKey: "926_4540",
    payload: {
      v: 1,
      names: ["Via Conflicting", "Via Paved", "Via Unknown"],
      surfaceVals: ["asphalt", "paved"],
      tagSets: [{ smoothness: "bad" }],
      // tuple 0: surface=asphalt, smoothness=bad -> kId=4 (unknown), svId=0, tagSetId=0 => conflicting!
      // tuple 1: surface=paved -> kId=4 (unknown), svId=1 => known paved!
      // tuple 2: untagged unknown -> kId=4, svId=-1 => unknown, eligible for verified road_evidence / AI probable
      tuples: [
        [950001, 0, [9.265, 45.405, 9.266, 45.405], 4, 0, 0, 6, 0, 7, 5, 0],
        [950002, 1, [9.266, 45.405, 9.267, 45.405], 4, 0, 1, 6, 0, 7, 5, -1],
        [950003, 2, [9.265, 45.406, 9.267, 45.406], 4, 0, -1, 6, 0, 7, 5, -1],
      ],
    },
    segmentCount: 3,
    knownMeters: 0,
    unknownMeters: 300,
    source: "geofabrik:test",
    license: "ODbL 1.0",
    sourceTimestamp: "2026-12-01T00:00:00Z",
    ingestedAt: "2026-12-01T00:00:00Z",
  };

  const aiPreds = [
    {
      id: "ai:950001", area: "milan", tileKey: "926_4540", osmWayId: 950001, segmentHash: null,
      coordinates: [[9.265, 45.405], [9.266, 45.405]], material: "sett", verificationStatus: "probable",
      confidence: 0.95, source: "ai:test", modelVersion: "v1", imageryLicense: "CC BY-SA 4.0",
      imageCount: 2, observedAt: null, ingestedAt: "2026-12-01T00:00:00Z",
    },
    {
      id: "ai:950002", area: "milan", tileKey: "926_4540", osmWayId: 950002, segmentHash: null,
      coordinates: [[9.266, 45.405], [9.267, 45.405]], material: "sett", verificationStatus: "probable",
      confidence: 0.95, source: "ai:test", modelVersion: "v1", imageryLicense: "CC BY-SA 4.0",
      imageCount: 2, observedAt: null, ingestedAt: "2026-12-01T00:00:00Z",
    },
    {
      id: "ai:950003", area: "milan", tileKey: "926_4540", osmWayId: 950003, segmentHash: null,
      coordinates: [[9.265, 45.406], [9.267, 45.406]], material: "asphalt", verificationStatus: "probable",
      confidence: 0.95, source: "ai:test", modelVersion: "v1", imageryLicense: "CC BY-SA 4.0",
      imageCount: 2, observedAt: null, ingestedAt: "2026-12-01T00:00:00Z",
    },
  ];

  const verifiedEv = [{
    id: "ev:950003", segmentHash: null, coordinates: [[9.265, 45.406], [9.267, 45.406]],
    material: "sett", status: "verified", source: "survey:field", confidence: 0.95,
    observedAt: null, ingestedAt: "2026-12-01T00:00:00Z",
  }];

  const overlay = createD1OverlayIndex(createRoadIntelligenceIndex([]), [tile], aiPreds, verifiedEv);

  // Conflicting & paved segments stay protected from AI overwrite
  const protectedScore = scoreRoadIntelligence(coords, overlay, 12, "car");
  assert.equal(protectedScore.paveMeters, 0);
  assert.equal(protectedScore.unknownMeters, protectedScore.totalMeters);

  // Verified road_evidence overrides AI smooth prediction on D1-only segment
  const evScore = scoreRoadIntelligence([[9.265, 45.406], [9.267, 45.406]], overlay, 12, "car");
  assert.ok(evScore.confirmedMeters > 100);
  assert.equal(evScore.probableSmoothMeters ?? 0, 0);

  // Empty tileKeys still reports available when DB exists
  const db = new DatabaseSync(":memory:");
  try {
    const emptyRes = await loadD1RoadTiles("milan", [], sqliteToD1Adapter(db));
    assert.equal(emptyRes.status, "available");
    assert.equal(emptyRes.tiles.length, 0);
  } finally {
    db.close();
  }
});

test("evidenceSeparation distinguishes field-verified, OSM-classified, AI-predicted, and unknown on mixed route", () => {
  const segA = [[9.265, 45.406], [9.267, 45.406]]; // ~156m field-verified
  const segB = [[9.267, 45.406], [9.269, 45.406]]; // ~156m OSM-classified
  const segC = [[9.269, 45.406], [9.271, 45.406]]; // ~156m AI-predicted
  const segD = [[9.271, 45.406], [9.273, 45.406]]; // ~156m unknown
  const tile = {
    area: "milan",
    tileKey: "926_4540",
    payload: {
      v: 1,
      names: ["Via A", "Via B", "Via C", "Via D"],
      surfaceVals: ["asphalt"],
      tagSets: [],
      tuples: [
        [960001, 0, [...segA[0], ...segA[1]], 4, 0, -1, 6, 0, 7, 5, -1],
        [960002, 1, [...segB[0], ...segB[1]], 2, 0, 0, 6, 0, 7, 5, -1],
        [960003, 2, [...segC[0], ...segC[1]], 4, 0, -1, 6, 0, 7, 5, -1],
        [960004, 3, [...segD[0], ...segD[1]], 4, 0, -1, 6, 0, 7, 5, -1],
      ],
    },
    segmentCount: 4,
    knownMeters: 156,
    unknownMeters: 468,
    source: "geofabrik:test",
    license: "ODbL 1.0",
    sourceTimestamp: "2026-12-01T00:00:00Z",
    ingestedAt: "2026-12-01T00:00:00Z",
  };
  const verifiedEv = [{
    id: "ev:960001", segmentHash: null, coordinates: segA,
    material: "sett", status: "verified", source: "survey:field", confidence: 0.95,
    observedAt: "2026-12-01T00:00:00Z", ingestedAt: "2026-12-01T00:00:00Z",
  }];
  const aiPreds = [{
    id: "ai:960003", area: "milan", tileKey: "927_4540", osmWayId: 960003, segmentHash: null,
    coordinates: segC, material: "asphalt", verificationStatus: "probable", confidence: 0.92,
    source: "ai:test", modelVersion: "v1", imageryLicense: "CC BY-SA 4.0",
    imageCount: 2, observedAt: null, ingestedAt: "2026-12-01T00:00:00Z",
  }];
  const overlay = createD1OverlayIndex(createRoadIntelligenceIndex([]), [tile], aiPreds, verifiedEv);
  const fullRoute = [segA[0], segB[0], segC[0], segD[0], segD[1]];
  const score = scoreRoadIntelligence(fullRoute, overlay, 12, "car");
  const sep = score.evidenceSeparation;
  assert.ok(sep.fieldVerifiedMeters > 100);
  assert.ok(sep.osmClassifiedMeters > 100);
  assert.ok(sep.aiPredictedMeters > 100);
  assert.ok(sep.unknownMeters > 100);
  assert.equal(sep.fieldVerifiedMeters + sep.osmClassifiedMeters + sep.aiPredictedMeters + sep.unknownMeters, score.totalMeters);
});

test("addD1Data signals change when tiles load without predictions so EdgeMemo is invalidated", () => {
  const coords = [[9.265, 45.405], [9.267, 45.405]];
  const overlay = createD1OverlayIndex(createRoadIntelligenceIndex([]), [], []);
  const memo = new EdgeMemo();

  const before = scoreRoadIntelligence(coords, overlay, 12, "car", false, { edgeMemo: memo });
  assert.equal(before.smoothMeters, 0);
  assert.equal(before.evidenceSeparation.unknownMeters, before.totalMeters);

  const newTile = {
    area: "milan",
    tileKey: "926_4540",
    payload: {
      v: 1,
      names: ["Via New D1"],
      surfaceVals: ["asphalt"],
      tagSets: [],
      tuples: [[970001, 0, [...coords[0], ...coords[1]], 2, 0, 0, 6, 0, 7, 5, -1]],
    },
    segmentCount: 1,
    knownMeters: 156,
    unknownMeters: 0,
    source: "geofabrik:test",
    license: "ODbL 1.0",
    sourceTimestamp: "2026-12-01T00:00:00Z",
    ingestedAt: "2026-12-01T00:00:00Z",
  };

  assert.equal(overlay.addD1Data([newTile], []), true);
  memo.clear();
  const after = scoreRoadIntelligence(coords, overlay, 12, "car", false, { edgeMemo: memo });
  assert.ok(after.smoothMeters > 100);
  assert.equal(after.evidenceSeparation.osmClassifiedMeters, after.smoothMeters);
  assert.equal(after.evidenceSeparation.unknownMeters, 0);
});
