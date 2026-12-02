/**
 * Read-only, offline comparison of LASTRICO Phase 4.42 (static 117 Milan tiles) vs
 * Phase 4.43 (static + D1 Milan Metro Geofabrik tiles + probable AI predictions)
 * across existing recorded GPS JSON traces.
 *
 * Privacy: NEVER prints or writes coordinates, street names, or raw timestamps.
 *
 * Usage:
 *   node scripts/phase443-compare-442-vs-443.mjs --sqlite=<path> --out=outputs/phase443-vs-442-comparison.json <trace.json...>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spatialRoadStore } from "../lib/spatial-road-store.ts";
import { scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { romeDeparture } from "../lib/access-conditions.ts";
import { createD1OverlayIndex, d1RoadIntelligenceSource, getMetroTileKeysForCoordinates } from "../lib/d1-road-tiles.ts";
import { MILAN_METRO_COVERAGE_BOUNDS, metersOutsideSurfaceData } from "../lib/surface-coverage.ts";
import { overlayRoadEvidence } from "../lib/road-evidence.ts";
import { replayGpsTrace } from "../lib/gps-trace.ts";
import { diagnoseGpsTrace } from "../lib/trace-diagnosis.ts";
import { selectOptimizedRoute, shorterRouteInstead, U_TURN_PENALTY_SECONDS } from "../lib/route-optimization.ts";

const MODE_POLICIES = {
  car: {
    minimumPaveReduction: 20,
    balancedPaveDivisor: 500,
    limits: { balanced: { factor: 1.22, seconds: 180 }, strong: { factor: 1.42, seconds: 420 }, maximum: { factor: 1.7, seconds: 720 } },
  },
  motorcycle: {
    minimumPaveReduction: 15,
    balancedPaveDivisor: 330,
    limits: { balanced: { factor: 1.28, seconds: 240 }, strong: { factor: 1.55, seconds: 540 }, maximum: { factor: 1.9, seconds: 900 } },
  },
  bicycle: {
    minimumPaveReduction: 12,
    balancedPaveDivisor: 260,
    limits: { balanced: { factor: 1.3, seconds: 300 }, strong: { factor: 1.6, seconds: 720 }, maximum: { factor: 2.1, seconds: 1_200 } },
  },
};
const optimizationPolicyFor = (areaId, mode) => ({
  ...MODE_POLICIES[mode],
  ...(areaId === "milan" ? { uTurnPenaltySeconds: U_TURN_PENALTY_SECONDS } : {}),
});

const MATCH_METERS = { car: 12, motorcycle: 11, bicycle: 9 };
const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);
const sqliteArg = args.find((a) => a.startsWith("--sqlite="))?.slice("--sqlite=".length);
const files = args.filter((a) => !a.startsWith("--")).sort();

if (!files.length || !sqliteArg) {
  console.error("Usage: node scripts/phase443-compare-442-vs-443.mjs --sqlite=<path.sqlite> [--out=<path.json>] <trace.json...>");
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

function emptyBucket() {
  return {
    routes: 0,
    totalMeters: 0,
    fieldVerifiedMeters: 0,
    osmClassifiedMeters: 0,
    aiPredictedMeters: 0,
    unknownMeters: 0,
    outsideSurfaceDataMeters: 0,
    paveMeters: 0,
    confirmedPaveMeters: 0,
    probablePaveMeters: 0,
    weightedPaveMeters: 0,
    smoothMeters: 0,
    unpavedMeters: 0,
    embeddedRailsMeters: 0,
    timedClosureMeters: 0,
    blockingRestrictionMeters: 0,
    confirmedRestrictionMeters: 0,
    matchedFeatures: 0,
    d1TilesLoaded: 0,
  };
}

function addScore(bucket, s) {
  bucket.routes += 1;
  bucket.totalMeters += s.totalMeters;
  bucket.fieldVerifiedMeters += s.fieldVerifiedMeters;
  bucket.osmClassifiedMeters += s.osmClassifiedMeters;
  bucket.aiPredictedMeters += s.aiPredictedMeters;
  bucket.unknownMeters += s.unknownMeters;
  bucket.outsideSurfaceDataMeters += s.outsideSurfaceDataMeters;
  bucket.paveMeters += s.paveMeters;
  bucket.confirmedPaveMeters += s.confirmedPaveMeters;
  bucket.probablePaveMeters += s.probablePaveMeters;
  bucket.weightedPaveMeters += s.weightedPaveMeters;
  bucket.smoothMeters += s.smoothMeters;
  bucket.unpavedMeters += s.unpavedMeters;
  bucket.embeddedRailsMeters += s.embeddedRailsMeters;
  bucket.timedClosureMeters += s.timedClosureMeters;
  bucket.blockingRestrictionMeters += s.blockingRestrictionMeters;
  bucket.confirmedRestrictionMeters += s.confirmedRestrictionMeters;
  bucket.matchedFeatures += s.matchedFeatures;
  bucket.d1TilesLoaded += s.d1TilesLoaded;
}

function pct(part, total) {
  return total > 0 ? Number(((part / total) * 100).toFixed(2)) : 0;
}

function packScore(score, outsideMeters, d1TilesLoaded = 0) {
  return {
    totalMeters: score.totalMeters,
    fieldVerifiedMeters: score.evidenceSeparation.fieldVerifiedMeters,
    osmClassifiedMeters: score.evidenceSeparation.osmClassifiedMeters,
    aiPredictedMeters: score.evidenceSeparation.aiPredictedMeters,
    unknownMeters: score.evidenceSeparation.unknownMeters,
    outsideSurfaceDataMeters: outsideMeters,
    paveMeters: score.paveMeters,
    confirmedPaveMeters: score.confirmedMeters,
    probablePaveMeters: score.probableMeters,
    weightedPaveMeters: score.weightedPaveMeters,
    smoothMeters: score.smoothMeters,
    unpavedMeters: score.unpavedMeters,
    embeddedRailsMeters: score.embeddedRailsMeters,
    timedClosureMeters: score.timedClosureMeters ?? 0,
    blockingRestrictionMeters: score.blockingRestrictionMeters,
    confirmedRestrictionMeters: score.confirmedRestrictionMeters,
    matchedFeatures: score.matchedFeatures,
    d1TilesLoaded,
  };
}

function summarizeBucket(b) {
  return {
    ...b,
    fieldVerifiedPercent: pct(b.fieldVerifiedMeters, b.totalMeters),
    osmClassifiedPercent: pct(b.osmClassifiedMeters, b.totalMeters),
    aiPredictedPercent: pct(b.aiPredictedMeters, b.totalMeters),
    unknownPercent: pct(b.unknownMeters, b.totalMeters),
    outsideSurfaceDataPercent: pct(b.outsideSurfaceDataMeters, b.totalMeters),
    pavePercent: pct(b.paveMeters, b.totalMeters),
  };
}

function evaluateCandidateGeneration(route, mode, policy) {
  const gen = route.generation;
  if (!gen || !Array.isArray(gen.candidates) || gen.candidates.length === 0) return null;
  const candidates = gen.candidates.map((c, idx) => ({
    idx,
    source: c.source,
    route: {
      distance: c.meters,
      duration: c.seconds,
      provider: "valhalla-fossgis",
      profile: mode === "car" ? "auto" : mode,
      coordinates: [[9.2, 45.45], [9.2 + idx * 0.001, 45.45 + c.meters / 1e7]],
      instructions: Array.from({ length: c.uTurns ?? 0 }, () => ({ direction: "uturn" })),
    },
    paveMeters: c.confirmedPave,
    riskMeters: c.weightedPave,
    surfaceScore: {
      paveMeters: c.confirmedPave,
      confirmedMeters: c.confirmedPave,
      probableMeters: Math.max(0, c.weightedPave - c.confirmedPave),
      unknownMeters: c.unknown,
      totalMeters: c.meters,
      blockingRestrictionMeters: c.legal ? 0 : 10,
    },
  }));
  const legal = candidates.filter((c) => c.surfaceScore.blockingRestrictionMeters === 0);
  if (!legal.length) return { antiPave: gen.antiPave, legalCount: 0, selectedSource: null, shorterSource: null };
  legal.sort((a, b) => a.route.duration - b.route.duration || a.riskMeters - b.riskMeters);
  const fast = legal[0];
  const sel = selectOptimizedRoute(candidates, fast, mode, "balanced", null, policy, (a, b) => a === b);
  const hasDistinct = sel.safe !== fast && sel.safe.paveMeters < fast.paveMeters && sel.safe.riskMeters + policy.minimumPaveReduction <= fast.riskMeters;
  const shorter = !hasDistinct
    ? shorterRouteInstead(candidates, fast, mode, "balanced", null, policy, (a, b) => a === b)
    : undefined;
  return {
    antiPave: gen.antiPave,
    candidateCount: candidates.length,
    legalCount: legal.length,
    fastSource: fast.source,
    fastMeters: fast.route.distance,
    fastSeconds: fast.route.duration,
    fastUnknownMeters: fast.surfaceScore.unknownMeters,
    selectedSafeSource: hasDistinct ? sel.safe.source : null,
    shorterSource: shorter ? shorter.source : null,
    shorterSavedMeters: shorter ? fast.route.distance - shorter.route.distance : 0,
    shorterExtraSeconds: shorter ? shorter.route.duration - fast.route.duration : 0,
    shorterUnknownMeters: shorter ? shorter.surfaceScore.unknownMeters : null,
  };
}

const conn = openSqliteAdapter(sqliteArg);

try {
  const b442All = emptyBucket();
  const b443All = emptyBucket();
  const b442Initial = emptyBucket();
  const b443Initial = emptyBucket();
  const b442Reroute = emptyBucket();
  const b443Reroute = emptyBucket();
  const uniqueD1Tiles = new Set();

  const perTrace = [];
  const routeDeltas = [];
  const conditionalDetails = [];
  const zeroMatchRoutes = [];
  const candidateSelectionSummaries = [];

  for (const [traceIdx, file] of files.entries()) {
    const trace = JSON.parse(readFileSync(file, "utf8"));
    if (!String(trace.schema).startsWith("lastrico-gps-trace")) {
      throw new Error(`Not a LASTRICO trace: ${basename(file)}`);
    }
    const traceId = `trace-${String(traceIdx + 1).padStart(2, "0")}`;
    const mode = trace.mode ?? "car";
    const areaId = trace.area ?? "milan";
    const matchMeters = MATCH_METERS[mode] ?? 12;
    const departure = trace.startedAt ? romeDeparture(new Date(trace.startedAt)) : undefined;
    const policy = optimizationPolicyFor(areaId, mode);

    const replay = replayGpsTrace(trace);
    const diagnosis = diagnoseGpsTrace(trace);

    const t442 = emptyBucket();
    const t443 = emptyBucket();
    const traceRoutes = [];

    for (const [routeIdx, route] of (trace.routes ?? []).entries()) {
      const isInitial = routeIdx === 0;
      const keys = spatialRoadStore.getTileKeysForCoordinates(route.coordinates, 50);
      await spatialRoadStore.preloadTiles(keys);
      const scoped = spatialRoadStore.getScopedIntelligence(route.coordinates, 50);
      const staticIndex = overlayRoadEvidence(scoped.surfaceIndex, []);

      const score442 = scoreRoadIntelligence(
        route.coordinates,
        staticIndex,
        matchMeters,
        mode,
        false,
        departure ? { departure } : undefined,
      );
      const outside442 = Math.min(score442.unknownMeters, metersOutsideSurfaceData(route.coordinates, areaId, false));
      const packed442 = packScore(score442, outside442, 0);

      const metroKeys = getMetroTileKeysForCoordinates(route.coordinates, MILAN_METRO_COVERAGE_BOUNDS, 50);
      const [tilesRes, predsRes] = await Promise.all([
        d1RoadIntelligenceSource.loadTiles("milan", metroKeys, conn.adapter),
        d1RoadIntelligenceSource.loadPredictions("milan", metroKeys, conn.adapter),
      ]);
      for (const t of tilesRes.tiles) uniqueD1Tiles.add(t.tileKey);
      const d1Index = createD1OverlayIndex(staticIndex, tilesRes.tiles, predsRes.predictions);

      const score443 = scoreRoadIntelligence(
        route.coordinates,
        d1Index,
        matchMeters,
        mode,
        false,
        departure ? { departure } : undefined,
      );
      const outside443 = Math.min(score443.unknownMeters, metersOutsideSurfaceData(route.coordinates, areaId, true));
      const packed443 = packScore(score443, outside443, tilesRes.tiles.length);

      addScore(b442All, packed442);
      addScore(b443All, packed443);
      addScore(t442, packed442);
      addScore(t443, packed443);
      if (isInitial) {
        addScore(b442Initial, packed442);
        addScore(b443Initial, packed443);
      } else {
        addScore(b442Reroute, packed442);
        addScore(b443Reroute, packed443);
      }

      const dPave = packed443.paveMeters - packed442.paveMeters;
      const dUnk = packed443.unknownMeters - packed442.unknownMeters;
      const dTimed = packed443.timedClosureMeters - packed442.timedClosureMeters;
      const dBlock = packed443.blockingRestrictionMeters - packed442.blockingRestrictionMeters;
      if (dPave !== 0 || dUnk !== 0 || dTimed !== 0 || dBlock !== 0) {
        routeDeltas.push({
          traceId,
          routeIndex: routeIdx,
          role: isInitial ? "initial" : "reroute",
          objectiveRecorded: route.objective ?? null,
          totalMeters: packed443.totalMeters,
          unknown442: packed442.unknownMeters,
          unknown443: packed443.unknownMeters,
          deltaUnknown: dUnk,
          outside442: packed442.outsideSurfaceDataMeters,
          outside443: packed443.outsideSurfaceDataMeters,
          pave442: packed442.paveMeters,
          pave443: packed443.paveMeters,
          deltaPave: dPave,
          timedClosure442: packed442.timedClosureMeters,
          timedClosure443: packed443.timedClosureMeters,
          blockingRestriction442: packed442.blockingRestrictionMeters,
          blockingRestriction443: packed443.blockingRestrictionMeters,
        });
      }

      if ((score443.timedClosureMeters ?? 0) > 0) {
        const blockedIndices = [...(score443.accessBlockedSegmentIndices ?? [])];
        const tagSummaries = new Set();
        for (const rIdx of blockedIndices) {
          const mid = [
            (route.coordinates[rIdx - 1][0] + route.coordinates[rIdx][0]) / 2,
            (route.coordinates[rIdx - 1][1] + route.coordinates[rIdx][1]) / 2,
          ];
          const cx = Math.floor(mid[0] / d1Index.cellSize);
          const cy = Math.floor(mid[1] / d1Index.cellSize);
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            for (const seg of d1Index.cells.get(`${cx + dx}:${cy + dy}`) ?? []) {
              if (seg.rawTags && Object.keys(seg.rawTags).some((k) => k.includes(":conditional"))) {
                tagSummaries.add(JSON.stringify({
                  highwayClass: seg.highwayClass,
                  surface: seg.surface.value,
                  conditionalTags: Object.fromEntries(Object.entries(seg.rawTags).filter(([k]) => k.includes(":conditional") || k === "access" || k === "motor_vehicle" || k === "vehicle")),
                }));
              }
            }
          }
        }
        conditionalDetails.push({
          traceId,
          routeIndex: routeIdx,
          timedClosureMeters: score443.timedClosureMeters,
          blockingRestrictionMeters: score443.blockingRestrictionMeters,
          blockedEdgeCount: blockedIndices.length,
          nearbyConditionalTags: [...tagSummaries].map((s) => JSON.parse(s)),
        });
      }

      if (packed443.matchedFeatures === 0) {
        zeroMatchRoutes.push({
          traceId,
          routeIndex: routeIdx,
          role: isInitial ? "initial" : "reroute",
          totalMeters: packed443.totalMeters,
          d1TilesLoaded: packed443.d1TilesLoaded,
          outside443: packed443.outsideSurfaceDataMeters,
        });
      }

      const candEval = evaluateCandidateGeneration(route, mode, policy);
      if (candEval) {
        candidateSelectionSummaries.push({ traceId, routeIndex: routeIdx, ...candEval });
      }

      traceRoutes.push({
        routeIndex: routeIdx,
        role: isInitial ? "initial" : "reroute",
        recordedObjective: route.objective ?? null,
        recordedPave: route.pave ?? null,
        phase442: packed442,
        phase443: packed443,
      });
    }

    perTrace.push({
      traceId,
      version: trace.version,
      mode,
      fixes: trace.fixes?.length ?? 0,
      routesCount: trace.routes?.length ?? 0,
      replay: {
        reroutes: replay.reroutes,
        decisionDifferences: replay.differences.length,
        arrived: replay.arrived,
      },
      diagnosisCounts: diagnosis.counts,
      phase442: summarizeBucket(t442),
      phase443: summarizeBucket(t443),
      routes: traceRoutes,
    });
  }

  // Sensitivity check on the Phase 4.42 recorded 21 km vs 10.3 km reroute case (trace-10 r1)
  // Using trace-10 r1 measured Phase 4.43 unknownMeters (10 m) vs recorded 4.42 unknownMeters (19,183 m):
  const trace10 = perTrace.find((t) => t.traceId === "trace-10");
  const trace10R1 = trace10?.routes?.[1];
  const trace10Policy = optimizationPolicyFor("milan", "car");
  const trace10CandSummary = candidateSelectionSummaries.find((c) => c.traceId === "trace-10" && c.routeIndex === 1) ?? null;

  let shorterRoute443Sensitivity = null;
  if (trace10R1 && trace10CandSummary) {
    const file10 = files[9];
    const raw10 = JSON.parse(readFileSync(file10, "utf8"));
    const genCands = raw10.routes?.[1]?.generation?.candidates ?? [];
    if (genCands.length >= 2) {
      const longOrig = genCands.find((c) => c.meters > 18_000) ?? genCands[0];
      const shortOrig = genCands.find((c) => c.meters < 15_000 && c.meters >= 8_000) ?? genCands[1];
      const makeCand = (c, idx, unk) => ({
        source: c.source,
        route: {
          distance: c.meters,
          duration: c.seconds,
          provider: "valhalla-fossgis",
          profile: "auto",
          coordinates: [[9.2, 45.45], [9.2 + idx * 0.01, 45.45]],
          instructions: Array.from({ length: c.uTurns ?? 0 }, () => ({ direction: "uturn" })),
        },
        paveMeters: c.confirmedPave,
        riskMeters: c.weightedPave,
        surfaceScore: {
          paveMeters: c.confirmedPave,
          confirmedMeters: c.confirmedPave,
          unknownMeters: unk,
          totalMeters: c.meters,
          blockingRestrictionMeters: c.legal ? 0 : 10,
        },
      });
      // In 4.43, the 21 km route has 10 m unknown instead of 19,183 m; simulate 10.3 km having 0 m vs 200 m unknown.
      const fast443 = makeCand(longOrig, 0, trace10R1.phase443.unknownMeters);
      const shortZeroUnk = makeCand(shortOrig, 1, 0);
      const shortWith200mUnk = makeCand(shortOrig, 1, 200);
      shorterRoute443Sensitivity = {
        fastMeters: longOrig.meters,
        shortMeters: shortOrig.meters,
        fastUnknown442: longOrig.unknown,
        shortUnknown442: shortOrig.unknown,
        fastUnknown443: trace10R1.phase443.unknownMeters,
        pickedIfShortUnknown0m: Boolean(shorterRouteInstead([fast443, shortZeroUnk], fast443, "car", "balanced", null, trace10Policy, (a, b) => a === b)),
        pickedIfShortUnknown200m: Boolean(shorterRouteInstead([fast443, shortWith200mUnk], fast443, "car", "balanced", null, trace10Policy, (a, b) => a === b)),
      };
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    privacyNote: "Strictly offline aggregate comparison across 10 recorded GPS JSON traces; zero coordinates, street names, or timestamps exported.",
    traceCount: files.length,
    routeCount: b443All.routes,
    uniqueD1TilesLoaded: uniqueD1Tiles.size,
    overall: {
      phase442: summarizeBucket(b442All),
      phase443: summarizeBucket(b443All),
      deltas: {
        fieldVerifiedMeters: b443All.fieldVerifiedMeters - b442All.fieldVerifiedMeters,
        osmClassifiedMeters: b443All.osmClassifiedMeters - b442All.osmClassifiedMeters,
        aiPredictedMeters: b443All.aiPredictedMeters - b442All.aiPredictedMeters,
        unknownMeters: b443All.unknownMeters - b442All.unknownMeters,
        outsideSurfaceDataMeters: b443All.outsideSurfaceDataMeters - b442All.outsideSurfaceDataMeters,
        paveMeters: b443All.paveMeters - b442All.paveMeters,
        confirmedPaveMeters: b443All.confirmedPaveMeters - b442All.confirmedPaveMeters,
        probablePaveMeters: b443All.probablePaveMeters - b442All.probablePaveMeters,
        weightedPaveMeters: b443All.weightedPaveMeters - b442All.weightedPaveMeters,
        timedClosureMeters: b443All.timedClosureMeters - b442All.timedClosureMeters,
        blockingRestrictionMeters: b443All.blockingRestrictionMeters - b442All.blockingRestrictionMeters,
        matchedFeatures: b443All.matchedFeatures - b442All.matchedFeatures,
      },
    },
    splitByRole: {
      initialRoutes: {
        phase442: summarizeBucket(b442Initial),
        phase443: summarizeBucket(b443Initial),
      },
      reroutes: {
        phase442: summarizeBucket(b442Reroute),
        phase443: summarizeBucket(b443Reroute),
      },
    },
    routeDeltas,
    conditionalAccessFindings: conditionalDetails,
    zeroMatchRoutes,
    recordedCandidateSelection: candidateSelectionSummaries,
    shorterRoute443Sensitivity,
    traces: perTrace,
  };

  if (outArg) {
    writeFileSync(resolve(outArg), JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  console.log(JSON.stringify({
    overall: report.overall,
    splitByRole: report.splitByRole,
    conditionalAccessFindings: report.conditionalAccessFindings,
    zeroMatchRoutes: report.zeroMatchRoutes,
    shorterRoute443Sensitivity: report.shorterRoute443Sensitivity,
  }, null, 2));
} finally {
  conn.db.close();
}
