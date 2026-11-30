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
const PREVIEW_NAME_PATTERN = /^lastrico-preview-[a-z0-9]+(?:-[a-z0-9]+)*$/;

function assertNewPreviewName(name) {
  if (!PREVIEW_NAME_PATTERN.test(name) || RESERVED_WORKER_NAMES.includes(name)) {
    throw new Error(`Refusing preview name "${name}": use a new lastrico-preview-<id>`);
  }
}

/** The list of reasons this configuration is not the isolated preview `name`; empty when it is. */
export function isolatedPreviewProblems(config, name) {
  const problems = [];
  if (config.name !== name || config.topLevelName !== name) problems.push(`name must be ${name}`);
  // Everything except the name is judged by the shared allowlist.
  problems.push(...previewConfigProblems({ ...config, name: REFERENCE_NAME, topLevelName: REFERENCE_NAME }));
  return problems;
}

export function isolatedPreviewConfig(generated, name) {
  assertNewPreviewName(name);
  const config = { ...generated, name, topLevelName: name, d1_databases: [] };
  const problems = isolatedPreviewProblems(config, name);
  if (problems.length) throw new Error(`Unsafe preview configuration:\n- ${problems.join("\n- ")}`);
  return config;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [file, name, mode] = process.argv.slice(2);
  if (!file || !name || (mode !== undefined && mode !== "--check")) {
    console.error("usage: preview-isolated-config.mjs <dist/server/wrangler.json> <lastrico-preview-NNN> [--check]");
    process.exit(2);
  }
  assertNewPreviewName(name);
  const buildProblems = previewBuildProblems(resolve(dirname(file), ".."));
  const generated = JSON.parse(await readFile(file, "utf8"));
  const config = mode === "--check" ? generated : isolatedPreviewConfig(generated, name);
  const problems = [...buildProblems, ...isolatedPreviewProblems(config, name)];
  if (problems.length) {
    console.error(`Refusing the preview:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  if (mode !== "--check") await writeFile(file, JSON.stringify(config));
  console.log(`isolated preview configuration ok: ${config.name}; Durable Object: ROUTE_ENGINE; D1: 0; routes: none; Rome: none`);
}
