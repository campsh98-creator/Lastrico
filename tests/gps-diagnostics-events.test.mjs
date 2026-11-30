/**
 * GPS diagnostics events: one entry per occurrence. Field traces of 27-29 November held every reroute twice (once without a
 * detail) and a second "off-route" while the answer was pending, so reports counted two reroutes where there was one.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { distinctTraceEvents } from "../lib/gps-trace.ts";

const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");

/** The exact event pattern of the recorded traces: detail-less copy before a start, after a success. */
const recordedBefore = [
  { atFix: 0, type: "wake-lock", detail: "true" },
  { atFix: 424, type: "off-route" },
  { atFix: 424, type: "reroute-start" },
  { atFix: 424, type: "reroute-start", detail: "wrong-turn" },
  { atFix: 425, type: "off-route" },
  { atFix: 427, type: "reroute-success", detail: "safe:alternative" },
  { atFix: 427, type: "reroute-success" },
  { atFix: 442, type: "off-route" },
  { atFix: 442, type: "reroute-start" },
  { atFix: 442, type: "reroute-start", detail: "distance" },
  { atFix: 445, type: "reroute-failure", detail: "timeout" },
  { atFix: 445, type: "reroute-failure" },
  { atFix: 470, type: "off-route" },
];

test("counts one event per reroute and per off-route episode in traces recorded before the fix", () => {
  const distinct = distinctTraceEvents(recordedBefore);
  const count = (type) => distinct.filter((event) => event.type === type).length;

  assert.equal(count("reroute-start"), 2);
  assert.equal(count("reroute-success"), 1);
  assert.equal(count("reroute-failure"), 1);
  assert.equal(count("off-route"), 3, "the repeat while the answer was pending is not a new episode");
  assert.deepEqual(distinct.filter((event) => event.type === "reroute-start").map((event) => event.detail), ["wrong-turn", "distance"]);
});

test("keeps events that were recorded once, with or without a detail, and does not change the input", () => {
  const events = [
    { atFix: 3, type: "page-hidden" },
    { atFix: 3, type: "reroute-failure" },
    { atFix: 9, type: "off-route" },
  ];
  const copy = structuredClone(events);

  assert.deepEqual(distinctTraceEvents(events), events);
  assert.deepEqual(events, copy);
});

test("an unanswered reroute does not hide later off-route episodes", () => {
  const events = [
    { atFix: 10, type: "reroute-start", detail: "distance" },
    { atFix: 500, type: "off-route" },
  ];

  assert.equal(distinctTraceEvents(events).filter((event) => event.type === "off-route").length, 1);
});

test("the app records each reroute event through one path only", () => {
  for (const type of ["reroute-start", "reroute-success", "reroute-failure"]) {
    assert.doesNotMatch(page, new RegExp(`recordEvent\\("${type}"`), `${type} must reach the trace through recordDiagnostic only`);
  }
  assert.match(page, /recordDiagnostic\(\{ type: "reroute-start" \}, decision\.deviationReason\)/);
});

test("the app does not count a new off-route episode while a reroute is being calculated", () => {
  assert.match(page, /decision\.offRouteStarted && !recalculatingRef\.current\) recordDiagnostic\(\{ type: "off-route" \}\)/);
});
