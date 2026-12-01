/**
 * Initializes the local Wrangler D1 SQLite database idempotently under `.wrangler/state`
 * with both `road_reports` and `road_evidence` schemas and seeds tentative Ripamonti
 * pending observations (never verified automatically).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const wranglerConfig = resolve(root, "dist", "server", "wrangler.json");
const persistDir = resolve(root, ".wrangler", "state");

if (!existsSync(wranglerConfig)) {
  throw new Error("dist/server/wrangler.json missing; run `npm run build` first.");
}

mkdirSync(persistDir, { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), "lastrico-d1-init-"));
try {
  const schemaSql = join(workDir, "00-schema.sql");
  const seedSql = join(workDir, "01-ripamonti-pending.sql");

  const ddl = [
    "CREATE TABLE IF NOT EXISTS `road_reports` (",
    "  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,",
    "  `start_lng` real NOT NULL,",
    "  `start_lat` real NOT NULL,",
    "  `end_lng` real NOT NULL,",
    "  `end_lat` real NOT NULL,",
    "  `kind` text NOT NULL,",
    "  `severity` integer DEFAULT 2 NOT NULL,",
    "  `note` text DEFAULT '' NOT NULL,",
    "  `nickname` text DEFAULT '' NOT NULL,",
    "  `status` text DEFAULT 'pending' NOT NULL,",
    "  `created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL",
    ");",
    "CREATE INDEX IF NOT EXISTS `road_reports_status_idx` ON `road_reports` (`status`);",
    "CREATE INDEX IF NOT EXISTS `road_reports_created_at_idx` ON `road_reports` (`created_at`);",
    "CREATE TABLE IF NOT EXISTS `road_evidence` (",
    "  `id` text PRIMARY KEY NOT NULL,",
    "  `segment_hash` text,",
    "  `start_lng` real NOT NULL,",
    "  `start_lat` real NOT NULL,",
    "  `end_lng` real NOT NULL,",
    "  `end_lat` real NOT NULL,",
    "  `material` text,",
    "  `status` text NOT NULL CHECK (`status` IN ('pending', 'verified', 'rejected')),",
    "  `source` text NOT NULL,",
    "  `confidence` real NOT NULL CHECK (`confidence` >= 0 AND `confidence` <= 1),",
    "  `observed_at` text,",
    "  `ingested_at` text NOT NULL,",
    "  `gps_evidence` text",
    ");",
    "CREATE INDEX IF NOT EXISTS `road_evidence_status_idx` ON `road_evidence` (`status`);",
    "CREATE TABLE IF NOT EXISTS `road_surface_tiles` (",
    "  `area` text NOT NULL,",
    "  `tile_key` text NOT NULL,",
    "  `payload` text NOT NULL CHECK (length(`payload`) <= 950000),",
    "  `segment_count` integer NOT NULL,",
    "  `known_meters` integer NOT NULL,",
    "  `unknown_meters` integer NOT NULL,",
    "  `source` text NOT NULL,",
    "  `license` text NOT NULL,",
    "  `source_timestamp` text,",
    "  `ingested_at` text NOT NULL,",
    "  PRIMARY KEY (`area`, `tile_key`)",
    ");",
    "CREATE TABLE IF NOT EXISTS `road_surface_predictions` (",
    "  `id` text PRIMARY KEY NOT NULL,",
    "  `area` text NOT NULL,",
    "  `tile_key` text NOT NULL,",
    "  `osm_way_id` integer,",
    "  `segment_hash` text,",
    "  `start_lng` real NOT NULL,",
    "  `start_lat` real NOT NULL,",
    "  `end_lng` real NOT NULL,",
    "  `end_lat` real NOT NULL,",
    "  `material` text,",
    "  `verification_status` text NOT NULL CHECK (`verification_status` IN ('probable', 'unknown', 'rejected')),",
    "  `confidence` real NOT NULL CHECK (`confidence` >= 0 AND `confidence` <= 1),",
    "  `source` text NOT NULL,",
    "  `model_version` text NOT NULL,",
    "  `imagery_license` text NOT NULL,",
    "  `image_count` integer DEFAULT 0 NOT NULL,",
    "  `observed_at` text,",
    "  `ingested_at` text NOT NULL",
    ");",
    "CREATE INDEX IF NOT EXISTS `road_surface_predictions_probable_tile_idx` ON `road_surface_predictions` (`area`, `tile_key`, `confidence` DESC, `id` ASC) WHERE `verification_status` = 'probable';",
  ].join("\n");
  writeFileSync(schemaSql, ddl + "\n", "utf8");

  execFileSync(
    process.execPath,
    [resolve(root, "scripts", "road-evidence.mjs"), "export-sql", resolve(root, "data", "evidence", "milan-ripamonti-pending.json"), seedSql],
    { cwd: root, stdio: "inherit" },
  );

  const wranglerBin = resolve(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const env = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_LOG_PATH: ".wrangler/wrangler.log",
  };
  for (const file of [schemaSql, seedSql]) {
    execFileSync(
      process.execPath,
      [wranglerBin, "d1", "execute", "site-creator-d1", "--local", "--config", wranglerConfig, "--persist-to", persistDir, "--file", file],
      { cwd: root, env, stdio: "inherit" },
    );
  }
  const summaryOut = execFileSync(
    process.execPath,
    [
      wranglerBin, "d1", "execute", "site-creator-d1", "--local", "--config", wranglerConfig, "--persist-to", persistDir, "--json",
      "--command", "SELECT status, count(*) AS total FROM road_evidence GROUP BY status ORDER BY status; SELECT count(*) AS reports FROM road_reports;",
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  const parsed = JSON.parse(summaryOut);
  console.log("Local D1 initialized:", JSON.stringify({ persistDir, results: parsed.map((r) => r.results) }));
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
