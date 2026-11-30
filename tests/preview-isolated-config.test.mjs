/** A new preview may only ever be a new Worker: no database, no route, no variable, no existing name. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { RESERVED_WORKER_NAMES, isolatedPreviewConfig, isolatedPreviewProblems, previewBuildProblems } from "../scripts/preview-isolated-config.mjs";

const built = () => ({
  name: "lastrico", topLevelName: "lastrico", main: "index.js", no_bundle: true,
  compatibility_flags: ["nodejs_compat"],
  durable_objects: { bindings: [{ name: "ROUTE_ENGINE", class_name: "RouteEngine" }] },
  migrations: [{ tag: "v1-route-engine", new_sqlite_classes: ["RouteEngine"] }],
  assets: { directory: "../client" },
  d1_databases: [{ binding: "DB", database_name: "site-creator-d1", database_id: "00000000-0000-4000-8000-000000000000" }],
});

test("renames the build to the new preview and removes the database, leaving the input unchanged", () => {
  const input = built();
  const config = isolatedPreviewConfig(input, "lastrico-preview-442");

  assert.equal(config.name, "lastrico-preview-442");
  assert.equal(config.topLevelName, "lastrico-preview-442");
  assert.deepEqual(config.d1_databases, []);
  assert.deepEqual(isolatedPreviewProblems(config, "lastrico-preview-442"), []);
  assert.deepEqual(input, built());
});

test("refuses the pilot, the existing previews and names outside the preview prefix", () => {
  assert.ok(RESERVED_WORKER_NAMES.includes("lastrico-pilot"));
  for (const name of [...RESERVED_WORKER_NAMES, "lastrico", "other-worker", "lastrico-preview-", "lastrico-preview-442/x"]) {
    assert.throws(() => isolatedPreviewConfig(built(), name), /preview name/i, name);
  }
});

test("refuses a build that contains Rome, which must never be published", async () => {
  const dist = await mkdtemp(join(tmpdir(), "preview-guard-"));
  try {
    await mkdir(join(dist, "server"), { recursive: true });
    await writeFile(join(dist, "server", "index.js"), "export const area = \"milan\";\n");
    assert.deepEqual(previewBuildProblems(dist), []);
    await writeFile(join(dist, "server", "index.js"), "export const area = \"rome\";\n");
    assert.match(previewBuildProblems(dist).join(";"), /Rome/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test("reports any extra binding, route, variable or mismatching name", () => {
  const config = isolatedPreviewConfig(built(), "lastrico-preview-442");
  for (const extra of [
    { routes: ["example.com/*"] },
    { vars: { KEY: "value" } },
    { kv_namespaces: [{ binding: "KV", id: "x" }] },
    { services: [{ binding: "S", service: "lastrico-pilot" }] },
    { d1_databases: [{ binding: "DB", database_id: "50683df2-b9fe-41f3-b542-638c7392f4f9" }] },
    { name: "lastrico-pilot" },
  ]) {
    assert.notDeepEqual(isolatedPreviewProblems({ ...config, ...extra }, "lastrico-preview-442"), [], JSON.stringify(extra));
  }
});
