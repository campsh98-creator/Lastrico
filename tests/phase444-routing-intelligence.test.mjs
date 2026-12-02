import assert from "node:assert/strict";
import test from "node:test";
import { validateObservation } from "../lib/road-observations.ts";
import { fetchValhallaCustomizedRoutes } from "../lib/routing-providers.ts";
import { buildLinearCostFactors } from "../lib/surface-aware-routing.ts";
import { encodePolyline } from "./helpers/load-api.mjs";

const NOW = Date.parse("2026-12-02T12:00:00Z");

test("road-observations enforces provenance, license, non-self-verification, and roughness-vs-material separation", () => {
  const validSensorObs = {
    id: "obs-sensor-1",
    kind: "rough_ride",
    start: [9.1886, 45.4721],
    observedAt: "2026-12-02T11:50:00Z",
    license: "user-contributed",
    verificationStatus: "probable",
    physicalSignal: {
      measuredVibrationWkRms: 1.29,
      inferredRoughness: "rough_continuous",
      material: null,
    },
    provenance: {
      channel: "gps-roughness",
      reporter: "salted-hash-01",
      accuracyMeters: 8,
    },
  };
  assert.equal(validateObservation(validSensorObs, NOW).ok, true);

  const selfVerified = { ...validSensorObs, verificationStatus: "verified" };
  assert.deepEqual(validateObservation(selfVerified, NOW), { ok: false, reason: "cannot-self-verify" });
  assert.deepEqual(validateObservation({ ...validSensorObs, verificationStatus: "Verified" }, NOW), { ok: false, reason: "cannot-self-verify" });
  assert.deepEqual(validateObservation({ ...validSensorObs, verificationStatus: "confirmed" }, NOW), { ok: false, reason: "unknown-verification-status" });

  const claimsMaterial = {
    ...validSensorObs,
    physicalSignal: { measuredVibrationWkRms: 1.29, inferredRoughness: "rough_continuous", material: "sett" },
  };
  assert.deepEqual(validateObservation(claimsMaterial, NOW), { ok: false, reason: "sensor-cannot-claim-material" });
  const omittedMaterial = {
    ...validSensorObs,
    physicalSignal: { measuredVibrationWkRms: 1.29, inferredRoughness: "rough_continuous" },
  };
  assert.deepEqual(validateObservation(omittedMaterial, NOW), { ok: false, reason: "sensor-cannot-claim-material" });

  for (const kind of ["pave", "rough_cobblestone", "recently_asphalted"]) {
    assert.deepEqual(validateObservation({ ...validSensorObs, kind }, NOW), { ok: false, reason: "sensor-cannot-claim-material" });
  }

  const badLicense = { ...validSensorObs, license: "proprietary" };
  assert.deepEqual(validateObservation(badLicense, NOW), { ok: false, reason: "unknown-license" });

  const negativeRms = {
    ...validSensorObs,
    physicalSignal: { measuredVibrationWkRms: -0.5, inferredRoughness: "rough_continuous", material: null },
  };
  assert.deepEqual(validateObservation(negativeRms, NOW), { ok: false, reason: "invalid-physical-signal" });
});

test("Valhalla penalized search contract supports alternates=2 and up to 8 linear_cost_factors slices in one request", async (t) => {
  const slices = Array.from({ length: 10 }, (_, idx) => [
    [9.18 + idx * 0.001, 45.46],
    [9.18 + idx * 0.001, 45.461],
  ]);
  const { factors } = buildLinearCostFactors(slices, 15.0, 8);
  assert.equal(factors.length, 8);
  assert.ok(factors.every((f) => f.factor === 15));

  const trip = (coords, time) => ({
    status: 0,
    summary: { length: 1.2, time },
    legs: [{
      shape: encodePolyline(coords),
      maneuvers: [
        { type: 1, instruction: "Parti", begin_shape_index: 0, length: 1.2 },
        { type: 4, instruction: "Arrivo", begin_shape_index: coords.length - 1, length: 0 },
      ],
    }],
  });

  const sentBodies = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    return Response.json({
      trip: trip([[9.18, 45.46], [9.19, 45.46]], 300),
      alternates: [
        { trip: trip([[9.18, 45.46], [9.185, 45.462], [9.19, 45.46]], 330) },
        { trip: trip([[9.18, 45.46], [9.185, 45.458], [9.19, 45.46]], 360) },
      ],
    });
  });

  const routes = await fetchValhallaCustomizedRoutes(
    [[9.18, 45.46], [9.19, 45.46]],
    "car",
    factors,
    true,
  );
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].alternates, 2);
  assert.equal(sentBodies[0].linear_cost_factors.length, 8);
  assert.equal(routes.length, 3);
});
