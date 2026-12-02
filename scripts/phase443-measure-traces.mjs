/**
 * Read-only measurement of surface coverage & evidence tiers across LASTRICO GPS traces.
 * Privacy: prints/writes ONLY aggregate metres, counts and percentages. Never coordinates, street names or timestamps.
 *
 * Usage:
 *   node scripts/phase443-measure-traces.mjs --out=outputs/phase443-baseline-traces.json <trace.json...>
 *   node scripts/phase443-measure-traces.mjs --sqlite=<local.sqlite> --out=outputs/phase443-after-traces.json <trace.json...>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spatialRoadStore } from "../lib/spatial-road-store.ts";
import { scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { romeDeparture } from "../lib/access-conditions.ts";
import { createD1OverlayIndex, d1RoadIntelligenceSource, getMetroTileKeysForCoordinates } from "../lib/d1-road-tiles.ts";
import { MILAN_METRO_COVERAGE_BOUNDS } from "../lib/surface-coverage.ts";
import { overlayRoadEvidence } from "../lib/road-evidence.ts";

const MATCH_METERS = { car: 12, motorcycle: 11, bicycle: 9 };
const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);
const sqliteArg = args.find((a) => a.startsWith("--sqlite="))?.slice("--sqlite=".length);
const files = args.filter((a) => !a.startsWith("--")).sort();

if (!files.length) {
  console.error("Usage: node scripts/phase443-measure-traces.mjs [--sqlite=path.sqlite] [--out=path.json] <trace.json...>");
  process.exit(2);
}

function openSqliteAdapter(path) {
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

const conn = sqliteArg ? openSqliteAdapter(sqliteArg) : null;

try {
  const summary = {
    generatedAt: new Date().toISOString(),
    mode: sqliteArg ? "phase443-d1-metro-plus-ai" : "baseline-static-tiles",
    traceCount: files.length,
    routeCount: 0,
    totals: {
      totalMeters: 0,
      smoothMeters: 0,
      confirmedPaveMeters: 0,
      probablePaveMeters: 0,
      unpavedMeters: 0,
      unknownMeters: 0,
      probableSmoothMeters: 0,
      inferredProbableRoughMeters: 0,
      fieldVerifiedMeters: 0,
      osmClassifiedMeters: 0,
      aiPredictedMeters: 0,
      genuinelyUnknownMeters: 0,
      timedClosureMeters: 0,
      embeddedRailsMeters: 0,
      matchedFeatures: 0,
      d1TilesLoaded: 0,
      probablePredictionsLoaded: 0,
    },
    traces: [],
  };

  const uniqueD1Tiles = new Set();
  const uniquePreds = new Set();

  for (const [traceIdx, file] of files.entries()) {
    const trace = JSON.parse(readFileSync(file, "utf8"));
    if (!String(trace.schema).startsWith("lastrico-gps-trace")) {
      throw new Error(`Not a LASTRICO trace: ${basename(file)}`);
    }
    const mode = trace.mode ?? "car";
    const matchMeters = MATCH_METERS[mode] ?? 12;
    const departure = trace.startedAt ? romeDeparture(new Date(trace.startedAt)) : undefined;
    const traceResult = {
      traceId: `trace-${String(traceIdx + 1).padStart(2, "0")}`,
      mode,
      routes: [],
    };

    for (const [index, route] of (trace.routes ?? []).entries()) {
      const keys = spatialRoadStore.getTileKeysForCoordinates(route.coordinates, 50);
      await spatialRoadStore.preloadTiles(keys);
      const scoped = spatialRoadStore.getScopedIntelligence(route.coordinates, 50);
      let indexToScore = overlayRoadEvidence(scoped.surfaceIndex, []);

      let d1TilesForRoute = 0;
      let predsForRoute = 0;
      if (conn) {
        const metroKeys = getMetroTileKeysForCoordinates(route.coordinates, MILAN_METRO_COVERAGE_BOUNDS, 50);
        const [tilesRes, predsRes] = await Promise.all([
          d1RoadIntelligenceSource.loadTiles("milan", metroKeys, conn.adapter),
          d1RoadIntelligenceSource.loadPredictions("milan", metroKeys, conn.adapter),
        ]);
        d1TilesForRoute = tilesRes.tiles.length;
        predsForRoute = predsRes.predictions.length;
        for (const t of tilesRes.tiles) uniqueD1Tiles.add(t.tileKey);
        for (const p of predsRes.predictions) uniquePreds.add(p.id);
        indexToScore = createD1OverlayIndex(indexToScore, tilesRes.tiles, predsRes.predictions);
      }

      const score = scoreRoadIntelligence(route.coordinates, indexToScore, matchMeters, mode, false, departure ? { departure } : undefined);
      const inferredRough = Math.min(score.probableMeters, score.inferredProbableRoughMeters ?? 0);
      const probSmooth = Math.min(score.unknownMeters, score.probableSmoothMeters ?? 0);
      const {
        fieldVerifiedMeters,
        osmClassifiedMeters,
        aiPredictedMeters,
        unknownMeters: genuinelyUnknownMeters,
      } = score.evidenceSeparation;

      summary.routeCount += 1;
      summary.totals.totalMeters += score.totalMeters;
      summary.totals.smoothMeters += score.smoothMeters;
      summary.totals.confirmedPaveMeters += score.confirmedMeters;
      summary.totals.probablePaveMeters += score.probableMeters;
      summary.totals.unpavedMeters += score.unpavedMeters;
      summary.totals.unknownMeters += score.unknownMeters;
      summary.totals.probableSmoothMeters += probSmooth;
      summary.totals.inferredProbableRoughMeters += inferredRough;
      summary.totals.fieldVerifiedMeters += fieldVerifiedMeters;
      summary.totals.osmClassifiedMeters += osmClassifiedMeters;
      summary.totals.aiPredictedMeters += aiPredictedMeters;
      summary.totals.genuinelyUnknownMeters += genuinelyUnknownMeters;
      summary.totals.timedClosureMeters += score.timedClosureMeters ?? 0;
      summary.totals.embeddedRailsMeters += score.embeddedRailsMeters;
      summary.totals.matchedFeatures += score.matchedFeatures;

      traceResult.routes.push({
        routeIndex: index,
        totalMeters: score.totalMeters,
        smoothMeters: score.smoothMeters,
        confirmedPaveMeters: score.confirmedMeters,
        probablePaveMeters: score.probableMeters,
        unpavedMeters: score.unpavedMeters,
        unknownMeters: score.unknownMeters,
        fieldVerifiedMeters,
        osmClassifiedMeters,
        aiPredictedMeters,
        genuinelyUnknownMeters,
        timedClosureMeters: score.timedClosureMeters ?? 0,
        d1TilesLoaded: d1TilesForRoute,
        probablePredictionsLoaded: predsForRoute,
        fieldVerifiedPercent: score.totalMeters > 0 ? Number(((fieldVerifiedMeters / score.totalMeters) * 100).toFixed(2)) : 0,
        osmClassifiedPercent: score.totalMeters > 0 ? Number(((osmClassifiedMeters / score.totalMeters) * 100).toFixed(2)) : 0,
        aiPredictedPercent: score.totalMeters > 0 ? Number(((aiPredictedMeters / score.totalMeters) * 100).toFixed(2)) : 0,
        unknownPercent: score.totalMeters > 0 ? Number(((score.unknownMeters / score.totalMeters) * 100).toFixed(2)) : 0,
        genuinelyUnknownPercent: score.totalMeters > 0 ? Number(((genuinelyUnknownMeters / score.totalMeters) * 100).toFixed(2)) : 0,
        matchedFeatures: score.matchedFeatures,
      });
    }
    summary.traces.push(traceResult);
  }

  const t = summary.totals;
  t.d1TilesLoaded = uniqueD1Tiles.size;
  t.probablePredictionsLoaded = uniquePreds.size;
  t.fieldVerifiedPercent = t.totalMeters > 0 ? Number(((t.fieldVerifiedMeters / t.totalMeters) * 100).toFixed(2)) : 0;
  t.osmClassifiedPercent = t.totalMeters > 0 ? Number(((t.osmClassifiedMeters / t.totalMeters) * 100).toFixed(2)) : 0;
  t.aiPredictedPercent = t.totalMeters > 0 ? Number(((t.aiPredictedMeters / t.totalMeters) * 100).toFixed(2)) : 0;
  t.unknownPercent = t.totalMeters > 0 ? Number(((t.unknownMeters / t.totalMeters) * 100).toFixed(2)) : 0;
  t.genuinelyUnknownPercent = t.totalMeters > 0 ? Number(((t.genuinelyUnknownMeters / t.totalMeters) * 100).toFixed(2)) : 0;

  if (outArg) {
    writeFileSync(outArg, JSON.stringify(summary, null, 2) + "\n", "utf8");
  }
  console.log(JSON.stringify(summary.totals, null, 2));
} finally {
  conn?.db.close();
}
