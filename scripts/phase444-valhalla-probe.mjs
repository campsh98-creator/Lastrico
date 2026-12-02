/**
 * Phase 4.44 Experiment A — Valhalla FOSSGIS Micro-Probe
 * Tests linear_cost_factors scaling, alternates with linear_cost_factors,
 * and native costing options (bicycle avoid_bad_surfaces / bicycle_type, auto/moto exclude_unpaved)
 * on public Milan benchmark coordinates (Brera -> Darsena, Duomo -> Isola, Barona -> Lodi TIBB).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractRoughSlices, buildLinearCostFactors } from "../lib/surface-aware-routing.ts";
import { normalizeValhallaResponse } from "../lib/routing-providers.ts";
import { scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { spatialRoadStore } from "../lib/spatial-road-store.ts";
import { createD1OverlayIndex, d1RoadIntelligenceSource, getMetroTileKeysForCoordinates } from "../lib/d1-road-tiles.ts";
import { MILAN_METRO_COVERAGE_BOUNDS } from "../lib/surface-coverage.ts";
import { overlayRoadEvidence } from "../lib/road-evidence.ts";
import { romeDeparture } from "../lib/access-conditions.ts";

const CACHE_DIR = join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "phase444", "valhalla-cache");
mkdirSync(CACHE_DIR, { recursive: true });

const SQLITE_PATH = join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "milan-metro.sqlite");
const db = new DatabaseSync(resolve(SQLITE_PATH), { readOnly: true });
const adapter = {
  prepare(sql) {
    let params = [];
    return {
      bind(...values) { params = values; return this; },
      async all() { return { results: db.prepare(sql).all(...params) }; },
      async run() { return { success: true }; },
    };
  },
};

const departure = romeDeparture(new Date("2026-11-09T11:00:00Z")); // Monday 12:00 CET
let lastCallAt = 0;
let liveCount = 0;

async function callValhalla(bodyObj) {
  const bodyStr = JSON.stringify(bodyObj);
  const key = createHash("sha256").update(bodyStr).digest("hex");
  const cacheFile = join(CACHE_DIR, `${key}.json`);
  if (existsSync(cacheFile)) {
    return { cached: true, ...JSON.parse(readFileSync(cacheFile, "utf8")) };
  }
  const waitMs = Math.max(0, 1150 - (Date.now() - lastCallAt));
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  lastCallAt = Date.now();
  liveCount += 1;
  const started = performance.now();
  const res = await fetch("https://valhalla1.openstreetmap.de/route", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "Lastrico-Phase444-Benchmark/1.0" },
    body: bodyStr,
    signal: AbortSignal.timeout(12000),
  });
  const text = await res.text();
  const elapsedMs = Math.round(performance.now() - started);
  const record = { status: res.status, elapsedMs, body: text, request: bodyObj };
  if (res.ok) writeFileSync(cacheFile, JSON.stringify(record));
  return { cached: false, ...record };
}

async function scoreRoute(coords, mode) {
  const keys = spatialRoadStore.getTileKeysForCoordinates(coords, 50);
  await spatialRoadStore.preloadTiles(keys);
  const scoped = spatialRoadStore.getScopedIntelligence(coords, 50);
  const metroKeys = getMetroTileKeysForCoordinates(coords, MILAN_METRO_COVERAGE_BOUNDS, 50);
  const [tilesRes, predsRes] = await Promise.all([
    d1RoadIntelligenceSource.loadTiles("milan", metroKeys, adapter),
    d1RoadIntelligenceSource.loadPredictions("milan", metroKeys, adapter),
  ]);
  const baseIdx = overlayRoadEvidence(scoped.surfaceIndex, []);
  const idx = createD1OverlayIndex(baseIdx, tilesRes.tiles, predsRes.predictions);
  const matchMeters = { car: 12, motorcycle: 11, bicycle: 9 }[mode];
  return scoreRoadIntelligence(coords, idx, matchMeters, mode, false, { departure, terminalWalkingForBicycle: true });
}

const CORRIDORS = [
  { id: "brera-darsena", start: [9.1886, 45.4721], end: [9.1771, 45.4523] },
  { id: "duomo-isola", start: [9.1892538, 45.4649092], end: [9.1892231, 45.4889901] },
];

const results = { generatedAt: new Date().toISOString(), factorScaling: [], bicycleOptions: [], autoExcludeUnpaved: [], alternatesWithFactors: [] };

try {
  // 1. Factor scaling & alternates with linear_cost_factors on auto (Brera -> Darsena)
  for (const corridor of CORRIDORS) {
    const baseReq = {
      locations: [{ lon: corridor.start[0], lat: corridor.start[1], type: "break" }, { lon: corridor.end[0], lat: corridor.end[1], type: "break" }],
      costing: "auto",
      costing_options: { auto: { use_highways: 0.7, use_tolls: 0.2 } },
      units: "kilometers",
      alternates: 2,
    };
    const baseResp = await callValhalla(baseReq);
    if (baseResp.status !== 200) {
      throw new Error(`Valhalla base probe failed (${corridor.id}): HTTP ${baseResp.status}`);
    }
    const baseRoutes = normalizeValhallaResponse(JSON.parse(baseResp.body), "car");
    const fast = baseRoutes[0];
    if (!fast) {
      throw new Error(`Valhalla base probe returned no route (${corridor.id})`);
    }
    const fastScore = await scoreRoute(fast.coordinates, "car");
    const slices = extractRoughSlices(fast.coordinates, (_p, _c, i) => Boolean(fastScore.roughSegmentIndices?.has(i)), 15);
    results.factorScaling.push({
      corridor: corridor.id, factor: 1, slicesCount: slices.length,
      meters: Math.round(fast.distance), seconds: Math.round(fast.duration),
      paveMeters: fastScore.paveMeters, confirmedPave: fastScore.confirmedMeters, unknownMeters: fastScore.unknownMeters,
    });

    for (const factorVal of [15, 50, 150]) {
      const { factors } = buildLinearCostFactors(slices, factorVal, 8);
      const req = {
        locations: baseReq.locations,
        costing: "auto",
        costing_options: baseReq.costing_options,
        linear_cost_factors: factors,
        units: "kilometers",
        alternates: 2,
      };
      const resp = await callValhalla(req);
      const parsed = resp.status === 200 ? normalizeValhallaResponse(JSON.parse(resp.body), "car") : [];
      const r0 = parsed[0];
      const s0 = r0 ? await scoreRoute(r0.coordinates, "car") : null;
      results.factorScaling.push({
        corridor: corridor.id, factor: factorVal, status: resp.status,
        routesReturned: parsed.length,
        meters: r0 ? Math.round(r0.distance) : null,
        seconds: r0 ? Math.round(r0.duration) : null,
        paveMeters: s0?.paveMeters ?? null,
        confirmedPave: s0?.confirmedMeters ?? null,
        unknownMeters: s0?.unknownMeters ?? null,
      });
      if (factorVal === 15) {
        const altScores = [];
        for (const r of parsed) {
          const sr = await scoreRoute(r.coordinates, "car");
          altScores.push({ meters: Math.round(r.distance), seconds: Math.round(r.duration), paveMeters: sr.paveMeters, confirmedPave: sr.confirmedMeters, unknownMeters: sr.unknownMeters });
        }
        results.alternatesWithFactors.push({ corridor: corridor.id, mode: "car", alternatesCount: parsed.length, routes: altScores });
      }
    }

    // 2. Auto exclude_unpaved
    const unpResp = await callValhalla({
      locations: baseReq.locations,
      costing: "auto",
      costing_options: { auto: { use_highways: 0.7, use_tolls: 0.2, exclude_unpaved: true } },
      units: "kilometers",
      alternates: 0,
    });
    const unpRoutes = unpResp.status === 200 ? normalizeValhallaResponse(JSON.parse(unpResp.body), "car") : [];
    const u0 = unpRoutes[0];
    const us0 = u0 ? await scoreRoute(u0.coordinates, "car") : null;
    results.autoExcludeUnpaved.push({
      corridor: corridor.id, status: unpResp.status,
      sameAsBase: u0 && fast ? Math.round(u0.distance) === Math.round(fast.distance) && Math.round(u0.duration) === Math.round(fast.duration) : null,
      meters: u0 ? Math.round(u0.distance) : null, seconds: u0 ? Math.round(u0.duration) : null,
      paveMeters: us0?.paveMeters ?? null, confirmedPave: us0?.confirmedMeters ?? null,
    });

    // 3. Bicycle avoid_bad_surfaces & bicycle_type
    for (const cfg of [
      { label: "hybrid-default(0.25)", bicycle_type: "hybrid" },
      { label: "hybrid-avoid1.0", bicycle_type: "hybrid", avoid_bad_surfaces: 1.0 },
      { label: "road-avoid1.0", bicycle_type: "road", avoid_bad_surfaces: 1.0 },
    ]) {
      const bResp = await callValhalla({
        locations: baseReq.locations,
        costing: "bicycle",
        costing_options: { bicycle: { bicycle_type: cfg.bicycle_type, use_roads: 0.35, use_hills: 0.45, ...(cfg.avoid_bad_surfaces !== undefined ? { avoid_bad_surfaces: cfg.avoid_bad_surfaces } : {}) } },
        units: "kilometers",
        alternates: 2,
      });
      const bRoutes = bResp.status === 200 ? normalizeValhallaResponse(JSON.parse(bResp.body), "bicycle") : [];
      const b0 = bRoutes[0];
      const bs0 = b0 ? await scoreRoute(b0.coordinates, "bicycle") : null;
      results.bicycleOptions.push({
        corridor: corridor.id, cfg: cfg.label, status: bResp.status, routesReturned: bRoutes.length,
        meters: b0 ? Math.round(b0.distance) : null, seconds: b0 ? Math.round(b0.duration) : null,
        paveMeters: bs0?.paveMeters ?? null, confirmedPave: bs0?.confirmedMeters ?? null,
        unknownMeters: bs0?.unknownMeters ?? null, blockingMeters: bs0?.blockingRestrictionMeters ?? null,
      });
    }
  }

  results.liveRequestsMade = liveCount;
  mkdirSync("outputs/phase444-benchmark", { recursive: true });
  writeFileSync("outputs/phase444-benchmark/experiment-a-probe.json", JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally {
  db.close();
}
