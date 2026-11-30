/**
 * Phase 4.42: on 29 November 98% of the "unknown" metres lay outside the area Lastrico holds surface data for, while
 * the app blamed missing OpenStreetMap tags. Those metres stay unverified, and are now named for what they are.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { NextRequest } from "next/server.js";

import { rerouteOutcomeNotice } from "../lib/reroute-objective.ts";
import { metersOutsideSurfaceData, SURFACE_DATA_BOUNDS } from "../lib/surface-coverage.ts";
import { encodePolyline, loadApi } from "./helpers/load-api.mjs";

const json = async (path) => JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));

test("the Milan data box is the one of the compiled road tiles", async () => {
  assert.deepEqual(SURFACE_DATA_BOUNDS.milan, (await json("data/surfaces/milan-compact-tiles.manifest.json")).area.bounds);
});

test("measures only the metres outside the data box", () => {
  // 0.01 degrees of longitude at 45.45 N is about 781 m; the box ends at 9.2553 E.
  assert.equal(metersOutsideSurfaceData([[9.18, 45.45], [9.19, 45.45]], "milan"), 0);
  const crossing = metersOutsideSurfaceData([[9.245, 45.45], [9.275, 45.45]], "milan");
  assert.ok(Math.abs(crossing - 1_538) < 60, `the part east of the box, got ${crossing}`);
  assert.equal(metersOutsideSurfaceData([[9.30, 45.45], [9.31, 45.45]], "unlisted-area"), 0, "no box, no claim");
});

test("the notice and the API say how much of the unverified surface is outside the data area", async (t) => {
  assert.match(
    rerouteOutcomeNotice("safe", false, "no-pave", { paveMeters: 0, unknownSurfaceMeters: 900, outsideSurfaceDataMeters: 700 }),
    /900 m di fondo non verificato \(700 m fuori dalla zona con dati sul fondo\)/,
  );

  const { GET } = await loadApi("app/api/routes/route.ts");
  let now = Date.now() + 600_000;
  t.mock.method(Date, "now", () => now);
  const points = [[9.245, 45.449], [9.275, 45.449]];
  t.mock.method(globalThis, "fetch", async () => {
    now += 2_000;
    return Response.json({ trip: { status: 0, summary: { length: 2.3, time: 300 }, legs: [{ shape: encodePolyline(points), maneuvers: [] }] } });
  });
  const data = await (await GET(new NextRequest(`http://localhost/api/routes?start=${points[0]}&end=${points[1]}&mode=car`))).json();

  assert.ok(data.fast.outsideSurfaceDataMeters > 1_400, JSON.stringify(data.fast.outsideSurfaceDataMeters));
  assert.ok(data.fast.outsideSurfaceDataMeters <= data.fast.unknownSurfaceMeters, "a subset of unknown, never of smooth");
});
