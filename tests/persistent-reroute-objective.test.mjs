import assert from "node:assert/strict";
import test from "node:test";
import { journeyObjective, rerouteDisplayKind, rerouteOutcomeNotice } from "../lib/reroute-objective.ts";

test("anti-pave mode survives repeated missing alternatives and incomplete searches", () => {
  let selected = journeyObjective("safe", true);
  for (const [alternative, status] of [[false, "no-better-route"], [false, "generation-failed"], [false, "generation-skipped"], [true, "alternative"], [false, "over-extra-time"]]) {
    selected = rerouteDisplayKind(selected, alternative);
    assert.equal(selected, "safe");
    assert.match(rerouteOutcomeNotice(selected, alternative, status), /Anti-pavé mantenuto/);
  }
});

test("an explicit fastest selection remains fastest even with shared geometry", () => {
  assert.equal(journeyObjective("fast", false), "fast");
  assert.equal(rerouteDisplayKind("fast", false), "fast");
  assert.equal(rerouteDisplayKind("fast", true), "fast");
});

test("incomplete search and remaining surface limitations are explained", () => {
  const text = rerouteOutcomeNotice("safe", false, "generation-failed", { paveMeters: 128.2, unknownSurfaceMeters: 365.1 });
  assert.match(text, /ricerca incompleta/);
  assert.match(text, /restano 128 m di pavé noto/);
  assert.match(text, /365 m di fondo non verificato/);
  assert.doesNotMatch(text, /nessuna alternativa migliore/);
});

test("no alternative means none found within constraints, never proof none exists", () => {
  assert.match(rerouteOutcomeNotice("safe", false, "no-better-route"), /trovata nei limiti scelti/);
  assert.match(rerouteOutcomeNotice("safe", false, "over-extra-time"), /tempo extra scelto/);
  assert.match(rerouteOutcomeNotice("safe", false, "access-restricted"), /restrizioni di accesso/);
  assert.match(rerouteOutcomeNotice("safe", false, "no-pave", { paveMeters: 0, unknownSurfaceMeters: 250 }), /250 m di fondo non verificato/);
});
