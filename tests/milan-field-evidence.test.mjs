import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { compareRecordedCandidates } from "../scripts/audit-milan-field-evidence.mjs";
import { geographicDistance } from "../lib/road-intelligence-scoring.ts";

const metrics = JSON.parse(await readFile(new URL("./fixtures/milan-field-candidate-metrics.json", import.meta.url), "utf8"));
const pending = JSON.parse(await readFile(new URL("../data/evidence/milan-ripamonti-pending.json", import.meta.url), "utf8"));

test("field reroute evidence distinguishes retained intent from the displayed fallback", () => {
  assert.equal(metrics.journeyObjective, "safe");
  assert.equal(metrics.displayedKind, "fast");
  const picks = compareRecordedCandidates(metrics.candidates);
  for (const pick of Object.values(picks)) {
    assert.ok(pick.knownPaveMeters <= 128, "no pretend stone reduction by taking a route with more known stone");
    assert.equal(pick.source, "base-1", "recorded pool contains no lower-stone route: do not claim routing improved");
  }
  assert.equal(metrics.candidates.find((c) => c.source === "base-3").unknown, 64);
});

test("Ripamonti report stays tentative and covers individual corridor edges, never a whole street", () => {
  assert.equal(pending.length, 6);
  assert.equal(new Set(pending.map((r) => r.id)).size, pending.length);
  let length = 0;
  for (const row of pending) {
    assert.equal(row.status, "pending");
    assert.equal(row.material, "cobblestone");
    assert.equal(row.observedAt, null, "a trace timestamp is not a verified surface survey date");
    assert.ok(row.confidence > 0 && row.confidence < 0.5);
    assert.match(row.source, /location unverified/);
    assert.equal(row.gpsEvidence.surfaceVerified, false);
    assert.equal(row.gpsEvidence.osmSurface, "asphalt", "preserve source disagreement for review");
    assert.equal(row.coordinates.length, 2);
    length += geographicDistance(...row.coordinates);
  }
  assert.ok(length > 140 && length < 170, `tentative corridor ${length}m`);
});
