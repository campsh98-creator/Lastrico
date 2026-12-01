/**
 * Turns a built Worker configuration into a new, isolated preview and refuses anything else: only the preview's own
 * RouteEngine Durable Object and static assets; no D1, route, variable or service, never an existing Worker's name that
 * is listed here, and never a build that contains Rome. The allowlist is the one of the Phase 4.37 preview
 * (.github/scripts/preview-437-validate.mjs). It cannot ask Cloudflare: check that the name is unused before deploying.
 *
 *   node scripts/preview-isolated-config.mjs <dist/server/wrangler.json> <lastrico-preview-NNN>           rewrite and check
 *   node scripts/preview-isolated-config.mjs <dist/server/wrangler.json> <lastrico-preview-NNN> --check   check only
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PREVIEW_NAME as REFERENCE_NAME, previewConfigProblems } from "../.github/scripts/preview-437-validate.mjs";
import { findRomeInBuild } from "./milan-release.mjs";

/** Rome is frozen and must never be deployed: build from the release copy (scripts/prepare-milan-release.mjs). */
export function previewBuildProblems(distDirectory) {
  const rome = findRomeInBuild(distDirectory);
  return rome.length ? [`the build contains Rome (${rome.length} items, e.g. ${rome[0]})`] : [];
}

/** Workers that already exist: publishing under one of these names would overwrite it. */
export const RESERVED_WORKER_NAMES = ["lastrico-pilot", "lastrico-preview-437", "lastrico-free-test"];
export const CLI_RESERVED_PREVIEWS = [...RESERVED_WORKER_NAMES, "lastrico-preview-442"];
export const FORBIDDEN_D1_NAMES = ["site-creator-d1", "campsh-submissions", "campsh-validation", "campsh-state"];
export const FORBIDDEN_D1_IDS = [
  "50683df2-b9fe-41f3-b542-638c7392f4f9",
  "00000000-0000-4000-8000-000000000000",
  "f92be06c-21ed-441f-a1b3-55d546d89b1a",
  "1250378a-6815-4025-aa98-a7e18a48ffd6",
  "fa780f13-4689-40cc-9e08-af4add56e472",
];
const PREVIEW_NAME_PATTERN = /^lastrico-preview-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PREVIEW_D1_NAME_PATTERN = /^lastrico-preview-[a-z0-9]+(?:-[a-z0-9]+)*-d1$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertNewPreviewName(name, reserved = RESERVED_WORKER_NAMES) {
  if (!PREVIEW_NAME_PATTERN.test(name) || reserved.includes(name)) {
    throw new Error(`Refusing preview name "${name}": use a new lastrico-preview-<id>`);
  }
}

function assertIsolatedPreviewD1(d1) {
  if (!d1) return;
  if (!PREVIEW_D1_NAME_PATTERN.test(d1.databaseName) || FORBIDDEN_D1_NAMES.includes(d1.databaseName)) {
    throw new Error(`Refusing preview D1 name "${d1.databaseName}": use lastrico-preview-<id>-d1`);
  }
  if (!UUID_PATTERN.test(d1.databaseId) || FORBIDDEN_D1_IDS.includes(d1.databaseId.toLowerCase())) {
    throw new Error(`Refusing preview D1 id "${d1.databaseId}"`);
  }
}

/** The list of reasons this configuration is not the isolated preview `name`; empty when it is. */
export function isolatedPreviewProblems(config, name, d1Options) {
  const problems = [];
  if (config.name !== name || config.topLevelName !== name) problems.push(`name must be ${name}`);
  if (d1Options) {
    try {
      assertIsolatedPreviewD1(d1Options);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
    const expectedD1 = [{ binding: "DB", database_name: d1Options.databaseName, database_id: d1Options.databaseId }];
    if (JSON.stringify(config.d1_databases ?? []) !== JSON.stringify(expectedD1)) {
      problems.push(`d1_databases must be exactly ${JSON.stringify(expectedD1)}`);
    }
  }
  // Everything except the name (and explicitly bound isolated preview D1) is judged by the shared allowlist.
  problems.push(...previewConfigProblems({
    ...config,
    name: REFERENCE_NAME,
    topLevelName: REFERENCE_NAME,
    ...(d1Options ? { d1_databases: [] } : {}),
  }));
  return problems;
}

export function isolatedPreviewConfig(generated, name, d1Options) {
  assertNewPreviewName(name);
  assertIsolatedPreviewD1(d1Options);
  const d1_databases = d1Options
    ? [{ binding: "DB", database_name: d1Options.databaseName, database_id: d1Options.databaseId }]
    : [];
  const config = { ...generated, name, topLevelName: name, d1_databases };
  const problems = isolatedPreviewProblems(config, name, d1Options);
  if (problems.length) throw new Error(`Unsafe preview configuration:\n- ${problems.join("\n- ")}`);
  return config;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const positional = argv.filter((a) => !a.startsWith("--"));
  const [file, name] = positional;
  const checkOnly = argv.includes("--check");
  const d1Name = argv.find((a) => a.startsWith("--d1-name="))?.slice("--d1-name=".length);
  const d1Id = argv.find((a) => a.startsWith("--d1-id="))?.slice("--d1-id=".length);
  if (!file || !name || Boolean(d1Name) !== Boolean(d1Id)) {
    console.error("usage: preview-isolated-config.mjs <dist/server/wrangler.json> <lastrico-preview-NNN> [--check] [--d1-name=<name> --d1-id=<uuid>]");
    process.exit(2);
  }
  const d1Options = d1Name && d1Id ? { databaseName: d1Name, databaseId: d1Id } : undefined;
  assertNewPreviewName(name, CLI_RESERVED_PREVIEWS);
  assertIsolatedPreviewD1(d1Options);
  const buildProblems = previewBuildProblems(resolve(dirname(file), ".."));
  const generated = JSON.parse(await readFile(file, "utf8"));
  const config = checkOnly ? generated : isolatedPreviewConfig(generated, name, d1Options);
  const problems = [...buildProblems, ...isolatedPreviewProblems(config, name, d1Options)];
  if (problems.length) {
    console.error(`Refusing the preview:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  if (!checkOnly) await writeFile(file, JSON.stringify(config));
  console.log(`isolated preview configuration ok: ${config.name}; Durable Object: ROUTE_ENGINE; D1: ${d1Options ? d1Options.databaseName : 0}; routes: none; Rome: none`);
}
