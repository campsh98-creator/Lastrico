/** Free, explicit local ingestion. Never uploads traces or modifies production. */
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { ROAD_EVIDENCE_DDL, evidenceInsert } from "../lib/road-evidence-store.ts";

const [command, input, output] = process.argv.slice(2);
if (!["import", "review", "trace", "export-sql"].includes(command) || !input || !output) {
  throw new Error("Usage: node scripts/road-evidence.mjs import evidence.json local.sqlite | trace trace.json local.sqlite | export-sql evidence.json output.sql");
}
const raw = readFileSync(input, "utf8");
const data = JSON.parse(raw);
let evidence;
if (command === "trace") {
  if (data.schema !== "lastrico-gps-trace" || !Array.isArray(data.routes) || !data.routes.length) throw new Error("Invalid Lastrico trace");
  const coordinates = data.routes[0].coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) throw new Error("Trace has no route geometry");
  evidence = [{
    id: `gps:${createHash("sha256").update(raw).digest("hex")}`, segmentHash: null,
    coordinates: [coordinates[0], coordinates.at(-1)], material: null, status: "pending",
    source: `gps:explicit-import:${data.id ?? "unknown"}`, confidence: 0,
    observedAt: null, ingestedAt: new Date().toISOString(), gpsEvidence: data,
  }];
} else evidence = Array.isArray(data) ? data : [data];
const inserts = evidence.map(evidenceInsert);
if (command === "export-sql") {
  const literal = (v) => v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
  writeFileSync(output, ROAD_EVIDENCE_DDL + "\n" + inserts.map(({ sql, values }) => {
    let i = 0;
    return sql.replaceAll("?", () => literal(values[i++])) + ";";
  }).join("\n"));
} else {
  const db = new DatabaseSync(output);
  try {
    db.exec(ROAD_EVIDENCE_DDL);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { sql, values } of inserts) {
        if (command === "review") {
          const existing = db.prepare("SELECT * FROM road_evidence WHERE id = ?").get(values[0]);
          if (!existing || existing.status !== "pending") throw new Error("Review requires an existing pending observation; verified history is immutable");
          if (values[7] !== "verified" && values[7] !== "rejected") throw new Error("Review must explicitly verify or reject the pending observation");
          // A review cannot accidentally discard the imported GPS attachment.
          if (values[12] === null) values[12] = existing.gps_evidence;
          if (!String(values[8]).includes(existing.source)) {
            values[8] = `${values[8]}; original-pending-source: ${existing.source}`;
            if (String(values[8]).length > 500) throw new Error("Reviewed source plus original provenance exceeds 500 characters; reference the original source in a shorter reviewed source");
          }
          // Operator provides the complete reviewed record including source/confidence; never a public API.
          db.prepare("DELETE FROM road_evidence WHERE id = ? AND status = 'pending'").run(values[0]);
        }
        db.prepare(sql).run(...values);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}
console.log(JSON.stringify({ command, records: inserts.length, output, automaticUpload: false }));
