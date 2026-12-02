/**
 * LASTRICO Phase 4.44 — Controlled Milan Routing Benchmark Harness
 *
 * Evaluates Experiment A (Valhalla variants A0/A1/A2) and Experiment B (local GraphHopper 11.1
 * custom models GH-Base / GH-AntiPave / GH-AntiPave-Unk) on identical 20 Milan journeys + 4 stability
 * pairs across car, motorcycle, and bicycle (60 main + 12 stability = 72 cases per variant),
 * scoring every returned geometry with LASTRICO's exact `scoreRoadIntelligence` + Phase 4.43 `milan-metro.sqlite`.
 *
 * Usage:
 *   node --use-system-ca scripts/phase444-routing-benchmark.mjs --engine=valhalla --variant=A0 [--live] [--max-live=180]
 *   node --use-system-ca scripts/phase444-routing-benchmark.mjs --engine=valhalla --variant=A1 [--live] [--max-live=180]
 *   node --use-system-ca scripts/phase444-routing-benchmark.mjs --engine=valhalla --variant=A2 [--live] [--max-live=180]
 *   node scripts/phase444-routing-benchmark.mjs --engine=graphhopper --variant=GH-Base --gh-url=http://127.0.0.1:8989
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server.js";
import ts from "typescript";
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
const DEPARTURE_ISO = "2026-11-09T12:00"; // Monday noon Rome time (matches Phase 4.37 benchmark)
const DEPARTURE = romeDeparture(new Date("2026-11-09T11:00:00Z"));
const MATCH_METERS = { car: 12, motorcycle: 11, bicycle: 9 };
const EQUIV_METERS = { car: 32, motorcycle: 30, bicycle: 24 };

const args = process.argv.slice(2);
const arg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const engine = arg("engine") ?? "valhalla";
const variant = arg("variant") ?? (engine === "valhalla" ? "A0" : "GH-Base");
const selectedModes = arg("modes") ? arg("modes").split(",").filter((m) => MODES.includes(m)) : MODES;
const live = args.includes("--live");
const maxLive = Number(arg("max-live") ?? 180);
const only = arg("only");
const ghUrl = arg("gh-url") ?? "http://127.0.0.1:8989";
const sqlitePath = arg("sqlite") ?? join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "milan-metro.sqlite");
const cacheDir = join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "phase444", "valhalla-cache");
const outDir = resolve("outputs/phase444-benchmark");
mkdirSync(cacheDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const fixture = JSON.parse(readFileSync("tests/fixtures/phase425-milan-journeys.json", "utf8"));
const journeys = CORPUS_IDS.filter((id) => !only || id === only).map((id) => {
  const j = fixture.journeys.find((x) => x.id === id);
  if (!j) throw new Error(`Missing journey ${id}`);
  return j;
});
const stabilityCases = STABILITY_BASE_IDS.filter((id) => !only || id === only).map((baseId) => {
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
  for (const mode of selectedModes) {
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

async function loadHandlerForVariant(variantName) {
  if (!["A2", "A2-slices8", "A2-alt2"].includes(variantName)) return loadApi("app/api/routes/route.ts", { fresh: true });
  const rootUrl = new URL("../", import.meta.url);
  const file = new URL("app/api/routes/route.ts", rootUrl);
  let source = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  const useSlices8 = variantName === "A2" || variantName === "A2-slices8";
  const useAlt2 = variantName === "A2" || variantName === "A2-alt2";
  if (useAlt2) {
    const s1 = source.replace(
      "import { fetchValhallaCustomizedRoute, fetchValhallaRouteExcluding, normalizedHeading, withProviderTimeout, type ProviderMeter } from \"@/lib/routing-providers\";",
      "import { fetchValhallaCustomizedRoute, fetchValhallaCustomizedRoutes, fetchValhallaRouteExcluding, normalizedHeading, withProviderTimeout, type ProviderMeter } from \"@/lib/routing-providers\";",
    );
    if (s1 === source) throw new Error(`${variantName} patch 1 failed`);
    source = s1;
  }
  if (useSlices8) {
    const s2 = source.replace(
      "const { factors, totalPenalizedMeters } = buildLinearCostFactors(roughSlices, 15.0, 4);",
      "const { factors, totalPenalizedMeters } = buildLinearCostFactors(roughSlices, 15.0, 8);",
    );
    if (s2 === source) throw new Error(`${variantName} patch 2 failed`);
    source = s2;
  }
  if (useAlt2) {
    const s3 = source.replace(
      `        const first = await fetchValhallaCustomizedRoute(
          [start, end],
          mode,
          [...factors, ...trafficFactors],
          Math.min(deadline - 2_000, Date.now() + 3_500),
          request.signal,
          meter,
        );
        if (!first) surfaceAwareFailed = true;
        if (first) {
          await ensureRouteCovered(first.coordinates);
          await adoptTraffic(first);
          // Phase 4.25: penalising only the fastest route's stones often moved the provider onto a
          // parallel stone street (Milan benchmark: the median penalised candidate kept all its
          // confirmed pavé). When it still keeps half the stone, a refinement also penalises the
          // stones seen on the other legal provider routes and on that candidate. It runs after the
          // established detours, and only if they too leave half the stone: it only adds a
          // candidate. Every shape is provider geometry, so Valhalla can walk it.
          const firstScored = scoredCandidate(first, "surface-aware-valhalla");
          if (keepsPenalisedRoute(firstScored)) surfaceAwareRoutes.push(first);
          else surfaceAwareDiscarded += 1;`,
      `        const firstBatch = await fetchValhallaCustomizedRoutes(
          [start, end],
          mode,
          [...factors, ...trafficFactors],
          true,
          Math.min(deadline - 2_000, Date.now() + 3_500),
          request.signal,
          meter,
        );
        const first = firstBatch[0] ?? null;
        if (!first) surfaceAwareFailed = true;
        if (first) {
          for (const candidateRoute of firstBatch) {
            await ensureRouteCovered(candidateRoute.coordinates);
            await adoptTraffic(candidateRoute);
            const candidateScored = scoredCandidate(candidateRoute, "surface-aware-valhalla");
            if (keepsPenalisedRoute(candidateScored)) surfaceAwareRoutes.push(candidateRoute);
            else surfaceAwareDiscarded += 1;
          }
          const firstScored = scoredCandidate(first, "surface-aware-valhalla");`,
    );
    if (s3 === source) throw new Error(`${variantName} patch 3 failed`);
    source = s3;
  }
  source = source.replace(/from "([^"]+)"/g, (original, specifier) => {
    if (specifier === "next/server") return `from "${new URL("node_modules/next/server.js", rootUrl).href}"`;
    if (specifier.startsWith("@/")) {
      const target = new URL(specifier.slice(2), rootUrl);
      return specifier.endsWith(".json") ? `from "${target.href}" with { type: "json" }`
        : /\.(mjs|js|ts)$/.test(specifier) ? `from "${target.href}"` : `from "${target.href}.ts"`;
    }
    if (specifier.startsWith(".")) return `from "${new URL(specifier + ".ts", file).href}"`;
    return original;
  });
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    fileName: file.pathname,
  });
  return import(`data:text/javascript;base64,${Buffer.from(`${outputText}\n// A2 ${Date.now()}`).toString("base64")}`);
}

async function runValhalla() {
  registerEvidenceDb(adapter);
  const nativeFetch = globalThis.fetch;
  let liveCount = 0;
  let lastNetAt = 0;
  let netQueue = Promise.resolve();
  let callStats = { total: 0, live: 0 };

  function mutateBodyForVariant(bodyStr) {
    if (variant === "A0" || !bodyStr) return bodyStr;
    const obj = JSON.parse(bodyStr);
    if (variant === "A1") {
      if (obj.costing === "bicycle" && obj.costing_options?.bicycle) {
        obj.costing_options.bicycle.avoid_bad_surfaces = 1.0;
      }
    } else if (variant === "A2") {
      // A2 patch runs in-memory on route.ts (alternates: 2 + maxSlices: 8); wire JSON stays faithful to route.ts
    }
    return JSON.stringify(obj);
  }

  async function cachedValhallaFetch(url, init = {}) {
    const urlStr = String(url);
    if (!urlStr.includes("valhalla1.openstreetmap.de") && !urlStr.includes("project-osrm.org")) {
      return nativeFetch(url, init);
    }
    const mutatedBody = urlStr.includes("valhalla1.openstreetmap.de") ? mutateBodyForVariant(init.body ?? null) : (init.body ?? null);
    const reqObj = { url: urlStr, method: init.method ?? "GET", body: mutatedBody };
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
        const resp = await nativeFetch(url, { ...init, body: mutatedBody, signal: AbortSignal.timeout(15_000) });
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

  const { GET } = await loadHandlerForVariant(variant);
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

    // Re-score fast & safe strictly through scoreRoadIntelligence + D1 so metrics are apples-to-apples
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
    console.log(`[${variant}] ${isShift ? "SHIFT " : ""}${j.id} ${mode} -> ${res.status} (${computeMs}ms, calls=${callStats.total}, live=${callStats.live}) pave=${row.fast?.paveMeters ?? "-"}->${row.safe?.paveMeters ?? "-"} unk=${row.safe?.unknownMeters ?? "-"}`);
  }

  try {
    for (const j of journeys) for (const m of selectedModes) await runOne(j, m, false);
    for (const s of stabilityCases) for (const m of selectedModes) await runOne(s, m, true);
  } finally {
    globalThis.fetch = nativeFetch;
  }

  const stripCoords = (r) => ({ ...r, safeCoords: undefined });
  const result = {
    generatedAt: new Date().toISOString(),
    engine: "valhalla",
    variant,
    departure: DEPARTURE_ISO,
    overall: summarizeRows(rows),
    byMode: summarizeByMode(rows),
    stability: computeStability(rows, shiftRows),
    cases: rows.map(stripCoords),
  };
  writeFileSync(join(outDir, `valhalla-${variant}.json`), JSON.stringify(result, null, 2));
  console.log(`Saved ${join(outDir, `valhalla-${variant}.json`)} | live=${liveCount}`);
}

const GH_MODELS = {
  "GH-Base": () => ({}),
  "GH-AntiPave": () => ({
    priority: [
      { if: "surface == COBBLESTONE", multiply_by: "0.06" },
      { if: "surface == PAVING_STONES", multiply_by: "0.25" },
      { if: "smoothness == BAD || smoothness == VERY_BAD || smoothness == HORRIBLE || smoothness == IMPASSABLE", multiply_by: "0.2" },
      { if: "surface == GRAVEL || surface == UNPAVED || surface == DIRT || surface == COMPACTED", multiply_by: "0.1" },
    ],
  }),
  "GH-AntiPave-ConservativeUnk": () => ({
    priority: [
      { if: "surface == COBBLESTONE", multiply_by: "0.06" },
      { if: "surface == PAVING_STONES", multiply_by: "0.25" },
      { if: "smoothness == BAD || smoothness == VERY_BAD || smoothness == HORRIBLE || smoothness == IMPASSABLE", multiply_by: "0.2" },
      { if: "surface == GRAVEL || surface == UNPAVED || surface == DIRT || surface == COMPACTED", multiply_by: "0.1" },
      { if: "surface == MISSING", multiply_by: "0.85" },
    ],
  }),
};

function ghInstructionUTurns(instructions) {
  if (!Array.isArray(instructions)) return 0;
  // GraphHopper sign codes: -98 = U_TURN_UNKNOWN, -8 = U_TURN_LEFT, 8 = U_TURN_RIGHT
  return instructions.filter((ins) => ins.sign === -98 || ins.sign === -8 || ins.sign === 8).length;
}

async function queryGraphHopper(start, end, mode, customModel) {
  const profile = mode === "bicycle" ? "bike" : mode === "motorcycle" ? "motorcycle" : "car";
  const body = {
    points: [start, end],
    profile,
    points_encoded: false,
    instructions: true,
    calc_points: true,
    ...(Object.keys(customModel).length > 0 ? { "ch.disable": true, custom_model: customModel } : {}),
  };
  const t0 = performance.now();
  const res = await fetch(`${ghUrl}/route`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const computeMs = Math.round(performance.now() - t0);
  const text = await res.text();
  if (!res.ok) return { status: res.status, computeMs, error: text.slice(0, 200) };
  const json = JSON.parse(text);
  const path = json.paths?.[0];
  if (!path?.points?.coordinates?.length) return { status: 422, computeMs, error: "No path returned" };
  return {
    status: 200,
    computeMs,
    meters: Math.round(path.distance),
    seconds: Math.round(path.time / 1000),
    coordinates: path.points.coordinates,
    uTurns: ghInstructionUTurns(path.instructions),
  };
}

async function runGraphHopper() {
  const modelFn = GH_MODELS[variant];
  if (!modelFn) throw new Error(`Unknown GraphHopper variant: ${variant}`);
  const customModel = modelFn();
  const rows = [];
  const shiftRows = [];

  async function runOne(j, mode, isShift) {
    const baseRes = await queryGraphHopper(j.start, j.end, mode, {});
    const targetRes = Object.keys(customModel).length === 0 ? baseRes : await queryGraphHopper(j.start, j.end, mode, customModel);

    const scoreGh = async (r) => (r && r.status === 200
      ? packScoredRoute(r.coordinates, mode, r.meters, r.seconds, r.uTurns)
      : null);

    const fast = await scoreGh(baseRes);
    const safe = await scoreGh(targetRes);
    const hasDistinctAlternative = Boolean(
      fast && safe && !routesShareCorridor(
        { coordinates: baseRes.coordinates, distance: fast.meters, duration: fast.seconds, instructions: [], provider: "valhalla-fossgis", profile: "auto" },
        { coordinates: targetRes.coordinates, distance: safe.meters, duration: safe.seconds, instructions: [], provider: "valhalla-fossgis", profile: "auto" },
        EQUIV_METERS[mode],
      ),
    );
    const row = {
      id: j.id,
      baseId: j.baseId ?? j.id,
      mode,
      status: targetRes.status,
      error: targetRes.error ?? null,
      hasDistinctAlternative,
      providerCalls: Object.keys(customModel).length === 0 ? 1 : 2,
      liveCalls: 0,
      computeMs: targetRes.computeMs,
      cpuMs: 0,
      rssMb: process.memoryUsage().rss / (1024 * 1024),
      fast,
      safe,
      safeCoords: targetRes.status === 200 ? targetRes.coordinates : null,
    };
    if (isShift) shiftRows.push(row);
    else rows.push(row);
    console.log(`[${variant}] ${isShift ? "SHIFT " : ""}${j.id} ${mode} -> ${row.status} (${row.computeMs}ms) pave=${fast?.paveMeters ?? "-"}->${safe?.paveMeters ?? "-"} unk=${safe?.unknownMeters ?? "-"}`);
  }

  for (const j of journeys) for (const m of selectedModes) await runOne(j, m, false);
  for (const s of stabilityCases) for (const m of selectedModes) await runOne(s, m, true);

  const stripCoords = (r) => ({ ...r, safeCoords: undefined });
  const result = {
    generatedAt: new Date().toISOString(),
    engine: "graphhopper",
    variant,
    departure: DEPARTURE_ISO,
    overall: summarizeRows(rows),
    byMode: summarizeByMode(rows),
    stability: computeStability(rows, shiftRows),
    cases: rows.map(stripCoords),
  };
  writeFileSync(join(outDir, `graphhopper-${variant}.json`), JSON.stringify(result, null, 2));
  console.log(`Saved ${join(outDir, `graphhopper-${variant}.json`)}`);
}

try {
  if (engine === "valhalla") await runValhalla();
  else if (engine === "graphhopper") await runGraphHopper();
  else throw new Error(`Unsupported engine: ${engine}`);
} finally {
  db.close();
}
