/**
 * Phase 4.42: after a missed motorway exit (field trace of 29 November) the reroute chose a 21 km / 885 s loop although a
 * 10.3 km route with the same surface took 1093 s. Reroutes now prefer the much shorter route, within strict guards.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server.js";

import { rerouteOutcomeNotice } from "../lib/reroute-objective.ts";
import { shorterRouteInstead } from "../lib/route-optimization.ts";
import { encodePolyline, loadApi } from "./helpers/load-api.mjs";
import { mockRoadWays } from "./helpers/road-fixtures.mjs";

const policy = {
  minimumPaveReduction: 20,
  balancedPaveDivisor: 500,
  limits: {
    balanced: { factor: 1.22, seconds: 180 },
    strong: { factor: 1.42, seconds: 420 },
    maximum: { factor: 1.7, seconds: 720 },
  },
};

function candidate(id, meters, seconds, surface = {}, extra = {}) {
  const { pave = 0, confirmed = 0, unknown = 0, risk = 0, uTurns = 0, profile = "auto", blocked = 0 } = surface;
  return {
    id,
    route: {
      distance: meters, duration: seconds, provider: "valhalla-fossgis", profile,
      coordinates: [[9.2, 45.45], [9.2 + meters / 1e7, 45.45 + seconds / 1e7]],
      instructions: Array.from({ length: uTurns }, () => ({ direction: "uturn" })),
    },
    paveMeters: pave,
    riskMeters: risk,
    surfaceScore: { paveMeters: pave, confirmedMeters: confirmed, unknownMeters: unknown, totalMeters: meters, blockingRestrictionMeters: blocked },
    ...extra,
  };
}

const long = candidate("long", 21_016, 885, { unknown: 19_183 });
const short = candidate("short", 10_324, 1_093, { unknown: 4_151 });
const choose = (candidates, maximumExtraMinutes = null, avoidance = "balanced") =>
  shorterRouteInstead(candidates, candidates[0], "car", avoidance, maximumExtraMinutes, policy, (a, b) => a === b);

test("prefers the much shorter route recorded in the field case", () => {
  assert.equal(choose([long, short])?.id, "short");
});

test("never trades surface, access or U-turns for distance", () => {
  const worse = [
    { pave: 40, confirmed: 0 }, { confirmed: 40 }, { unknown: 19_200 }, { risk: 30 }, { uTurns: 1 }, { blocked: 20 }, { profile: "bicycle" },
  ];
  for (const change of worse) {
    const other = candidate("worse", 10_324, 1_093, { unknown: 4_151, ...change });
    assert.equal(choose([long, other]), undefined, JSON.stringify(change));
  }
});

test("respects the person's extra-time limit", () => {
  assert.equal(choose([long, short], 0), undefined);
  assert.equal(choose([long, short], 3), undefined, "208 s is more than 3 minutes");
  assert.equal(choose([long, short], 4)?.id, "short");
});

test("keeps the fastest route unless the saving is large and cheap", () => {
  // Saves under 3 km.
  assert.equal(choose([candidate("a", 8_000, 900), candidate("b", 5_100, 930)]), undefined);
  // Saves 3 km but under 35% of the shown route.
  assert.equal(choose([candidate("a", 12_000, 900), candidate("b", 8_000, 930)]), undefined);
  // Over 240 s more.
  assert.equal(choose([candidate("a", 30_000, 1_200), candidate("b", 10_000, 1_441)], null, "maximum"), undefined);
  // Over 30% more time.
  assert.equal(choose([candidate("a", 12_000, 600), candidate("b", 5_000, 781)], null, "maximum"), undefined);
  // Under 2 km saved for each extra minute.
  assert.equal(choose([candidate("a", 10_000, 900), candidate("b", 6_000, 1_030)], null, "maximum"), undefined);
});

test("among qualifying routes takes the fastest", () => {
  const quicker = candidate("quicker", 11_000, 1_050, { unknown: 4_000 });
  assert.equal(choose([long, short, quicker])?.id, "quicker");
});

test("the reroute notice says the route is shorter and what it costs", () => {
  const notice = rerouteOutcomeNotice("safe", false, "no-pave", { paveMeters: 0, unknownSurfaceMeters: 4_151 }, { savedMeters: 10_692, extraSeconds: 208 });

  assert.match(notice, /percorso più corto di 10,7 km rispetto al più rapido, circa 3 min in più/);
  assert.match(notice, /4151 m di fondo non verificato/);
  assert.doesNotMatch(notice, /nessuna alternativa/);
  assert.equal(rerouteOutcomeNotice("fast", false, "no-pave", undefined, { savedMeters: 10_692, extraSeconds: 208 }), "Nuovo percorso più rapido");
});

const { GET } = await loadApi("app/api/routes/route.ts");

/** A loop of 21 km and a direct route of 10.3 km between the same two points, both asphalt. */
function stubProviderLoop(t, offset) {
  let now = Date.now() + offset;
  t.mock.method(Date, "now", () => now);
  const lat = 45.52 + offset / 1e9;
  const direct = [[9.20, lat], [9.24, lat]];
  const loop = [[9.20, lat], [9.20, lat - 0.03], [9.24, lat - 0.03], [9.24, lat]];
  mockRoadWays(t, [direct, loop].map((points, index) => ({
    id: 9_100_000 + offset + index, tags: { highway: "primary", surface: "asphalt" }, geometry: points.map(([lon, la]) => ({ lon, lat: la })),
  })));
  const trip = (points, length, time) => ({ status: 0, summary: { length, time }, legs: [{ shape: encodePolyline(points), maneuvers: [] }] });
  t.mock.method(globalThis, "fetch", async () => {
    now += 2_000;
    return Response.json({ trip: trip(loop, 21, 885), alternates: [{ trip: trip(direct, 10.3, 1_093) }] });
  });
  return (query = "") => GET(new NextRequest(`http://localhost/api/routes?start=${direct[0]}&end=${direct[1]}&mode=car${query}`));
}

test("a reroute returns the shorter route as the anti-pavé card and keeps the fastest one honest", async (t) => {
  const request = stubProviderLoop(t, 200_000);

  const data = await (await request("&navigation=1")).json();

  assert.equal(data.fast.distance, 21);
  assert.equal(data.safe.distance, 10.3);
  assert.equal(data.hasDistinctAlternative, false, "it avoids no pavé, so it is not announced as an anti-pavé alternative");
  assert.deepEqual(data.shorterRoute, { savedMeters: 10_700, extraSeconds: 208 });
  assert.ok(data.candidateDiagnostics.some((item) => item.selectionVerdict === "shorter-than-fastest"));
});

test("the planner is unchanged and so is a reroute within a zero extra-time limit", async (t) => {
  const request = stubProviderLoop(t, 400_000);

  for (const query of ["", "&navigation=1&maxExtraMinutes=0"]) {
    const data = await (await request(query)).json();
    assert.equal(data.safe.distance, data.fast.distance, query);
    assert.equal(data.shorterRoute, undefined, query);
  }
});
