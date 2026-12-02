/**
 * Supervised local GraphHopper 11.1 benchmark runner (Phase 4.44 Experiment B).
 * Launches GraphHopper on 127.0.0.1:8989, measures import time, disk cache, RAM, CPU,
 * executes GH-Base / GH-AntiPave / GH-AntiPave-ConservativeUnk via phase444-routing-benchmark.mjs,
 * compares against Valhalla A0 & A2, and ALWAYS kills ONLY its own Java child PID.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const cacheDir = join(process.env.LOCALAPPDATA || ".", "lastrico-cache", "phase444");
const javaExe = join(cacheDir, "jre21", "bin", "java.exe");
const ghJar = join(cacheDir, "graphhopper-web-11.1.jar");
const ghCfg = join(cacheDir, "gh-config.yml");
const ghCache = join(cacheDir, "gh-graph-cache");
const pbfPath = join(cacheDir, "milan-metro.osm.pbf");
const outDir = resolve("outputs/phase444-benchmark");
mkdirSync(outDir, { recursive: true });

if (!existsSync(pbfPath) || statSync(pbfPath).size < 1_000_000) {
  throw new Error(`Missing or invalid clipped PBF: ${pbfPath}`);
}

// Clean previous graph-cache so import time & RAM are measured cleanly
if (existsSync(ghCache)) {
  rmSync(ghCache, { recursive: true, force: true });
}

function dirBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? dirBytes(full) : statSync(full).size;
  }
  return total;
}

function sampleProc(pid) {
  const res = spawnSync("powershell.exe", [
    "-NoProfile", "-Command",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.WorkingSet64),$($p.PeakWorkingSet64),$($p.CPU)" }`,
  ], { encoding: "utf8", timeout: 5000 });
  const line = (res.stdout || "").trim();
  if (!line) return null;
  const [ws, peakWs, cpu] = line.split(",").map(Number);
  return {
    rssMb: Number((ws / (1024 * 1024)).toFixed(1)),
    peakRssMb: Number((peakWs / (1024 * 1024)).toFixed(1)),
    cpuSec: Number((cpu || 0).toFixed(2)),
  };
}

function killProcessTree(proc) {
  if (proc && proc.pid && proc.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  }
}

function runBenchVariant(variant, timeoutMs, setActiveBench) {
  return new Promise((resolvePromise, rejectPromise) => {
    const bench = spawn(process.execPath, [
      "scripts/phase444-routing-benchmark.mjs",
      "--engine=graphhopper",
      `--variant=${variant}`,
      "--gh-url=http://127.0.0.1:8989",
    ], { stdio: "inherit" });
    setActiveBench(bench);
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setActiveBench(null);
      if (err) rejectPromise(err);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      killProcessTree(bench);
      finish(new Error(`Benchmark ${variant} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    bench.on("exit", (code) => {
      if (code === 0) finish();
      else finish(new Error(`Benchmark ${variant} exited with code ${code}`));
    });
    bench.on("error", finish);
  });
}

const DEADLINE_MS = 220_000;
const startedAt = performance.now();
const deadlineAt = Date.now() + DEADLINE_MS;
let ghLog = "";
let child = null;
let activeBenchChild = null;
let cleanedUp = false;

const cleanup = () => {
  if (cleanedUp) return;
  cleanedUp = true;
  killProcessTree(activeBenchChild);
  killProcessTree(child);
};
const onSignal = (signal) => {
  cleanup();
  process.exitCode = signal === "SIGINT" ? 130 : 143;
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

try {
  child = spawn(javaExe, ["-Xmx1536m", "-jar", ghJar, "server", ghCfg], {
    cwd: cacheDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { ghLog += d.toString(); });
  child.stderr.on("data", (d) => { ghLog += d.toString(); });

  // Wait for /health
  let ready = false;
  while (Date.now() < deadlineAt) {
    if (child.exitCode !== null) {
      throw new Error(`GraphHopper exited early (${child.exitCode}):\n${ghLog.slice(-2000)}`);
    }
    try {
      const r = await fetch("http://127.0.0.1:8989/health", { signal: AbortSignal.timeout(1500) });
      if (r.ok) { ready = true; break; }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!ready) throw new Error(`GraphHopper failed to become healthy within deadline.\n${ghLog.slice(-2000)}`);

  const importMs = Math.round(performance.now() - startedAt);
  const graphCacheMb = Number((dirBytes(ghCache) / (1024 * 1024)).toFixed(2));
  const afterImportProc = sampleProc(child.pid);
  console.log(`GraphHopper ready in ${importMs} ms | cache=${graphCacheMb} MB | RSS=${afterImportProc?.rssMb} MB`);

  for (const variant of ["GH-Base", "GH-AntiPave", "GH-AntiPave-ConservativeUnk"]) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 1000) throw new Error("Deadline exceeded before completing variants");
    await runBenchVariant(variant, remainingMs, (proc) => { activeBenchChild = proc; });
  }
  const afterBenchProc = sampleProc(child.pid);

  const ghBase = JSON.parse(readFileSync(join(outDir, "graphhopper-GH-Base.json"), "utf8"));
  const ghAnti = JSON.parse(readFileSync(join(outDir, "graphhopper-GH-AntiPave.json"), "utf8"));
  const ghAntiUnk = JSON.parse(readFileSync(join(outDir, "graphhopper-GH-AntiPave-ConservativeUnk.json"), "utf8"));
  const valA0 = JSON.parse(readFileSync(join(outDir, "valhalla-A0.json"), "utf8"));
  const valA2 = JSON.parse(readFileSync(join(outDir, "valhalla-A2.json"), "utf8"));

  const summary = {
    generatedAt: new Date().toISOString(),
    graphHopperVersion: "11.1",
    license: "Apache-2.0",
    pbfSizeMb: Number((statSync(pbfPath).size / (1024 * 1024)).toFixed(2)),
    importTimeMs: importMs,
    graphCacheMb,
    jvmResources: { afterImport: afterImportProc, afterBench: afterBenchProc },
    comparison: {
      "Valhalla-A0": { overall: valA0.overall, byMode: valA0.byMode, stability: { corridorStabilityPercent: valA0.stability.corridorStabilityPercent, maxAbsPaveDeltaMeters: valA0.stability.maxAbsPaveDeltaMeters } },
      "Valhalla-A2": { overall: valA2.overall, byMode: valA2.byMode, stability: { corridorStabilityPercent: valA2.stability.corridorStabilityPercent, maxAbsPaveDeltaMeters: valA2.stability.maxAbsPaveDeltaMeters } },
      "GH-Base": { overall: ghBase.overall, byMode: ghBase.byMode, stability: { corridorStabilityPercent: ghBase.stability.corridorStabilityPercent, maxAbsPaveDeltaMeters: ghBase.stability.maxAbsPaveDeltaMeters } },
      "GH-AntiPave": { overall: ghAnti.overall, byMode: ghAnti.byMode, stability: { corridorStabilityPercent: ghAnti.stability.corridorStabilityPercent, maxAbsPaveDeltaMeters: ghAnti.stability.maxAbsPaveDeltaMeters } },
      "GH-AntiPave-ConservativeUnk": { overall: ghAntiUnk.overall, byMode: ghAntiUnk.byMode, stability: { corridorStabilityPercent: ghAntiUnk.stability.corridorStabilityPercent, maxAbsPaveDeltaMeters: ghAntiUnk.stability.maxAbsPaveDeltaMeters } },
    },
  };
  writeFileSync(join(outDir, "experiment-b-graphhopper.json"), JSON.stringify(summary, null, 2));
  console.log("Saved outputs/phase444-benchmark/experiment-b-graphhopper.json");
} finally {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  cleanup();
}
