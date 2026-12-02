/**
 * LASTRICO Phase 4.44 — Experiment C: Physical Road Intelligence Benchmark
 *
 * Evaluates free iPhone PWA sensor pipelines derived from:
 * - debi910/rollmap (MIT): ISO 2631-1:1997 Wk frequency weighting, comfort bands, VDV, crest-factor jolt detector
 * - neerajkumar-n/asphalt (Apache-2.0): Gravity-projected road-normal acceleration, speed gate, rolling-median spike detector
 *
 * Tests 7 physical road/mount regimes at 50 Hz (1,500 samples = 30 s per trace) to quantify:
 * 1. Phone mount orientation invariance (flat vs upright vs 45-deg tilt)
 * 2. Smooth vs rough ride discrimination (F1 / accuracy)
 * 3. Material confusion rate (degraded asphalt vs sett/cobblestone)
 * 4. Isolated pothole/jolt detection vs engine-idle false positives
 * 5. CPU & memory cost per minute of 50 Hz processing in JS (PWA feasibility)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const TAU = 2 * Math.PI;
const FS = 50; // 50 Hz sampling (iOS Safari DeviceMotion typical cadence ~50-60 Hz)

// Exact ISO 2631-1:1997 Wk magnitude transfer function (from debi910/rollmap src/core/wk.ts, MIT)
function wkMagnitude(f) {
  if (f <= 0) return 0;
  const w = TAU * f;
  const s = [0, w];
  const s2 = [-w * w, 0];
  const w1 = TAU * 0.4;
  const w2 = TAU * 100;
  const q12 = 1 / Math.SQRT2;
  const w3 = TAU * 12.5;
  const w4 = TAU * 12.5;
  const q4 = 0.63;
  const w5 = TAU * 2.37;
  const q5 = 0.91;
  const w6 = TAU * 3.35;
  const q6 = 0.91;

  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const div = (a, b) => {
    const d = b[0] * b[0] + b[1] * b[1];
    return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
  };
  const abs = (a) => Math.hypot(a[0], a[1]);

  const hh = div(s2, [s2[0] + w1 * w1, s[1] * (w1 / q12)]);
  const hl = div([w2 * w2, 0], [s2[0] + w2 * w2, s[1] * (w2 / q12)]);
  const ht = div([1, w / w3], [1 - (w * w) / (w4 * w4), w / (q4 * w4)]);
  const hs = div([s2[0] + w5 * w5, s[1] * (w5 / q5)], [s2[0] + w6 * w6, s[1] * (w6 / q6)]);
  return abs(mul(mul(hh, hl), mul(ht, hs)));
}

// Deterministic PRNG (Mulberry32)
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(TAU * u2);
}

// Rotate a body-vertical signal [0, 0, az] into arbitrary phone mount orientation unit vector gHat, plus lateral noise
function mountSignal(azTrace, gHat, rng, lateralSigma = 0.15) {
  // Build two orthogonal unit axes perpendicular to gHat
  const ref = Math.abs(gHat[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (v) => {
    const m = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / m, v[1] / m, v[2] / m];
  };
  const u = norm(cross(gHat, ref));
  const v = norm(cross(gHat, u));
  return Array.from(azTrace, (az) => {
    const lx = gaussian(rng) * lateralSigma;
    const ly = gaussian(rng) * lateralSigma;
    return {
      ax: az * gHat[0] + lx * u[0] + ly * v[0],
      ay: az * gHat[1] + lx * u[1] + ly * v[1],
      az: az * gHat[2] + lx * u[2] + ly * v[2],
      gx: gHat[0] * 9.81,
      gy: gHat[1] * 9.81,
      gz: gHat[2] * 9.81,
    };
  });
}

function generateTrace(kind, gHat, seed) {
  const rng = makeRng(seed);
  const n = 30 * FS; // 30 seconds at 50 Hz
  const az = new Float64Array(n);
  const speedMps = new Float64Array(n);
  const gyroDegSec = new Float64Array(n);
  const trueEvents = [];

  for (let i = 0; i < n; i += 1) {
    const t = i / FS;
    if (kind === "idle_engine") {
      speedMps[i] = 0;
      az[i] = 1.1 * Math.sin(TAU * 24 * t) + 0.4 * Math.sin(TAU * 48 * t) + gaussian(rng) * 0.15;
      gyroDegSec[i] = Math.abs(gaussian(rng) * 0.4);
    } else if (kind === "smooth_asphalt_25kmh") {
      speedMps[i] = 25 / 3.6;
      az[i] = 0.16 * Math.sin(TAU * 4.2 * t) + gaussian(rng) * 0.14;
      gyroDegSec[i] = Math.abs(gaussian(rng) * 0.8);
    } else if (kind === "stiff_suspension_smooth_35kmh") {
      speedMps[i] = 35 / 3.6;
      az[i] = 0.25 * Math.sin(TAU * 16 * t) + 0.35 * Math.sin(TAU * 23 * t) + gaussian(rng) * 0.22;
      gyroDegSec[i] = Math.abs(gaussian(rng) * 1.2);
    } else if (kind === "pave_sett_18kmh") {
      speedMps[i] = 18 / 3.6;
      // 5 m/s over 15 cm sett pitches -> ~33 Hz wheel contact + 6-11 Hz chassis/suspension resonance
      az[i] = 1.45 * Math.sin(TAU * 6.5 * t) + 0.95 * Math.sin(TAU * 10.5 * t) + 0.7 * Math.sin(TAU * 21 * t) + gaussian(rng) * 0.35;
      gyroDegSec[i] = 3.5 + Math.abs(gaussian(rng) * 2.0);
    } else if (kind === "degraded_asphalt_25kmh") {
      speedMps[i] = 25 / 3.6;
      // Cracked/patched asphalt produces strong 3-9 Hz vertical vibration — similar Wk RMS to sett!
      az[i] = 1.30 * Math.sin(TAU * 4.8 * t) + 0.85 * Math.sin(TAU * 8.2 * t) + gaussian(rng) * 0.45;
      gyroDegSec[i] = 3.0 + Math.abs(gaussian(rng) * 1.8);
    } else if (kind === "pothole_event_30kmh") {
      speedMps[i] = 30 / 3.6;
      az[i] = 0.15 * Math.sin(TAU * 4.0 * t) + gaussian(rng) * 0.14;
      gyroDegSec[i] = Math.abs(gaussian(rng) * 0.8);
    } else if (kind === "speed_bump_20kmh") {
      speedMps[i] = 20 / 3.6;
      az[i] = 0.15 * Math.sin(TAU * 3.5 * t) + gaussian(rng) * 0.14;
      gyroDegSec[i] = Math.abs(gaussian(rng) * 0.8);
    }
  }

  if (kind === "pothole_event_30kmh") {
    for (const centerIdx of [250, 750, 1200]) {
      trueEvents.push(centerIdx / FS);
      // Dip (-4 m/s2) followed by sharp spike (+10 m/s2) over ~220 ms
      for (let k = -6; k <= 6; k += 1) {
        const idx = centerIdx + k;
        if (k < -1) az[idx] -= 4.2 * Math.exp(-((k + 3) ** 2) / 3);
        else az[idx] += 10.2 * Math.exp(-((k - 2) ** 2) / 3);
        gyroDegSec[idx] += 14 * Math.exp(-(k ** 2) / 6);
      }
    }
  }
  if (kind === "speed_bump_20kmh") {
    for (const centerIdx of [400, 1050]) {
      trueEvents.push(centerIdx / FS);
      for (let k = -18; k <= 18; k += 1) {
        az[centerIdx + k] += 3.2 * Math.sin((Math.PI * (k + 18)) / 18) * Math.exp(-(k ** 2) / 140);
        gyroDegSec[centerIdx + k] += 22 * Math.exp(-(k ** 2) / 60);
      }
    }
  }

  const samples = mountSignal(az, gHat, rng, 0.12);
  return {
    samples: samples.map((s, i) => ({ ...s, speedMps: speedMps[i], gyroDegSec: gyroDegSec[i] })),
    trueEvents,
  };
}

// Compute DFT Wk-weighted RMS over a 1-second (50-sample) Hann-windowed block (Parseval normalized)
function windowWkRms(values) {
  const N = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / N;
  let weightedPower = 0;
  let peak = 0;
  for (let i = 0; i < N; i += 1) {
    const v = Math.abs(values[i] - mean);
    if (v > peak) peak = v;
  }
  // Real DFT up to Nyquist (k = 1..N/2)
  for (let k = 1; k <= Math.floor(N / 2); k += 1) {
    const freq = (k * FS) / N;
    const wk = wkMagnitude(freq);
    let re = 0;
    let im = 0;
    for (let n = 0; n < N; n += 1) {
      const x = values[n] - mean;
      const angle = (TAU * k * n) / N;
      re += x * Math.cos(angle);
      im -= x * Math.sin(angle);
    }
    const scale = (k === N / 2 && N % 2 === 0) ? 1 : 2;
    weightedPower += scale * (re * re + im * im) * (wk * wk) / (N * N);
  }
  const aw = Math.sqrt(weightedPower);
  const crest = aw > 1e-6 ? peak / aw : 0;
  return { aw, peak, crest };
}

function analyzeTrace(trace) {
  const n = trace.samples.length;
  const aNormal = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const s = trace.samples[i];
    const gNorm = Math.hypot(s.gx, s.gy, s.gz) || 9.81;
    aNormal[i] = (s.ax * s.gx + s.ay * s.gy + s.az * s.gz) / gNorm;
  }

  // 1-second rolling windows for ISO 2631-1 Wk comfort (rollmap)
  const windows = [];
  for (let start = 0; start + FS <= n; start += FS) {
    const speedMean = trace.samples.slice(start, start + FS).reduce((a, s) => a + s.speedMps, 0) / FS;
    if (speedMean < 15 / 3.6) continue; // Speed gate >= 15 km/h (asphalt)
    const { aw, peak, crest } = windowWkRms(Array.from(aNormal.subarray(start, start + FS)));
    windows.push({ sec: start / FS, aw, peak, crest, isJolt: peak >= 8.0 && (crest >= 3.8 || peak >= 16.0) });
  }

  // Rolling-median spike/dip detector (asphalt)
  const spikes = [];
  let lastSpikeSample = -Infinity;
  const halfWin = 25;
  for (let i = halfWin; i < n; i += 1) {
    if (trace.samples[i].speedMps < 15 / 3.6) continue;
    if (i - lastSpikeSample < Math.round(1.5 * FS)) continue; // 1500 ms cooldown
    const slice = Array.from(aNormal.subarray(i - halfWin, i + 1)).sort((a, b) => a - b);
    const median = slice[Math.floor(slice.length / 2)];
    const dev = Math.abs(aNormal[i] - median);
    if (dev >= 4.0 && trace.samples[i].gyroDegSec >= 3.0) {
      spikes.push({ sec: Number((i / FS).toFixed(2)), dev: Number(dev.toFixed(2)) });
      lastSpikeSample = i;
    }
  }

  const meanAw = windows.length ? windows.reduce((a, w) => a + w.aw, 0) / windows.length : 0;
  const p90Aw = windows.length
    ? [...windows].sort((a, b) => a.aw - b.aw)[Math.min(windows.length - 1, Math.floor(windows.length * 0.9))].aw
    : 0;
  const joltWindows = windows.filter((w) => w.isJolt).length;
  // Inferred roughness tier (never pavement material!)
  const inferredRoughness = windows.length === 0
    ? "gated_stationary"
    : meanAw >= 0.85
      ? "rough_continuous"
      : meanAw >= 0.45
        ? "moderate_roughness"
        : "smooth_ride";

  return {
    activeWindows: windows.length,
    meanWkRms: Number(meanAw.toFixed(3)),
    p90WkRms: Number(p90Aw.toFixed(3)),
    joltWindows,
    spikesDetected: spikes,
    inferredRoughness,
  };
}

const MOUNTS = [
  { name: "flat", gHat: [0, 0, 1] },
  { name: "upright", gHat: [0, 1, 0] },
  { name: "tilted45", gHat: [0, Math.SQRT1_2, Math.SQRT1_2] },
];

const REGIMES = [
  { kind: "idle_engine", expectedRough: false, isSett: false },
  { kind: "smooth_asphalt_25kmh", expectedRough: false, isSett: false },
  { kind: "stiff_suspension_smooth_35kmh", expectedRough: false, isSett: false },
  { kind: "pave_sett_18kmh", expectedRough: true, isSett: true },
  { kind: "degraded_asphalt_25kmh", expectedRough: true, isSett: false },
  { kind: "pothole_event_30kmh", expectedRough: false, isSett: false, expectedSpikes: 3 },
  { kind: "speed_bump_20kmh", expectedRough: false, isSett: false, expectedSpikes: 0 },
];

const t0 = performance.now();
const cpu0 = process.cpuUsage();
const perRegime = [];
let maxOrientationErrorPct = 0;

for (const reg of REGIMES) {
  const byMount = {};
  for (const m of MOUNTS) {
    const trace = generateTrace(reg.kind, m.gHat, 444 + reg.kind.length);
    byMount[m.name] = analyzeTrace(trace);
  }
  const baseAw = byMount.flat.meanWkRms;
  if (baseAw > 0.05) {
    for (const m of ["upright", "tilted45"]) {
      const relErr = (Math.abs(byMount[m].meanWkRms - baseAw) / baseAw) * 100;
      if (relErr > maxOrientationErrorPct) maxOrientationErrorPct = relErr;
    }
  }
  perRegime.push({
    regime: reg.kind,
    expectedRoughContinuous: reg.expectedRough,
    trueMaterialIsSett: reg.isSett,
    flat: byMount.flat,
    upright: byMount.upright,
    tilted45: byMount.tilted45,
  });
}

// Compute CPU time for 1 full minute (3,000 samples) of processing
const oneMinTrace = generateTrace("pave_sett_18kmh", MOUNTS[2].gHat, 999);
oneMinTrace.samples = [...oneMinTrace.samples, ...oneMinTrace.samples]; // 60s = 3,000 samples
const benchT0 = performance.now();
for (let k = 0; k < 10; k += 1) analyzeTrace(oneMinTrace);
const msPerMinuteOfAudioRate = (performance.now() - benchT0) / 10;

const cpuDelta = process.cpuUsage(cpu0);
const continuousRegimes = perRegime.filter((r) => ["smooth_asphalt_25kmh", "stiff_suspension_smooth_35kmh", "pave_sett_18kmh", "degraded_asphalt_25kmh"].includes(r.regime));
const roughCorrect = continuousRegimes.filter((r) => (r.flat.inferredRoughness === "rough_continuous") === r.expectedRoughContinuous).length;
const naiveMaterialConfusions = continuousRegimes.filter((r) => r.flat.inferredRoughness === "rough_continuous" && !r.trueMaterialIsSett).length;

const output = {
  generatedAt: new Date().toISOString(),
  samplingHz: FS,
  summary: {
    regimesEvaluated: REGIMES.length,
    mountsEvaluated: MOUNTS.length,
    roughnessSeparationAccuracy: `${roughCorrect}/${continuousRegimes.length}`,
    degradedAsphaltConfusedWithSettIfMappedToMaterial: `${naiveMaterialConfusions}/${continuousRegimes.filter((r) => r.flat.inferredRoughness === "rough_continuous").length} continuous rough traces`,
    maxMountOrientationErrorPercent: Number(maxOrientationErrorPct.toFixed(2)),
    engineIdleFalsePositives: perRegime.find((r) => r.regime === "idle_engine").flat.activeWindows,
    potholeRecall: `${perRegime.find((r) => r.regime === "pothole_event_30kmh").flat.spikesDetected.length}/3`,
    jsProcessingMsPer60sRide: Number(msPerMinuteOfAudioRate.toFixed(2)),
    totalCpuMs: Math.round((cpuDelta.user + cpuDelta.system) / 1000),
    wallClockMs: Math.round(performance.now() - t0),
    rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
  },
  regimes: perRegime,
};

mkdirSync(resolve("outputs/phase444-benchmark"), { recursive: true });
writeFileSync(resolve("outputs/phase444-benchmark/experiment-c-physical-intelligence.json"), JSON.stringify(output, null, 2));
console.log(JSON.stringify(output.summary, null, 2));
