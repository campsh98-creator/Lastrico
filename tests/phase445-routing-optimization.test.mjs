import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { encodePolyline, loadApi } from "./helpers/load-api.mjs";
import { mockRoadWays } from "./helpers/road-fixtures.mjs";

const { GET } = await loadApi("app/api/routes/route.ts");

function valhallaTrip(coords, timeSeconds, distanceKm = 1.2) {
  return {
    status: 0,
    summary: { length: distanceKm, time: timeSeconds },
    legs: [{
      shape: encodePolyline(coords),
      maneuvers: [
        { type: 1, instruction: "Parti", begin_shape_index: 0, length: distanceKm },
        { type: 4, instruction: "Arrivo", begin_shape_index: coords.length - 1, length: 0 },
      ],
    }],
  };
}

function makeWay(id, coords, tags) {
  return {
    id,
    tags: { highway: "residential", name: `Via Phase445 ${id}`, ...tags },
    geometry: coords.map(([lon, lat]) => ({ lon, lat })),
  };
}

test("Phase 4.45 planner pass-1 penalized search sends alternates=2 with maxSlices=4, keeps clean alternates, and discards confirmed-stone regressions", async (t) => {
  // Synthetic corridor in outer Milan where bundled static tiles are sparse, offset cleanly per test.
  // 5 separate paving_stones stretches (~39 m each) separated by ~78 m asphalt gaps (> 2 * 12 m match radius),
  // ensuring extractRoughSlices yields 5 slices and buildLinearCostFactors caps pass-1 at maxSlices = 4.
  const roughBase = [
    [9.2880, 45.540], [9.2885, 45.540], [9.2895, 45.540], [9.2900, 45.540],
    [9.2910, 45.540], [9.2915, 45.540], [9.2925, 45.540], [9.2930, 45.540],
    [9.2940, 45.540], [9.2945, 45.540], [9.2955, 45.540],
  ];
  const badPrimaryPenalized = [[9.2880, 45.540], [9.2880, 45.5425], [9.2955, 45.5425], [9.2955, 45.540]];
  const cleanAlternatePenalized = [[9.2880, 45.540], [9.2880, 45.5375], [9.2955, 45.5375], [9.2955, 45.540]];

  const ways = [
    makeWay(9445001, [[9.2880, 45.540], [9.2885, 45.540]], { surface: "paving_stones" }),
    makeWay(9445002, [[9.2885, 45.540], [9.2895, 45.540]], { surface: "asphalt" }),
    makeWay(9445003, [[9.2895, 45.540], [9.2900, 45.540]], { surface: "paving_stones" }),
    makeWay(9445004, [[9.2900, 45.540], [9.2910, 45.540]], { surface: "asphalt" }),
    makeWay(9445005, [[9.2910, 45.540], [9.2915, 45.540]], { surface: "paving_stones" }),
    makeWay(9445006, [[9.2915, 45.540], [9.2925, 45.540]], { surface: "asphalt" }),
    makeWay(9445007, [[9.2925, 45.540], [9.2930, 45.540]], { surface: "paving_stones" }),
    makeWay(9445008, [[9.2930, 45.540], [9.2940, 45.540]], { surface: "asphalt" }),
    makeWay(9445009, [[9.2940, 45.540], [9.2945, 45.540]], { surface: "paving_stones" }),
    makeWay(9445010, [[9.2945, 45.540], [9.2955, 45.540]], { surface: "asphalt" }),
    makeWay(9445011, badPrimaryPenalized, { surface: "sett" }),
    makeWay(9445012, cleanAlternatePenalized, { surface: "asphalt" }),
  ];
  mockRoadWays(t, ways);

  let fakeNow = Date.now() + 1_000_000;
  t.mock.method(Date, "now", () => fakeNow);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    fakeNow += 50;
    const body = JSON.parse(init.body);
    requests.push(body);
    if (!body.linear_cost_factors) {
      return Response.json({ trip: valhallaTrip(roughBase, 300, 0.6), alternates: [] });
    }
    return Response.json({
      trip: valhallaTrip(badPrimaryPenalized, 310, 1.1),
      alternates: [{ trip: valhallaTrip(cleanAlternatePenalized, 340, 1.1) }],
    });
  });

  const params = new URLSearchParams({
    area: "milan",
    start: "9.2880,45.540",
    end: "9.2955,45.540",
    mode: "car",
    avoid: "strong",
    departure: "2026-11-09T12:00",
  });
  const res = await GET(new NextRequest(`http://localhost/api/routes?${params}`));
  assert.equal(res.status, 200);
  const payload = await res.json();

  const penalizedReqs = requests.filter((r) => Array.isArray(r.linear_cost_factors));
  assert.equal(penalizedReqs.length, 1, "one pass-1 penalized search is sufficient");
  assert.equal(penalizedReqs[0].alternates, 2, "planner pass-1 penalized search requests alternates=2");
  assert.equal(penalizedReqs[0].linear_cost_factors.length, 4, "maxSlices=4 preserved");
  assert.ok(requests.length <= 7, "planner request ceiling respected");

  assert.equal(payload.antiPave.search.discarded, 1, "badPrimaryPenalized adding confirmed sett is discarded");
  assert.equal(payload.hasDistinctAlternative, true);
  assert.equal(payload.safe.paveMeters, 0, "cleanAlternatePenalized from firstBatch alternates is selected");
  assert.equal(payload.fast.confirmedPaveMeters, 0, "fastest card is untouched");
  assert.deepEqual(Object.keys(payload.roadIntelligence.evidenceSeparation).sort(), [
    "aiPredictedMeters",
    "fieldVerifiedMeters",
    "osmClassifiedMeters",
    "unknownMeters",
  ]);
  assert.equal(payload.roadIntelligence.evidenceSeparation.fieldVerifiedMeters, 0);
  assert.equal(payload.roadIntelligence.evidenceSeparation.aiPredictedMeters, 0);
});

test("Phase 4.45 navigation reroutes keep alternates=0 on penalized search and reject illegal ZTL alternates in firstBatch", async (t) => {
  const baseCoords = [[9.288, 45.550], [9.291, 45.550], [9.294, 45.550]];
  const illegalAlt = [[9.288, 45.550], [9.288, 45.552], [9.294, 45.552], [9.294, 45.550]];
  const legalAlt = [[9.288, 45.550], [9.288, 45.548], [9.294, 45.548], [9.294, 45.550]];

  mockRoadWays(t, [
    makeWay(9445101, baseCoords, { surface: "sett" }),
    makeWay(9445102, illegalAlt, { surface: "asphalt", "motor_vehicle:conditional": "no @ (08:00-18:00)" }),
    makeWay(9445103, legalAlt, { surface: "asphalt" }),
  ]);

  let fakeNow = Date.now() + 2_000_000;
  t.mock.method(Date, "now", () => fakeNow);
  const navRequests = [];
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    fakeNow += 50;
    const body = JSON.parse(init.body);
    navRequests.push(body);
    if (!body.linear_cost_factors) {
      return Response.json({ trip: valhallaTrip(baseCoords, 300, 0.5), alternates: [] });
    }
    return Response.json({
      trip: valhallaTrip(illegalAlt, 305, 0.9),
      alternates: [{ trip: valhallaTrip(legalAlt, 330, 0.9) }],
    });
  });

  // 1. Navigation reroute keeps alternates=0 on penalized search
  const navParams = new URLSearchParams({
    area: "milan",
    start: "9.288,45.550",
    end: "9.294,45.550",
    mode: "car",
    avoid: "strong",
    departure: "2026-11-09T12:00",
    navigation: "1",
  });
  const navRes = await GET(new NextRequest(`http://localhost/api/routes?${navParams}`));
  assert.equal(navRes.status, 200);
  const navPenalized = navRequests.filter((r) => Array.isArray(r.linear_cost_factors));
  assert.equal(navPenalized.length, 1);
  assert.equal(navPenalized[0].alternates, 0, "navigation reroutes keep alternates=0");
  assert.ok(navRequests.length <= 4, "navigation request cap respected");

  // 2. Planner request with illegal timed-closure trip in firstBatch rejects illegalAlt and selects legalAlt
  fakeNow += 500_000;
  const planParams = new URLSearchParams({
    area: "milan",
    start: "9.288,45.550",
    end: "9.294,45.550",
    mode: "car",
    avoid: "strong",
    departure: "2026-11-09T12:00",
  });
  const planRes = await GET(new NextRequest(`http://localhost/api/routes?${planParams}`));
  assert.equal(planRes.status, 200);
  const planPayload = await planRes.json();
  assert.equal(planPayload.safe.paveMeters, 0);
  assert.equal(planPayload.safe.access?.timedClosureMeters ?? 0, 0, "illegal timed-closure candidate is rejected");
  assert.ok(planPayload.candidateDiagnostics.every((d) => d.eligibleModeAndAccess === true));
});
