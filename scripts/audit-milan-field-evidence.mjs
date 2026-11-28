/** Offline only. Reads a private trace; outputs aggregate public-road evidence without GPS fixes,
 * route endpoints, device times, instructions or whole-trip geometry. No network/database writes.
 * node scripts/audit-milan-field-evidence.mjs <trace.json> [report.json]
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { spatialRoadStore } from "../lib/spatial-road-store.ts";
import { EdgeMemo, geographicDistance, scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { selectOptimizedRoute } from "../lib/route-optimization.ts";

const TARGET_ROADS = new Set(["Via Giuseppe Ripamonti", "Corso Lodi"]);
const CAR_POLICY = {
  minimumPaveReduction: 20, balancedPaveDivisor: 500, uTurnPenaltySeconds: 60,
  limits: { balanced: { factor: 1.22, seconds: 180 }, strong: { factor: 1.42, seconds: 420 }, maximum: { factor: 1.7, seconds: 720 } },
};

/** Candidate metrics are rounded trace diagnostics. Geometry is deliberately unavailable, so
 * every recorded candidate is treated as distinct; this measures selection only, not generation. */
export function compareRecordedCandidates(recorded) {
  const candidates = recorded.map((c) => ({
    source: c.source,
    route: {
      duration: c.seconds, distance: c.meters, coordinates: [],
      provider: "valhalla-fossgis", profile: "auto",
      instructions: Array.from({ length: c.uTurns ?? 0 }, () => ({ direction: "uturn" })),
    },
    paveMeters: c.confirmedPave,
    riskMeters: c.weightedPave,
    surfaceScore: {
      confirmedMeters: c.confirmedPave, probableMeters: 0,
      unknownMeters: c.unknown, totalMeters: c.meters,
      smoothMeters: Math.max(0, c.meters - c.confirmedPave - c.unknown),
      blockingRestrictionMeters: c.legal ? 0 : c.meters,
    },
  }));
  const fast = candidates.find((c, i) => recorded[i].verdict === "fastest");
  if (!fast) return null;
  return Object.fromEntries(["balanced", "strong", "maximum"].map((avoidance) => {
    const selected = selectOptimizedRoute(candidates, fast, "car", avoidance, null, CAR_POLICY, (a, b) => a === b);
    return [avoidance, {
      source: selected.safe.source, seconds: selected.safe.route.duration,
      knownPaveMeters: selected.safe.paveMeters, unknownMeters: selected.safe.surfaceScore.unknownMeters,
      verdicts: Object.fromEntries(candidates.map((c) => [c.source, selected.verdicts.get(c)])),
    }];
  }));
}

export async function auditMilanFieldTrace(trace) {
  const routes = [];
  for (const [routeIndex, route] of trace.routes.entries()) {
    await spatialRoadStore.preloadTiles(spatialRoadStore.getTileKeysForCoordinates(route.coordinates, 50));
    const scoped = spatialRoadStore.getScopedIntelligence(route.coordinates, 50);
    const memo = new EdgeMemo();
    const score = scoreRoadIntelligence(route.coordinates, scoped.surfaceIndex, 12, "car", false, { edgeMemo: memo });
    const matchedWays = new Map();
    for (let i = 1; i < route.coordinates.length; i++) {
      const a = route.coordinates[i - 1], b = route.coordinates[i];
      const samples = memo.get(a, b) ?? [];
      const length = geographicDistance(a, b) / samples.length;
      for (const { best } of samples) {
        if (!best || !TARGET_ROADS.has(best.name)) continue;
        const row = matchedWays.get(best.osmWayId) ?? {
          name: best.name, osmWayId: best.osmWayId, matchedMeters: 0,
          surface: best.surface.value, category: best.surfaceCategory,
          source: best.surface.sourceId, authority: best.surface.authority,
          confidence: best.surface.confidence, observedAt: best.surface.observedAt,
          // OSM's modification time is not a physical survey date.
          rawSurface: best.rawTags?.surface ?? null,
          bicycleSurface: best.rawTags?.surface_bike ?? null,
        };
        row.matchedMeters += length;
        matchedWays.set(best.osmWayId, row);
      }
    }
    routes.push({
      routeIndex, journeyObjective: route.journeyObjective ?? null, displayedKind: route.objective ?? null,
      recorded: route.pave,
      recomputed: { confirmedMeters: score.confirmedMeters, probableMeters: score.probableMeters,
        unknownMeters: score.unknownMeters, smoothMeters: score.smoothMeters },
      matchedPublicRoads: [...matchedWays.values()].map((w) => ({ ...w, matchedMeters: Math.round(w.matchedMeters * 10) / 10 })),
      recordedCandidates: route.generation?.candidates ?? [],
      selectionOnRecordedMetrics: route.generation ? compareRecordedCandidates(route.generation.candidates) : null,
    });
  }
  return {
    schema: "lastrico-milan-field-audit", version: 1, mode: "car", routes,
    limitations: [
      "GPS positions prove proximity and travel, never road material.",
      "Ripamonti user report conflicts with OSM asphalt; exact observed stone stretch is not localized.",
      "Corso Lodi has separate carriageways. The matched lateral carriageway is asphalt/concrete in OSM; a name-wide stone override would be false.",
      "Recorded candidate metrics are rounded; selection comparison assumes distinct legal provider routes, no extra-minute cap, and evaluates each avoidance level because preferences are absent from this trace.",
      "No live provider search or fresh on-street survey is performed.",
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Usage: node scripts/audit-milan-field-evidence.mjs <private-trace.json> [report.json]");
  const report = await auditMilanFieldTrace(JSON.parse(await readFile(process.argv[2], "utf8")));
  const text = JSON.stringify(report, null, 2) + "\n";
  if (process.argv[3]) await writeFile(process.argv[3], text);
  else process.stdout.write(text);
}
