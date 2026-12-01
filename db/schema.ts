import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const roadReports = sqliteTable("road_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startLng: real("start_lng").notNull(),
  startLat: real("start_lat").notNull(),
  endLng: real("end_lng").notNull(),
  endLat: real("end_lat").notNull(),
  kind: text("kind", {
    enum: ["pave", "rough_cobblestone", "recently_asphalted", "wrong_data"],
  }).notNull(),
  severity: integer("severity").notNull().default(2),
  note: text("note").notNull().default(""),
  nickname: text("nickname").notNull().default(""),
  status: text("status", { enum: ["pending", "verified", "rejected"] })
    .notNull()
    .default("pending"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("road_reports_status_idx").on(table.status),
  index("road_reports_created_at_idx").on(table.createdAt),
]);

// GPS records may have material=null and stay pending. Only operator-verified observations affect routing.
export const roadEvidence = sqliteTable("road_evidence", {
  id: text("id").primaryKey(),
  segmentHash: text("segment_hash"),
  startLng: real("start_lng").notNull(),
  startLat: real("start_lat").notNull(),
  endLng: real("end_lng").notNull(),
  endLat: real("end_lat").notNull(),
  material: text("material"),
  status: text("status", { enum: ["pending", "verified", "rejected"] }).notNull(),
  source: text("source").notNull(),
  confidence: real("confidence").notNull(),
  observedAt: text("observed_at"),
  ingestedAt: text("ingested_at").notNull(),
  gpsEvidence: text("gps_evidence"),
}, (table) => [
  index("road_evidence_status_idx").on(table.status),
  check("road_evidence_status_check", sql`${table.status} IN ('pending', 'verified', 'rejected')`),
  check("road_evidence_confidence_check", sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`),
]);

// Compact ODbL 1.0 OSM surface tiles extending city coverage without bloating the Worker bundle.
export const roadSurfaceTiles = sqliteTable("road_surface_tiles", {
  area: text("area").notNull(),
  tileKey: text("tile_key").notNull(),
  payload: text("payload").notNull(),
  segmentCount: integer("segment_count").notNull(),
  knownMeters: integer("known_meters").notNull(),
  unknownMeters: integer("unknown_meters").notNull(),
  source: text("source").notNull(),
  license: text("license").notNull(),
  sourceTimestamp: text("source_timestamp"),
  ingestedAt: text("ingested_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.area, table.tileKey] }),
  check("road_surface_tiles_payload_len_check", sql`length(${table.payload}) <= 950000`),
]);

// Metadata-only AI surface predictions (never raw imagery, never 'verified').
export const roadSurfacePredictions = sqliteTable("road_surface_predictions", {
  id: text("id").primaryKey(),
  area: text("area").notNull(),
  tileKey: text("tile_key").notNull(),
  osmWayId: integer("osm_way_id"),
  segmentHash: text("segment_hash"),
  startLng: real("start_lng").notNull(),
  startLat: real("start_lat").notNull(),
  endLng: real("end_lng").notNull(),
  endLat: real("end_lat").notNull(),
  material: text("material"),
  verificationStatus: text("verification_status", { enum: ["probable", "unknown", "rejected"] }).notNull(),
  confidence: real("confidence").notNull(),
  source: text("source").notNull(),
  modelVersion: text("model_version").notNull(),
  imageryLicense: text("imagery_license").notNull(),
  imageCount: integer("image_count").notNull().default(0),
  observedAt: text("observed_at"),
  ingestedAt: text("ingested_at").notNull(),
}, (table) => [
  index("road_surface_predictions_probable_tile_idx")
    .on(table.area, table.tileKey, table.confidence, table.id)
    .where(sql`${table.verificationStatus} = 'probable'`),
  check("road_surface_predictions_status_check", sql`${table.verificationStatus} IN ('probable', 'unknown', 'rejected')`),
  check("road_surface_predictions_confidence_check", sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`),
]);
