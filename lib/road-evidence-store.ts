import { validateRoadEvidence, type RoadEvidence } from "./road-evidence.ts";

export const ROAD_EVIDENCE_DDL = `CREATE TABLE IF NOT EXISTS road_evidence (
  id TEXT PRIMARY KEY NOT NULL, segment_hash TEXT, start_lng REAL NOT NULL, start_lat REAL NOT NULL,
  end_lng REAL NOT NULL, end_lat REAL NOT NULL, material TEXT, status TEXT NOT NULL CHECK(status IN ('pending','verified','rejected')),
  source TEXT NOT NULL, confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  observed_at TEXT, ingested_at TEXT NOT NULL, gps_evidence TEXT
);`;

type Statement = { bind(...values: unknown[]): Statement; all(): Promise<{ results?: Record<string, unknown>[] }>; run(): Promise<unknown> };
export type EvidenceDatabase = { prepare(sql: string): Statement };
export type EvidenceBounds = { west: number; south: number; east: number; north: number };

function scopedStatement(db: EvidenceDatabase, sql: string, bounds?: EvidenceBounds) {
  if (!bounds) return db.prepare(sql + " ORDER BY id LIMIT 1001");
  return db.prepare(sql + " AND max(start_lng,end_lng) >= ? AND min(start_lng,end_lng) <= ? AND max(start_lat,end_lat) >= ? AND min(start_lat,end_lat) <= ? ORDER BY id LIMIT 1001")
    .bind(bounds.west, bounds.east, bounds.south, bounds.north);
}

export function evidenceInsert(evidence: RoadEvidence): { sql: string; values: unknown[] } {
  const e = validateRoadEvidence(evidence);
  return {
    sql: "INSERT INTO road_evidence (id, segment_hash, start_lng, start_lat, end_lng, end_lat, material, status, source, confidence, observed_at, ingested_at, gps_evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    values: [e.id, e.segmentHash, ...e.coordinates[0], ...e.coordinates[1], e.material, e.status, e.source, e.confidence, e.observedAt, e.ingestedAt, e.gpsEvidence === undefined ? null : JSON.stringify(e.gpsEvidence)],
  };
}

export async function saveRoadEvidence(db: EvidenceDatabase, evidence: RoadEvidence) {
  const { sql, values } = evidenceInsert(evidence);
  await db.prepare(sql).bind(...values).run();
}

export function evidenceFromRow(row: Record<string, unknown>): RoadEvidence {
  return validateRoadEvidence({
    id: String(row.id), segmentHash: row.segment_hash == null ? null : String(row.segment_hash),
    coordinates: [[Number(row.start_lng), Number(row.start_lat)], [Number(row.end_lng), Number(row.end_lat)]],
    material: row.material as RoadEvidence["material"], status: row.status as RoadEvidence["status"], source: String(row.source),
    confidence: Number(row.confidence), observedAt: row.observed_at == null ? null : String(row.observed_at), ingestedAt: String(row.ingested_at),
    ...(row.gps_evidence ? { gpsEvidence: JSON.parse(String(row.gps_evidence)) } : {}),
  });
}

export async function readRoadEvidence(db: EvidenceDatabase, bounds?: EvidenceBounds): Promise<RoadEvidence[]> {
  const cols = "id, segment_hash, start_lng, start_lat, end_lng, end_lat, material, status, source, confidence, observed_at, ingested_at";
  const rows = await scopedStatement(db, `SELECT ${cols} FROM road_evidence WHERE status = 'verified'`, bounds).all();
  if ((rows.results?.length ?? 0) > 1000) throw new Error("Evidence scope exceeds safe read bound");
  return (rows.results ?? []).map(evidenceFromRow);
}

let registeredDb: EvidenceDatabase | undefined;

/** Worker and Durable Object entries register `env.DB` once per request so scoring shares the binding. */
export function registerEvidenceDb(db: EvidenceDatabase | undefined): void {
  registeredDb = db;
}

export async function resolveEvidenceDb(): Promise<EvidenceDatabase | undefined> {
  if (registeredDb) return registeredDb;
  try {
    const { env } = await import("cloudflare:workers");
    return env.DB as unknown as EvidenceDatabase | undefined;
  } catch {
    return undefined;
  }
}

export async function loadPersistentRoadEvidence(bounds?: EvidenceBounds): Promise<{ evidence: RoadEvidence[]; status: "available" | "partial" | "unavailable" }> {
  try {
    const db = await resolveEvidenceDb();
    if (!db) return { evidence: [], status: "unavailable" };

    let reportsOk = false;
    let reports: RoadEvidence[] = [];
    try {
      const reportCols = "id, start_lng, start_lat, end_lng, end_lat, kind, created_at";
      const reportRows = await scopedStatement(db, `SELECT ${reportCols} FROM road_reports WHERE status = 'verified' AND kind IN ('pave','rough_cobblestone','recently_asphalted')`, bounds).all();
      if ((reportRows.results?.length ?? 0) > 1000) throw new Error("Report scope exceeds safe read bound");
      reports = (reportRows.results ?? []).map((r) => validateRoadEvidence({
        id: `report:${r.id}`, segmentHash: null,
        coordinates: [[Number(r.start_lng), Number(r.start_lat)], [Number(r.end_lng), Number(r.end_lat)]],
        material: r.kind === "rough_cobblestone" ? "cobblestone" : r.kind === "pave" ? "sett" : "asphalt",
        status: "verified", source: `community:report:${r.id}`, confidence: 0.8,
        observedAt: null, ingestedAt: String(r.created_at),
      }));
      reportsOk = true;
    } catch {
      reportsOk = false;
    }

    let evidenceOk = false;
    let evidenceRows: RoadEvidence[] = [];
    try {
      evidenceRows = await readRoadEvidence(db, bounds);
      evidenceOk = true;
    } catch {
      evidenceOk = false;
    }

    if (reportsOk && evidenceOk) return { evidence: [...reports, ...evidenceRows], status: "available" };
    if (reportsOk || evidenceOk) return { evidence: [...reports, ...evidenceRows], status: "partial" };
    return { evidence: [], status: "unavailable" };
  } catch { return { evidence: [], status: "unavailable" }; }
}

/** A shared adapter object also allows deterministic integration tests without a remote database. */
export const roadEvidenceSource = { load: loadPersistentRoadEvidence };
