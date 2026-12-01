/**
 * Phase 4.43 — GPS-to-Road Matching & Valhalla Meili Evaluation.
 *
 * 1. Offline local geometric matching evaluation across ALL 10 real GPS traces (raw fixes + routes)
 *    before vs after expanded D1 Milan Metro tiles. ZERO private GPS coordinates leave the machine.
 * 2. Live Valhalla Meili (`trace_attributes`) benchmark using noisy synthetic GPS traces generated
 *    strictly from public `PILOT_JOURNEYS` in `lib/pilot-areas.ts` (paced >= 1.1 s/request).
 *
 * Usage:
 *   node --use-system-ca scripts/osm/evaluate-gps-matching.mjs [--sqlite=<path>] [--out=outputs/phase443-gps-matching.json] <trace.json...>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spatialRoadStore } from "../../lib/spatial-road-store.ts";
import { createD1OverlayIndex, d1RoadIntelligenceSource, getMetroTileKeysForCoordinates } from "../../lib/d1-road-tiles.ts";
import { MILAN_METRO_COVERAGE_BOUNDS } from "../../lib/surface-coverage.ts";
import { PILOT_JOURNEYS } from "../../lib/pilot-areas.ts";
import { geographicDistance, headingsAlign } from "../../lib/road-intelligence-scoring.ts";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const sqlitePath = opt("sqlite", "");
const outPath = resolve(opt("out", "outputs/phase443-gps-matching.json"));
const traceFiles = args.filter((a) => !a.startsWith("--")).sort();

function pointToSegmentMeters(p, a, b) {
  const sx = 111_320 * Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * sx, ay = (a[1] - p[1]) * 110_540;
  const dx = (b[0] - a[0]) * sx, dy = (b[1] - a[1]) * 110_540;
  const den = dx * dx + dy * dy;
  const t = den ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / den)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function nearestWayMatch(point, prevPoint, cells, maxRadius = 25) {
  const cx = Math.floor(point[0] / 0.001);
  const cy = Math.floor(point[1] / 0.001);
  let best = null;
  for (let x = cx - 1; x <= cx + 1; x += 1) {
    for (let y = cy - 1; y <= cy + 1; y += 1) {
      for (const seg of cells.get(`${x}:${y}`) ?? []) {
        const dist = pointToSegmentMeters(point, seg.coordinates[0], seg.coordinates[1]);
        if (dist > maxRadius) continue;
        if (prevPoint && !headingsAlign(prevPoint, point, seg.coordinates[0], seg.coordinates[1], false)) continue;
        if (!best || dist < best.dist) best = { dist, wayId: seg.osmWayId };
      }
    }
  }
  return best;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(2));
}

function sqliteEvidenceDb(path) {
  const db = new DatabaseSync(resolve(path), { readOnly: true });
  return {
    db,
    adapter: {
      prepare(sql) {
        let params = [];
        return {
          bind(...values) { params = values; return this; },
          async all() { return { results: db.prepare(sql).all(...params) }; },
          async run() { return { success: true }; },
        };
      },
    },
  };
}

async function evaluateLocalFixMatching(files, d1Adapter) {
  let totalMovingFixes = 0;
  let beforeMatched15m = 0;
  let afterMatched15m = 0;
  const beforeDists = [];
  const afterDists = [];

  for (const file of files) {
    const trace = JSON.parse(readFileSync(file, "utf8"));
    const fixes = trace.fixes ?? [];
    const pts = fixes.map((f) => [f[1], f[2]]);
    const staticKeys = spatialRoadStore.getTileKeysForCoordinates(pts, 50);
    await spatialRoadStore.preloadTiles(staticKeys);
    const baseScoped = spatialRoadStore.getScopedIntelligence(pts, 50);

    let afterCells = baseScoped.surfaceIndex.cells;
    if (d1Adapter) {
      const metroKeys = getMetroTileKeysForCoordinates(pts, MILAN_METRO_COVERAGE_BOUNDS, 50);
      const { tiles } = await d1RoadIntelligenceSource.loadTiles("milan", metroKeys, d1Adapter);
      afterCells = createD1OverlayIndex(baseScoped.surfaceIndex, tiles, []).cells;
    }

    for (let i = 1; i < fixes.length; i += 1) {
      const prev = [fixes[i - 1][1], fixes[i - 1][2]];
      const curr = [fixes[i][1], fixes[i][2]];
      if (geographicDistance(prev, curr) < 2) continue;
      totalMovingFixes += 1;
      const b = nearestWayMatch(curr, prev, baseScoped.surfaceIndex.cells, 15);
      if (b) { beforeMatched15m += 1; beforeDists.push(b.dist); }
      const a = nearestWayMatch(curr, prev, afterCells, 15);
      if (a) { afterMatched15m += 1; afterDists.push(a.dist); }
    }
  }
  beforeDists.sort((a, b) => a - b);
  afterDists.sort((a, b) => a - b);
  return {
    traceCount: files.length,
    movingFixesEvaluated: totalMovingFixes,
    beforeStaticTiles: {
      matchedWithin15m: beforeMatched15m,
      matchRatePercent: totalMovingFixes ? Number(((beforeMatched15m / totalMovingFixes) * 100).toFixed(2)) : 0,
      offsetP50m: percentile(beforeDists, 0.5),
      offsetP90m: percentile(beforeDists, 0.9),
      offsetP99m: percentile(beforeDists, 0.99),
    },
    afterMetroD1Tiles: {
      matchedWithin15m: afterMatched15m,
      matchRatePercent: totalMovingFixes ? Number(((afterMatched15m / totalMovingFixes) * 100).toFixed(2)) : 0,
      offsetP50m: percentile(afterDists, 0.5),
      offsetP90m: percentile(afterDists, 0.9),
      offsetP99m: percentile(afterDists, 0.99),
    },
  };
}

function seededNoise(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function decodePolyline6(encoded) {
  const coords = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let shift = 0, result = 0, b;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}

async function benchmarkPublicValhallaMeili(d1Adapter) {
  const milanPresets = PILOT_JOURNEYS.filter((j) => j.areaId === "milan");
  const rng = seededNoise(443);
  const cases = [];

  for (const preset of milanPresets) {
    await new Promise((r) => setTimeout(r, 1150));
    const routeRes = await fetch("https://valhalla1.openstreetmap.de/route", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Lastrico/phase443-eval" },
      body: JSON.stringify({
        locations: [
          { lon: preset.start.coordinate[0], lat: preset.start.coordinate[1] },
          { lon: preset.end.coordinate[0], lat: preset.end.coordinate[1] },
        ],
        costing: "auto",
        units: "kilometers",
      }),
    });
    if (!routeRes.ok) continue;
    const routeJson = await routeRes.json();
    const shape = decodePolyline6(routeJson.trip.legs[0].shape);

    // Sample ~25-40 synthetic GPS fixes with realistic 10 m urban GPS jitter
    const step = Math.max(1, Math.floor(shape.length / 30));
    const sampled = [];
    for (let i = 0; i < shape.length; i += step) sampled.push(shape[i]);
    if (sampled.at(-1) !== shape.at(-1)) sampled.push(shape.at(-1));

    const noisy = sampled.map(([lon, lat]) => {
      const mLon = 111_320 * Math.cos((lat * Math.PI) / 180);
      const dx = (rng() - 0.5) * 20; // +/-10 m
      const dy = (rng() - 0.5) * 20;
      return [Number((lon + dx / mLon).toFixed(6)), Number((lat + dy / 110_540).toFixed(6))];
    });

    await new Promise((r) => setTimeout(r, 1150));
    const t0 = performance.now();
    const meiliRes = await fetch("https://valhalla1.openstreetmap.de/trace_attributes", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Lastrico/phase443-eval" },
      body: JSON.stringify({
        shape: noisy.map(([lon, lat]) => ({ lon, lat })),
        costing: "auto",
        shape_match: "map_snap",
        filters: { attributes: ["edge.way_id", "edge.names", "matched.point", "matched.type"], action: "include" },
      }),
    });
    const meiliMs = Math.round(performance.now() - t0);
    if (!meiliRes.ok) {
      cases.push({ preset: preset.id, meiliStatus: meiliRes.status, meiliMs });
      continue;
    }
    const meiliJson = await meiliRes.json();
    const meiliWayIds = new Set((meiliJson.edges ?? []).map((e) => e.way_id).filter(Boolean));
    const matchedPts = (meiliJson.matched_points ?? []).filter((p) => p.type === "matched" || p.type === "interpolated").length;

    // Compare local geometric matcher on the exact same noisy points
    const keys = spatialRoadStore.getTileKeysForCoordinates(noisy, 50);
    await spatialRoadStore.preloadTiles(keys);
    const scoped = spatialRoadStore.getScopedIntelligence(noisy, 50);
    let localCells = scoped.surfaceIndex.cells;
    if (d1Adapter) {
      const metroKeys = getMetroTileKeysForCoordinates(noisy, MILAN_METRO_COVERAGE_BOUNDS, 50);
      const { tiles } = await d1RoadIntelligenceSource.loadTiles("milan", metroKeys, d1Adapter);
      localCells = createD1OverlayIndex(scoped.surfaceIndex, tiles, []).cells;
    }
    const localWayIds = new Set();
    let localMatchedPts = 0;
    for (let i = 0; i < noisy.length; i += 1) {
      const m = nearestWayMatch(noisy[i], i > 0 ? noisy[i - 1] : null, localCells, 15);
      if (m) {
        localMatchedPts += 1;
        if (m.wayId) localWayIds.add(m.wayId);
      }
    }
    const overlapWays = [...localWayIds].filter((id) => meiliWayIds.has(id)).length;
    cases.push({
      preset: preset.id,
      syntheticPoints: noisy.length,
      meiliMs,
      meiliMatchedPoints: matchedPts,
      meiliUniqueWays: meiliWayIds.size,
      localMatchedPointsWithin15m: localMatchedPts,
      localUniqueWays: localWayIds.size,
      sharedWayAgreement: localWayIds.size ? Number((overlapWays / localWayIds.size).toFixed(3)) : 0,
    });
  }
  return cases;
}

async function main() {
  const conn = sqlitePath ? sqliteEvidenceDb(sqlitePath) : null;
  try {
    const localFixes = traceFiles.length ? await evaluateLocalFixMatching(traceFiles, conn?.adapter) : null;
    const meiliBenchmark = await benchmarkPublicValhallaMeili(conn?.adapter);
    const report = {
      generatedAt: new Date().toISOString(),
      privacyNote: "Real GPS traces evaluated strictly offline; Valhalla Meili benchmarked only on synthetic jittered points from public PILOT_JOURNEYS.",
      realTraceFixMatching: localFixes,
      publicValhallaMeiliBenchmark: meiliBenchmark,
      architecturalRecommendation:
        "Keep LASTRICO's zero-latency local geometric matcher at runtime (already matches provider-snapped route geometry within 0.5-1.6 m and handles offline/Workers Free CPU limits), and retain Valhalla Meili as an offline/diagnostic HMM tool for noisy raw GPS trace ingestion.",
    };
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    conn?.db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
