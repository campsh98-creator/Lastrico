/**
 * LASTRICO Phase 4.45 — Controlled Phase 4.43 vs Phase 4.45 Routing Benchmark
 *
 * Evaluates the actual modified `app/api/routes/route.ts` on the identical 20 Milan journeys + 4 stability pairs
 * across car, motorcycle, and bicycle (60 main + 12 stability = 72 cases) using the identical Phase 4.43
 * `milan-metro.sqlite` D1 dataset, and diffs directly against Phase 4.43 baseline (`valhalla-A0.json`).
 *
 * Usage:
 *   node --use-system-ca scripts/phase445-benchmark.mjs [--live] [--max-live=30]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server.js";
import { loadApi } from "../tests/helpers/load-api.mjs";
import { spatialRoadStore } from "../lib/spatial-road-store.ts";
import { scoreRoadIntelligence } from "../lib/road-intelligence-scoring.ts";
import { createD1OverlayIndex, d1RoadIntelligenceSource, getMetroTileKeysForCoordinates } from "../lib/d1-road-tiles.ts";
import { MILAN_METRO_COVERAGE_BOUNDS } from "../lib/surface-coverage.ts";
import { overlayRoadEvidence } from "../lib/road-evidence.ts";
import { romeDeparture } from "../lib/access-conditions.ts";
import { registerEvidenceDb } from "../lib/road-evidence-store.ts";
import { routesShareCorridor } from "../lib/route-candidates.ts";
import { uTurnCount } from "../lib/route-optimization.ts";

const CORPUS_IDS = [
  "brera-darsena",
  "duomo-isola",
  "castello-porta-venezia",
  "cordusio-porta-romana",
  "santambrogio-san-babila",
  "colonne-repubblica",
  "arco-pace-duomo",
  "brera-santa-sofia",
  "cadorna-cinque-giornate",
  "moscova-crocetta",
  "colonne-porta-genova",
  "corso-magenta-cordusio",
  "porta-garibaldi-missori",
  "de-angeli-san-babila",
  "citta-studi-duomo",
  "san-siro-citta-studi",
  "greco-lambrate",
  "barona-lodi-tibb",
  "baggio-san-siro",
  "bicocca-niguarda",
];

const STABILITY_BASE_IDS = [
  "castello-porta-venezia",
  "santambrogio-san-babila",
  "brera-santa-sofia",
  "corso-magenta-cordusio",
];

const MODES = ["car", "motorcycle", "bicycle"];
const DEPARTURE_ISO = "2026-11-09T12:00";
const DEPARTURE = romeDeparture(new Date("2026-11-09T11:00:00Z"));
const MATCH_METERS = { car: 12, motorcycle: 11, bicycle: 9 };
const EQUIV_METERS = { car: 32, motorcycle: 30, bicycle: 24 };

const args = process.argv.slice(2);
const arg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const live = args.includes("--live");
const maxLive = Number(arg("max-live") ?? 30);
const sqlitePath = arg("sqlite") ?? join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "milan-metro.sqlite");
const cacheDir = join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "phase444", "valhalla-cache");
const outDir = resolve("outputs/phase445-benchmark");
mkdirSync(cacheDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const fixture = JSON.parse(readFileSync("tests/fixtures/phase425-milan-journeys.json", "utf8"));
const journeys = CORPUS_IDS.map((id) => {
  const j = fixture.journeys.find((x) => x.id === id);
  if (!j) throw new Error(`Missing journey ${id}`);
  return j;
});
const stabilityCases = STABILITY_BASE_IDS.map((baseId) => {
  const s = fixture.stability.find((x) => x.baseId === baseId);
  if (!s) throw new Error(`Missing stability case for ${baseId}`);
  return s;
});

const db = new DatabaseSync(resolve(sqlitePath), { readOnly: true });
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

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function summarizeRows(rows) {
  const sum = (fn) => rows.reduce((acc, r) => acc + fn(r), 0);
  const ok = rows.filter((r) => r.status === 200 && r.safe);
  const illegal = ok.filter((r) => r.safe.blockingRestrictionMeters > 0).length;
  const totalPave = sum((r) => (r.safe ? r.safe.paveMeters : 0));
  const totalConfirmed = sum((r) => (r.safe ? r.safe.confirmedPaveMeters : 0));
  const totalWeighted = sum((r) => (r.safe ? r.safe.weightedPaveMeters : 0));
  const totalFastPave = sum((r) => (r.fast ? r.fast.paveMeters : 0));
  const totalFastConfirmed = sum((r) => (r.fast ? r.fast.confirmedPaveMeters : 0));
  const totalFastSeconds = sum((r) => (r.fast ? r.fast.seconds : 0));
  const totalFastMeters = sum((r) => (r.fast ? r.fast.meters : 0));
  const totalMeters = sum((r) => (r.safe ? r.safe.meters : 0));
  const totalSeconds = sum((r) => (r.safe ? r.safe.seconds : 0));
  const totalUnknown = sum((r) => (r.safe ? r.safe.unknownMeters : 0));
  const totalOsmClassified = sum((r) => (r.safe ? r.safe.evidenceSeparation.osmClassifiedMeters : 0));
  const totalFieldVerified = sum((r) => (r.safe ? r.safe.evidenceSeparation.fieldVerifiedMeters : 0));
  const totalAiPredicted = sum((r) => (r.safe ? r.safe.evidenceSeparation.aiPredictedMeters : 0));
  const totalZtl = sum((r) => (r.safe ? r.safe.ztlMeters : 0));
  const totalTimedClosure = sum((r) => (r.safe ? r.safe.timedClosureMeters : 0));
  const totalUTurns = sum((r) => (r.safe ? r.safe.uTurnCount : 0));
  const paveSavedVsFast = Math.max(0, totalFastPave - totalPave);
  const extraSecondsVsFast = totalSeconds - totalFastSeconds;
  const latencies = ok.map((r) => r.computeMs).sort((a, b) => a - b);
  const pct = (arr, q) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : 0);

  return {
    totalCases: rows.length,
    succeeded: ok.length,
    failed: rows.length - ok.length,
    illegalSelectedCount: illegal,
    distinctAlternativeCount: ok.filter((r) => r.hasDistinctAlternative).length,
    fastTotals: {
      meters: totalFastMeters,
      seconds: totalFastSeconds,
      paveMeters: totalFastPave,
      confirmedPaveMeters: totalFastConfirmed,
    },
    safeTotals: {
      meters: totalMeters,
      seconds: totalSeconds,
      paveMeters: totalPave,
      confirmedPaveMeters: totalConfirmed,
      weightedPaveMeters: totalWeighted,
      unknownMeters: totalUnknown,
      unknownPercent: totalMeters > 0 ? Number(((totalUnknown / totalMeters) * 100).toFixed(2)) : 0,
      fieldVerifiedMeters: totalFieldVerified,
      osmClassifiedMeters: totalOsmClassified,
      aiPredictedMeters: totalAiPredicted,
      ztlMeters: totalZtl,
      timedClosureMeters: totalTimedClosure,
      uTurns: totalUTurns,
    },
    detourEfficiency: {
      paveSavedVsFastMeters: paveSavedVsFast,
      extraSecondsVsFast,
      extraMetersVsFast: totalMeters - totalFastMeters,
      secondsPerPaveMeterSaved: paveSavedVsFast > 0 ? Number((extraSecondsVsFast / paveSavedVsFast).toFixed(3)) : null,
    },
    resources: {
      providerRequestsTotal: sum((r) => r.providerCalls ?? 0),
      liveRequestsTotal: sum((r) => r.liveCalls ?? 0),
      computeMsP50: pct(latencies, 0.5),
      computeMsP95: pct(latencies, 0.95),
      computeMsMax: latencies[latencies.length - 1] ?? 0,
      totalCpuMs: sum((r) => r.cpuMs ?? 0),
      peakRssMb: Number((Math.max(...rows.map((r) => r.rssMb ?? 0), 0)).toFixed(1)),
    },
  };
}

function summarizeByMode(rows) {
  const byMode = {};
  for (const mode of MODES) {
    byMode[mode] = summarizeRows(rows.filter((r) => r.mode === mode));
  }
  return byMode;
}

function computeStability(mainRows, shiftRows) {
  const pairs = [];
  for (const sr of shiftRows) {
    const base = mainRows.find((m) => m.id === sr.baseId && m.mode === sr.mode);
    if (!base?.safeCoords || !sr?.safeCoords) continue;
    const sameCorridor = routesShareCorridor(
      { coordinates: base.safeCoords, distance: base.safe.meters, duration: base.safe.seconds, instructions: [], provider: "valhalla-fossgis", profile: "auto" },
      { coordinates: sr.safeCoords, distance: sr.safe.meters, duration: sr.safe.seconds, instructions: [], provider: "valhalla-fossgis", profile: "auto" },
      EQUIV_METERS[sr.mode],
    );
    pairs.push({
      id: sr.id,
      mode: sr.mode,
      sameCorridor,
      paveDeltaMeters: sr.safe.paveMeters - base.safe.paveMeters,
      secondsDelta: sr.safe.seconds - base.safe.seconds,
    });
  }
  return {
    evaluatedPairs: pairs.length,
    sameCorridorCount: pairs.filter((p) => p.sameCorridor).length,
    corridorStabilityPercent: pairs.length ? Number(((pairs.filter((p) => p.sameCorridor).length / pairs.length) * 100).toFixed(1)) : 0,
    maxAbsPaveDeltaMeters: pairs.length ? Math.max(...pairs.map((p) => Math.abs(p.paveDeltaMeters))) : 0,
    pairs,
  };
}

async function scoreGeometryWithLastrico(coords, mode) {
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
  return scoreRoadIntelligence(coords, idx, MATCH_METERS[mode], mode, false, {
    departure: DEPARTURE,
    terminalWalkingForBicycle: true,
  });
}

async function packScoredRoute(coords, mode, meters, seconds, uTurns) {
  const sc = await scoreGeometryWithLastrico(coords, mode);
  const ztlMeters = Object.values(sc.ztlMetersByArea ?? {}).reduce((a, b) => a + b, 0);
  return {
    meters,
    seconds,
    paveMeters: sc.paveMeters,
    confirmedPaveMeters: sc.confirmedMeters,
    probablePaveMeters: sc.probableMeters,
    weightedPaveMeters: sc.weightedPaveMeters,
    unknownMeters: sc.unknownMeters,
    evidenceSeparation: sc.evidenceSeparation,
    blockingRestrictionMeters: sc.blockingRestrictionMeters,
    timedClosureMeters: sc.timedClosureMeters ?? 0,
    ztlMeters,
    uTurnCount: uTurns,
  };
}

function diffSummaries(a, b) {
  return {
    paveMeters: b.safeTotals.paveMeters - a.safeTotals.paveMeters,
    confirmedPaveMeters: b.safeTotals.confirmedPaveMeters - a.safeTotals.confirmedPaveMeters,
    weightedPaveMeters: b.safeTotals.weightedPaveMeters - a.safeTotals.weightedPaveMeters,
    unknownMeters: b.safeTotals.unknownMeters - a.safeTotals.unknownMeters,
    distanceMeters: b.safeTotals.meters - a.safeTotals.meters,
    seconds: b.safeTotals.seconds - a.safeTotals.seconds,
    uTurns: b.safeTotals.uTurns - a.safeTotals.uTurns,
    illegalSelectedCount: b.illegalSelectedCount - a.illegalSelectedCount,
    providerRequests: b.resources.providerRequestsTotal - a.resources.providerRequestsTotal,
  };
}

try {
  registerEvidenceDb(adapter);
  const nativeFetch = globalThis.fetch;
  let liveCount = 0;
  let lastNetAt = 0;
  let netQueue = Promise.resolve();
  let callStats = { total: 0, live: 0 };

  async function cachedValhallaFetch(url, init = {}) {
    const urlStr = String(url);
    if (!urlStr.includes("valhalla1.openstreetmap.de") && !urlStr.includes("project-osrm.org")) {
      return nativeFetch(url, init);
    }
    const reqObj = { url: urlStr, method: init.method ?? "GET", body: init.body ?? null };
    const key = sha256(JSON.stringify(reqObj));
    const file = join(cacheDir, `${key}.json`);
    let entry;
    if (existsSync(file)) {
      entry = JSON.parse(readFileSync(file, "utf8"));
    } else {
      if (!live) throw new Error(`Missing cached response ${key} (re-run with --live)`);
      if (liveCount >= maxLive) throw new Error(`Live budget exhausted (--max-live=${maxLive})`);
      liveCount += 1;
      callStats.live += 1;
      const pending = netQueue.then(async () => {
        const waitMs = Math.max(0, 1150 - (Date.now() - lastNetAt));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        lastNetAt = Date.now();
        const started = performance.now();
        const resp = await nativeFetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
        const text = await resp.text();
        return { status: resp.status, elapsedMs: Math.round(performance.now() - started), body: text, request: reqObj };
      });
      netQueue = pending.then(() => undefined, () => undefined);
      entry = await pending;
      if (entry.status >= 200 && entry.status < 500 && entry.status !== 429) {
        writeFileSync(file, JSON.stringify(entry));
      }
    }
    callStats.total += 1;
    return new Response(entry.body, { status: entry.status, headers: { "Content-Type": "application/json" } });
  }

  const installFetch = () => {
    globalThis.fetch = async (url, init) => {
      try { return await cachedValhallaFetch(url, init); } finally { installFetch(); }
    };
  };
  installFetch();

  const { GET } = await loadApi("app/api/routes/route.ts", { fresh: true });
  const rows = [];
  const shiftRows = [];

  async function runOne(j, mode, isShift) {
    callStats = { total: 0, live: 0 };
    installFetch();
    const params = new URLSearchParams({
      area: "milan",
      start: j.start.join(","),
      end: j.end.join(","),
      mode,
      avoid: "strong",
      departure: DEPARTURE_ISO,
    });
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const res = await GET(new NextRequest(`http://localhost/api/routes?${params}`));
    const payload = await res.json();
    const computeMs = Math.round(performance.now() - t0);
    const cpuDelta = process.cpuUsage(cpu0);
    const cpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);
    const rssMb = process.memoryUsage().rss / (1024 * 1024);

    const pack = async (r) => (r
      ? packScoredRoute(
        r.coordinates,
        mode,
        Math.round(r.distance * 1000),
        Math.round(r.minutes * 60),
        uTurnCount({ instructions: r.instructions ?? [] }),
      )
      : null);

    const row = {
      id: j.id,
      baseId: j.baseId ?? j.id,
      mode,
      status: res.status,
      error: payload.error ?? null,
      hasDistinctAlternative: Boolean(payload.hasDistinctAlternative),
      antiPaveStatus: payload.antiPave?.status ?? null,
      providerCalls: callStats.total,
      liveCalls: callStats.live,
      computeMs,
      cpuMs,
      rssMb,
      fast: res.status === 200 ? await pack(payload.fast) : null,
      safe: res.status === 200 ? await pack(payload.safe) : null,
      safeCoords: res.status === 200 && payload.safe ? payload.safe.coordinates : null,
    };
    if (isShift) shiftRows.push(row);
    else rows.push(row);
  }

  try {
    for (const j of journeys) for (const m of MODES) await runOne(j, m, false);
    for (const s of stabilityCases) for (const m of MODES) await runOne(s, m, true);
  } finally {
    globalThis.fetch = nativeFetch;
  }

  const stripCoords = (r) => ({ ...r, safeCoords: undefined });
  const p445 = {
    generatedAt: new Date().toISOString(),
    engine: "valhalla",
    variant: "phase445-actual-route-handler",
    departure: DEPARTURE_ISO,
    overall: summarizeRows(rows),
    byMode: summarizeByMode(rows),
    stability: computeStability(rows, shiftRows),
    cases: rows.map(stripCoords),
  };
  writeFileSync(join(outDir, "valhalla-P445.json"), JSON.stringify(p445, null, 2) + "\n");

  const a0 = JSON.parse(readFileSync(resolve("outputs/phase444-benchmark/valhalla-A0.json"), "utf8"));
  const caseDeltas = [];
  for (let i = 0; i < a0.cases.length; i += 1) {
    const x = a0.cases[i];
    const y = p445.cases[i];
    if (!x.safe || !y.safe) {
      if (x.status !== y.status) caseDeltas.push({ id: x.id, mode: x.mode, status443: x.status, status445: y.status });
      continue;
    }
    const dp = y.safe.paveMeters - x.safe.paveMeters;
    const dcp = y.safe.confirmedPaveMeters - x.safe.confirmedPaveMeters;
    const dwp = y.safe.weightedPaveMeters - x.safe.weightedPaveMeters;
    const dm = y.safe.meters - x.safe.meters;
    const ds = y.safe.seconds - x.safe.seconds;
    const du = y.safe.unknownMeters - x.safe.unknownMeters;
    const dc = (y.providerCalls ?? 0) - (x.providerCalls ?? 0);
    if (dp || dcp || dwp || dm || ds || du || dc) {
      caseDeltas.push({
        id: x.id,
        mode: x.mode,
        pave443: x.safe.paveMeters,
        pave445: y.safe.paveMeters,
        deltaPave: dp,
        confirmed443: x.safe.confirmedPaveMeters,
        confirmed445: y.safe.confirmedPaveMeters,
        deltaConfirmed: dcp,
        meters443: x.safe.meters,
        meters445: y.safe.meters,
        deltaMeters: dm,
        seconds443: x.safe.seconds,
        seconds445: y.safe.seconds,
        deltaSeconds: ds,
        unknown443: x.safe.unknownMeters,
        unknown445: y.safe.unknownMeters,
        deltaUnknown: du,
        calls443: x.providerCalls,
        calls445: y.providerCalls,
        deltaCalls: dc,
      });
    }
  }

  const comparison = {
    generatedAt: new Date().toISOString(),
    baseline: "Phase 4.43 (outputs/phase444-benchmark/valhalla-A0.json)",
    candidate: "Phase 4.45 (app/api/routes/route.ts with A2-alt2 & maxSlices=4)",
    overall: {
      phase443: a0.overall,
      phase445: p445.overall,
      deltas: diffSummaries(a0.overall, p445.overall),
    },
    byMode: Object.fromEntries(MODES.map((m) => [m, {
      phase443: a0.byMode[m],
      phase445: p445.byMode[m],
      deltas: diffSummaries(a0.byMode[m], p445.byMode[m]),
    }])),
    stability: {
      phase443: a0.stability,
      phase445: p445.stability,
    },
    changedCases: caseDeltas,
  };
  writeFileSync(join(outDir, "phase443-vs-445-milan.json"), JSON.stringify(comparison, null, 2) + "\n");
  console.log(JSON.stringify({
    overallDeltas: comparison.overall.deltas,
    byModeDeltas: Object.fromEntries(MODES.map((m) => [m, comparison.byMode[m].deltas])),
    stability: {
      phase443: `${a0.stability.corridorStabilityPercent}% (${a0.stability.sameCorridorCount}/${a0.stability.evaluatedPairs}), maxDelta=${a0.stability.maxAbsPaveDeltaMeters}m`,
      phase445: `${p445.stability.corridorStabilityPercent}% (${p445.stability.sameCorridorCount}/${p445.stability.evaluatedPairs}), maxDelta=${p445.stability.maxAbsPaveDeltaMeters}m`,
    },
    changedCasesCount: caseDeltas.length,
    liveRequestsUsed: liveCount,
  }, null, 2));
} finally {
  db.close();
}
