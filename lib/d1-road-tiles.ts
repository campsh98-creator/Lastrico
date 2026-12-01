import { applyRoadEvidence, type RoadEvidence } from "./road-evidence.ts";
import { resolveEvidenceDb, type EvidenceDatabase } from "./road-evidence-store.ts";
import type { RoadIntelligenceIndex } from "./road-intelligence-scoring.ts";
import type {
  GeoCoordinate,
  HighwayClassification,
  RoadSegmentRecord,
  SurfaceCategory,
  SurfaceMaterial,
} from "./road-intelligence-types.ts";

export const D1_ROAD_TILES_DDL = `CREATE TABLE IF NOT EXISTS road_surface_tiles (
  area TEXT NOT NULL,
  tile_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (length(payload) <= 950000),
  segment_count INTEGER NOT NULL,
  known_meters INTEGER NOT NULL,
  unknown_meters INTEGER NOT NULL,
  source TEXT NOT NULL,
  license TEXT NOT NULL,
  source_timestamp TEXT,
  ingested_at TEXT NOT NULL,
  PRIMARY KEY (area, tile_key)
);`;

export const D1_ROAD_PREDICTIONS_DDL = `CREATE TABLE IF NOT EXISTS road_surface_predictions (
  id TEXT PRIMARY KEY NOT NULL,
  area TEXT NOT NULL,
  tile_key TEXT NOT NULL,
  osm_way_id INTEGER,
  segment_hash TEXT,
  start_lng REAL NOT NULL,
  start_lat REAL NOT NULL,
  end_lng REAL NOT NULL,
  end_lat REAL NOT NULL,
  material TEXT,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('probable', 'unknown', 'rejected')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source TEXT NOT NULL,
  model_version TEXT NOT NULL,
  imagery_license TEXT NOT NULL,
  image_count INTEGER DEFAULT 0 NOT NULL,
  observed_at TEXT,
  ingested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS road_surface_predictions_probable_tile_idx ON road_surface_predictions (area, tile_key, confidence DESC, id ASC) WHERE verification_status = 'probable';`;

const TILE_KEY_RE = /^-?\d+_-?\d+$/;
export const MAX_D1_TILES_PER_REQUEST = 120;
const MAX_KEYS_PER_QUERY = 40;
const MAX_PREDICTIONS_READ = 500;
const MIN_PROBABLE_ROUGH_CONFIDENCE = 0.75;
const MIN_PROBABLE_SMOOTH_CONFIDENCE = 0.80;

const K_ENUM: SurfaceCategory[] = [
  "confirmed_rough",
  "probable_rough",
  "confirmed_smooth",
  "unpaved_loose",
  "unknown",
];
const HC_ENUM: HighwayClassification[] = [
  "unknown", "steps", "motorway", "trunk", "primary", "secondary", "tertiary",
  "unclassified", "residential", "living_street", "service", "pedestrian",
  "cycleway", "footway", "path", "track",
];
const DIRS = ["both", "forward", "backward", "unknown"] as const;

const ROUGH_MATERIALS = new Set<SurfaceMaterial>(["sett", "cobblestone", "unhewn_cobblestone", "paving_stones"]);
const SMOOTH_MATERIALS = new Set<SurfaceMaterial>(["asphalt", "concrete"]);
const POOR_SMOOTHNESS = new Set(["bad", "very_bad", "horrible", "very_horrible", "impassable"]);
const ALLOWED_MATERIALS = new Set<SurfaceMaterial>([
  "sett", "cobblestone", "unhewn_cobblestone", "paving_stones", "asphalt", "concrete",
  "paved", "unpaved", "compacted", "gravel", "fine_gravel", "other", "unknown",
]);

const MA_CACHE = Array.from({ length: 8 }, (_, b) =>
  Object.freeze({ car: (b & 1) !== 0, motorcycle: (b & 2) !== 0, bicycle: (b & 4) !== 0 }),
);
const MD_CACHE = Array.from({ length: 64 }, (_, b) =>
  Object.freeze({
    car: DIRS[(b >> 4) & 3] ?? "both",
    motorcycle: DIRS[(b >> 2) & 3] ?? "both",
    bicycle: DIRS[b & 3] ?? "both",
  }),
);
const NO_CYCLING = Object.freeze({
  hasFacility: false,
  typology: "none" as const,
  direction: "bidirezionale" as const,
  surface: null,
  source: "none" as const,
});
const FACILITY_CYCLING = Object.freeze({
  hasFacility: true,
  typology: "none" as const,
  direction: "bidirezionale" as const,
  surface: null,
  source: "none" as const,
});

export type CompactD1Tuple = [
  w: number | null,
  nameId: number,
  c: [number, number, number, number],
  kId: number,
  rw: number,
  svId: number,
  flags: number,
  mdBits: number,
  maBits: number,
  hcId: number,
  tagSetId: number,
];

export type CompactD1TilePayload = {
  v: number;
  names: (string | null)[];
  surfaceVals: string[];
  tagSets: (Record<string, string> | undefined)[];
  tuples: CompactD1Tuple[];
};

export type D1RoadTileRecord = {
  area: string;
  tileKey: string;
  payload: CompactD1TilePayload;
  segmentCount: number;
  knownMeters: number;
  unknownMeters: number;
  source: string;
  license: string;
  sourceTimestamp: string | null;
  ingestedAt: string;
};

export type ProbableSurfacePrediction = {
  id: string;
  area: string;
  tileKey: string;
  osmWayId: number | null;
  segmentHash: string | null;
  coordinates: [GeoCoordinate, GeoCoordinate];
  material: SurfaceMaterial | null;
  verificationStatus: "probable" | "unknown" | "rejected";
  confidence: number;
  source: string;
  modelVersion: string;
  imageryLicense: string;
  imageCount: number;
  observedAt: string | null;
  ingestedAt: string;
};

function sanitizeTileKeys(tileKeys: string[]): string[] {
  const valid: string[] = [];
  const seen = new Set<string>();
  for (const key of tileKeys) {
    if (TILE_KEY_RE.test(key) && !seen.has(key)) {
      seen.add(key);
      valid.push(key);
      if (valid.length >= MAX_D1_TILES_PER_REQUEST) break;
    }
  }
  return valid;
}

function isValidPayload(parsed: unknown): parsed is CompactD1TilePayload {
  if (!parsed || typeof parsed !== "object") return false;
  const p = parsed as Partial<CompactD1TilePayload>;
  return Array.isArray(p.tuples) && Array.isArray(p.names) && Array.isArray(p.surfaceVals) && Array.isArray(p.tagSets);
}

function hydrateD1Tuple(
  tuple: CompactD1Tuple,
  payload: CompactD1TilePayload,
  ingestedAt: string,
  observedAt: string | null,
): RoadSegmentRecord {
  const [w, nameId, c, kId, rw, svId, flags, mdBits, maBits, hcId, tagSetId] = tuple;
  const lat = (c[1] + c[3]) * 0.5;
  const mLon = 111_320 * Math.cos((lat * Math.PI) / 180);
  const lengthMeters = Math.hypot((c[2] - c[0]) * mLon, (c[3] - c[1]) * 110_540);
  const k = K_ENUM[kId] ?? "unknown";
  const hc = HC_ENUM[hcId] ?? "unknown";
  const ma = maBits >= 0 ? MA_CACHE[maBits & 7] : undefined;
  const md = mdBits >= 0 ? MD_CACHE[mdBits & 63] : undefined;
  const osmSourceId = w ? `osm:way:${w}` : null;
  const rawTags = tagSetId >= 0 ? payload.tagSets[tagSetId] : undefined;
  const explicitSmoothness = rawTags?.smoothness?.trim().toLowerCase();
  const hasSmoothness = ["excellent", "good", "intermediate", "bad", "very_bad", "horrible", "very_horrible", "impassable"].includes(explicitSmoothness ?? "");

  const surfaceValue = (svId >= 0 ? (payload.surfaceVals[svId] ?? "unknown") : "unknown") as SurfaceMaterial;
  let surfaceState: RoadSegmentRecord["surface"]["state"] = k === "unknown" ? "unknown" : "known";
  if (k === "unknown" && svId >= 0 && surfaceValue !== "unknown") {
    surfaceState = SMOOTH_MATERIALS.has(surfaceValue) && POOR_SMOOTHNESS.has(explicitSmoothness ?? "")
      ? "conflicting"
      : "known";
  }

  const seg: RoadSegmentRecord = {
    segmentHash: `${c[0]},${c[1]}->${c[2]},${c[3]}`,
    osmWayId: w,
    name: nameId >= 0 ? (payload.names[nameId] ?? null) : null,
    coordinates: [[c[0], c[1]], [c[2], c[3]]],
    lengthMeters,
    bearing: 0,
    highwayClass: hc,
    isOneway: (flags & 1) !== 0,
    isMotorAllowed: (flags & 2) !== 0,
    isBicycleAllowed: (flags & 4) !== 0,
    modeAccess: ma,
    modeDirections: md,
    embeddedRails: (flags & 8) !== 0,
    surface: {
      state: surfaceState,
      value: surfaceValue,
      sourceId: osmSourceId,
      authority: "osm_curated",
      observedAt,
      ingestedAt,
      confidence: k === "unknown" ? 0 : (k === "confirmed_rough" || k === "confirmed_smooth" ? 1 : 0.65),
    },
    smoothness: hasSmoothness
      ? {
          state: "known",
          value: explicitSmoothness as RoadSegmentRecord["smoothness"]["value"],
          sourceId: osmSourceId,
          authority: "osm_curated",
          observedAt,
          ingestedAt,
          confidence: 0.9,
        }
      : {
          state: "unknown",
          value: "unknown",
          sourceId: null,
          authority: "osm_curated",
          observedAt: null,
          ingestedAt,
          confidence: 0,
        },
    cycling: (flags & 16) !== 0
      ? { state: "known", value: FACILITY_CYCLING, sourceId: osmSourceId, authority: "osm_curated", observedAt: null, ingestedAt, confidence: 1 }
      : { state: "unknown", value: NO_CYCLING, sourceId: null, authority: "osm_curated", observedAt: null, ingestedAt, confidence: 0 },
    surfaceCategory: k,
    roughnessWeight: rw,
    rawTags,
  };
  const inferredCircularOnewayModes = (flags >> 5) & 7;
  if (inferredCircularOnewayModes) seg.inferredCircularOnewayModes = inferredCircularOnewayModes;
  return seg;
}

export function validateProbablePrediction(row: ProbableSurfacePrediction): ProbableSurfacePrediction {
  if (
    !row || typeof row.id !== "string" || !row.id.trim() || row.id.length > 200
    || typeof row.area !== "string" || !row.area.trim()
    || !TILE_KEY_RE.test(row.tileKey)
    || (row.osmWayId !== null && !Number.isSafeInteger(row.osmWayId))
    || !["probable", "unknown", "rejected"].includes(row.verificationStatus)
    || !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1
    || (row.material !== null && !ALLOWED_MATERIALS.has(row.material))
    || typeof row.source !== "string" || !row.source.trim() || row.source.length > 500
    || typeof row.modelVersion !== "string" || !row.modelVersion.trim() || row.modelVersion.length > 100
    || typeof row.imageryLicense !== "string" || !row.imageryLicense.trim() || row.imageryLicense.length > 200
    || !Number.isInteger(row.imageCount) || row.imageCount < 0
    || !Array.isArray(row.coordinates) || row.coordinates.length !== 2
    || row.coordinates.some((p) => !Array.isArray(p) || p.length !== 2
      || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)
    || (row.observedAt !== null && !Number.isFinite(Date.parse(row.observedAt)))
    || !Number.isFinite(Date.parse(row.ingestedAt))
  ) {
    throw new Error("Invalid probable road surface prediction");
  }
  return row;
}

export async function loadD1RoadTiles(
  area: string,
  tileKeys: string[],
  dbOverride?: EvidenceDatabase,
): Promise<{ tiles: D1RoadTileRecord[]; status: "available" | "unavailable" }> {
  try {
    const db = dbOverride ?? await resolveEvidenceDb();
    if (!db) return { tiles: [], status: "unavailable" };

    const keys = sanitizeTileKeys(tileKeys);
    if (!keys.length) return { tiles: [], status: "available" };

    const tiles: D1RoadTileRecord[] = [];
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_QUERY) {
      const chunk = keys.slice(i, i + MAX_KEYS_PER_QUERY);
      const placeholders = chunk.map(() => "?").join(",");
      const sql = `SELECT area, tile_key, payload, segment_count, known_meters, unknown_meters, source, license, source_timestamp, ingested_at FROM road_surface_tiles WHERE area = ? AND tile_key IN (${placeholders})`;
      const res = await db.prepare(sql).bind(area, ...chunk).all();
      for (const r of res.results ?? []) {
        try {
          const parsed = JSON.parse(String(r.payload));
          if (!isValidPayload(parsed)) continue;
          tiles.push({
            area: String(r.area),
            tileKey: String(r.tile_key),
            payload: parsed,
            segmentCount: Number(r.segment_count),
            knownMeters: Number(r.known_meters),
            unknownMeters: Number(r.unknown_meters),
            source: String(r.source),
            license: String(r.license),
            sourceTimestamp: r.source_timestamp == null ? null : String(r.source_timestamp),
            ingestedAt: String(r.ingested_at),
          });
        } catch {
          // Isolate malformed tile rows instead of discarding healthy tiles.
        }
      }
    }
    return { tiles, status: "available" };
  } catch {
    return { tiles: [], status: "unavailable" };
  }
}

export async function loadProbablePredictions(
  area: string,
  tileKeys: string[],
  dbOverride?: EvidenceDatabase,
): Promise<{ predictions: ProbableSurfacePrediction[]; status: "available" | "unavailable" }> {
  try {
    const db = dbOverride ?? await resolveEvidenceDb();
    if (!db) return { predictions: [], status: "unavailable" };

    const keys = sanitizeTileKeys(tileKeys);
    if (!keys.length) return { predictions: [], status: "available" };

    const predictions: ProbableSurfacePrediction[] = [];
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_QUERY) {
      const chunk = keys.slice(i, i + MAX_KEYS_PER_QUERY);
      const placeholders = chunk.map(() => "?").join(",");
      const sql = `SELECT id, area, tile_key, osm_way_id, segment_hash, start_lng, start_lat, end_lng, end_lat, material, verification_status, confidence, source, model_version, imagery_license, image_count, observed_at, ingested_at FROM road_surface_predictions WHERE area = ? AND verification_status = 'probable' AND tile_key IN (${placeholders}) ORDER BY confidence DESC, id ASC LIMIT ?`;
      const res = await db.prepare(sql).bind(area, ...chunk, MAX_PREDICTIONS_READ).all();
      for (const r of res.results ?? []) {
        try {
          predictions.push(validateProbablePrediction({
            id: String(r.id),
            area: String(r.area),
            tileKey: String(r.tile_key),
            osmWayId: r.osm_way_id == null ? null : Number(r.osm_way_id),
            segmentHash: r.segment_hash == null ? null : String(r.segment_hash),
            coordinates: [[Number(r.start_lng), Number(r.start_lat)], [Number(r.end_lng), Number(r.end_lat)]],
            material: r.material as SurfaceMaterial | null,
            verificationStatus: r.verification_status as ProbableSurfacePrediction["verificationStatus"],
            confidence: Number(r.confidence),
            source: String(r.source),
            modelVersion: String(r.model_version),
            imageryLicense: String(r.imagery_license),
            imageCount: Number(r.image_count ?? 0),
            observedAt: r.observed_at == null ? null : String(r.observed_at),
            ingestedAt: String(r.ingested_at),
          }));
        } catch {
          // Isolate malformed prediction rows instead of failing the request.
        }
      }
    }
    predictions.sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
    return { predictions: predictions.slice(0, MAX_PREDICTIONS_READ), status: "available" };
  } catch {
    return { predictions: [], status: "unavailable" };
  }
}

export const d1RoadIntelligenceSource = {
  loadTiles: loadD1RoadTiles,
  loadPredictions: loadProbablePredictions,
};

/** Compute all 0.01-degree tile keys along route coordinates without restricting to static metadata keys. */
export function getMetroTileKeysForCoordinates(
  coordinates: GeoCoordinate[],
  bounds: { west: number; south: number; east: number; north: number },
  paddingMeters = 80,
): string[] {
  if (!coordinates.length) return [];
  const padLat = paddingMeters / 110_540;
  const keys = new Set<string>();
  const addPoint = (lon: number, lat: number) => {
    if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) return;
    const padLon = paddingMeters / Math.max(1, 111_320 * Math.cos((lat * Math.PI) / 180));
    const minX = Math.floor(Math.max(bounds.west, lon - padLon) * 100);
    const maxX = Math.floor(Math.min(bounds.east, lon + padLon) * 100);
    const minY = Math.floor(Math.max(bounds.south, lat - padLat) * 100);
    const maxY = Math.floor(Math.min(bounds.north, lat + padLat) * 100);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        keys.add(`${x}_${y}`);
      }
    }
  };
  for (let i = 0; i < coordinates.length; i += 1) {
    const [lon, lat] = coordinates[i];
    addPoint(lon, lat);
    if (i > 0) {
      const prev = coordinates[i - 1];
      const latMid = (prev[1] + lat) * 0.5;
      const dx = (lon - prev[0]) * 111_320 * Math.cos((latMid * Math.PI) / 180);
      const dy = (lat - prev[1]) * 110_540;
      const dist = Math.hypot(dx, dy);
      if (dist > 100) {
        const steps = Math.ceil(dist / 100);
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          addPoint(prev[0] + (lon - prev[0]) * t, prev[1] + (lat - prev[1]) * t);
        }
      }
    }
  }
  return Array.from(keys);
}

function edgeSignature(seg: RoadSegmentRecord): string {
  const [a, b] = seg.coordinates;
  const f = `${a[0].toFixed(6)},${a[1].toFixed(6)}`;
  const t = `${b[0].toFixed(6)},${b[1].toFixed(6)}`;
  return `${seg.osmWayId ?? ""}:${f <= t ? `${f}->${t}` : `${t}->${f}`}`;
}

function distanceToLineMeters(point: GeoCoordinate, a: GeoCoordinate, b: GeoCoordinate): number {
  const lonScale = 111_320 * Math.cos((point[1] * Math.PI) / 180);
  const x = (point[0] - a[0]) * lonScale;
  const y = (point[1] - a[1]) * 110_540;
  const dx = (b[0] - a[0]) * lonScale;
  const dy = (b[1] - a[1]) * 110_540;
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - t * dx, y - t * dy);
}

function predictionAppliesToRoad(pred: ProbableSurfacePrediction, road: RoadSegmentRecord): boolean {
  if (pred.verificationStatus !== "probable" || !pred.material || pred.material === "unknown") return false;
  if (road.surfaceCategory !== "unknown" || road.surface.state !== "unknown" || road.surface.value !== "unknown") return false;
  if (pred.osmWayId !== null && road.osmWayId !== null && pred.osmWayId !== road.osmWayId) return false;
  if (pred.segmentHash !== null && pred.segmentHash !== road.segmentHash) return false;
  if (pred.osmWayId !== null && road.osmWayId === pred.osmWayId) return true;
  const [a, b] = pred.coordinates;
  if (road.coordinates.some((p) => distanceToLineMeters(p, a, b) > 4)) return false;
  const dx = (b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180);
  const dy = b[1] - a[1];
  const [ra, rb] = road.coordinates;
  const rx = (rb[0] - ra[0]) * Math.cos((ra[1] * Math.PI) / 180);
  const ry = rb[1] - ra[1];
  return Math.abs(dx * rx + dy * ry) / (Math.hypot(dx, dy) * Math.hypot(rx, ry) || 1) > 0.97;
}

export function applyProbablePrediction(
  road: RoadSegmentRecord,
  predictions: ProbableSurfacePrediction[],
): RoadSegmentRecord {
  if (!predictions.length || road.surfaceCategory !== "unknown" || road.surface.state !== "unknown" || road.surface.value !== "unknown") {
    return road;
  }
  const matching = predictions
    .filter((p) => predictionAppliesToRoad(p, road))
    .sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
  if (!matching.length) return road;

  const roughHit = matching.find((p) => p.material && ROUGH_MATERIALS.has(p.material) && p.confidence >= MIN_PROBABLE_ROUGH_CONFIDENCE);
  if (roughHit && roughHit.material) {
    // AI rough prediction NEVER becomes confirmed_rough; it stays strictly in probable_rough.
    return {
      ...road,
      surface: {
        state: "inferred",
        value: roughHit.material,
        sourceId: roughHit.source,
        authority: "inferred_heuristic",
        observedAt: roughHit.observedAt,
        ingestedAt: roughHit.ingestedAt,
        confidence: roughHit.confidence,
      },
      surfaceCategory: "probable_rough",
      roughnessWeight: 0.65,
    };
  }

  const smoothHit = matching.find((p) => p.material && SMOOTH_MATERIALS.has(p.material) && p.confidence >= MIN_PROBABLE_SMOOTH_CONFIDENCE);
  if (smoothHit && smoothHit.material) {
    // AI smooth prediction NEVER becomes confirmed_smooth; surfaceCategory stays unknown while
    // surface.state='inferred' lets scoring report probableSmoothMeters separately.
    return {
      ...road,
      surface: {
        state: "inferred",
        value: smoothHit.material,
        sourceId: smoothHit.source,
        authority: "inferred_heuristic",
        observedAt: smoothHit.observedAt,
        ingestedAt: smoothHit.ingestedAt,
        confidence: smoothHit.confidence,
      },
      surfaceCategory: "unknown",
      roughnessWeight: 0,
    };
  }
  return road;
}

function hasConditionalTag(rawTags: Record<string, string> | undefined): boolean {
  if (!rawTags) return false;
  return Object.keys(rawTags).some((k) => k.includes(":conditional"));
}

/**
 * Request-local overlay merging static tiles + lazy-hydrated D1 Geofabrik OSM tiles +
 * verified community/operator road_evidence + unverified probable AI predictions.
 * Never mutates shared static caches and never lets probable AI predictions overwrite verified evidence.
 */
export function createD1OverlayIndex(
  baseIndex: RoadIntelligenceIndex,
  initialTiles: D1RoadTileRecord[],
  initialPredictions: ProbableSurfacePrediction[],
  verifiedEvidence: RoadEvidence[] = [],
): RoadIntelligenceIndex & { addD1Data(tiles: D1RoadTileRecord[], predictions: ProbableSurfacePrediction[]): boolean } {
  const d1TileKeys = new Set<string>();
  const pendingTilesByKey = new Map<string, D1RoadTileRecord>();
  const hydratedTileKeys = new Set<string>();
  const d1Cells = new Map<string, RoadSegmentRecord[]>();
  const predByWay = new Map<number, ProbableSurfacePrediction[]>();
  const predByCell = new Map<string, ProbableSurfacePrediction[]>();
  const evByHash = new Map<string, RoadEvidence[]>();
  const evByCell = new Map<string, RoadEvidence[]>();
  const mergedCellCache = new Map<string, RoadSegmentRecord[]>();

  for (const ev of verifiedEvidence) {
    if (ev.status !== "verified" || !ev.material || ev.confidence < 0.7) continue;
    if (ev.segmentHash) {
      evByHash.set(ev.segmentHash, [...(evByHash.get(ev.segmentHash) ?? []), ev]);
      continue;
    }
    const [a, b] = ev.coordinates;
    const minX = Math.floor((Math.min(a[0], b[0]) - 0.00006) / baseIndex.cellSize);
    const maxX = Math.floor((Math.max(a[0], b[0]) + 0.00006) / baseIndex.cellSize);
    const minY = Math.floor((Math.min(a[1], b[1]) - 0.00004) / baseIndex.cellSize);
    const maxY = Math.floor((Math.max(a[1], b[1]) + 0.00004) / baseIndex.cellSize);
    if ((maxX - minX + 1) * (maxY - minY + 1) > 4096) continue;
    for (let cx = minX; cx <= maxX; cx += 1) {
      for (let cy = minY; cy <= maxY; cy += 1) {
        const key = `${cx}:${cy}`;
        evByCell.set(key, [...(evByCell.get(key) ?? []), ev]);
      }
    }
  }

  const ensureTileHydrated = (tileKey: string) => {
    if (hydratedTileKeys.has(tileKey)) return;
    const tile = pendingTilesByKey.get(tileKey);
    if (!tile) return;
    hydratedTileKeys.add(tileKey);
    pendingTilesByKey.delete(tileKey);
    for (const tuple of tile.payload.tuples) {
      if (!Array.isArray(tuple) || tuple.length !== 11 || !Array.isArray(tuple[2]) || tuple[2].length !== 4) continue;
      try {
        const seg = hydrateD1Tuple(tuple, tile.payload, tile.ingestedAt, null);
        const [a, b] = seg.coordinates;
        const minX = Math.floor(Math.min(a[0], b[0]) / baseIndex.cellSize);
        const maxX = Math.floor(Math.max(a[0], b[0]) / baseIndex.cellSize);
        const minY = Math.floor(Math.min(a[1], b[1]) / baseIndex.cellSize);
        const maxY = Math.floor(Math.max(a[1], b[1]) / baseIndex.cellSize);
        for (let cx = minX; cx <= maxX; cx += 1) {
          for (let cy = minY; cy <= maxY; cy += 1) {
            const ckey = `${cx}:${cy}`;
            const bucket = d1Cells.get(ckey);
            if (bucket) bucket.push(seg);
            else d1Cells.set(ckey, [seg]);
          }
        }
      } catch {
        // Isolate malformed tuple instead of failing route computation.
      }
    }
  };

  const ingestData = (tiles: D1RoadTileRecord[], predictions: ProbableSurfacePrediction[]): boolean => {
    let changed = false;
    let addedPredictions = false;
    for (const tile of tiles) {
      if (d1TileKeys.has(tile.tileKey)) continue;
      d1TileKeys.add(tile.tileKey);
      pendingTilesByKey.set(tile.tileKey, tile);
      changed = true;
    }

    for (const pred of predictions) {
      if (pred.verificationStatus !== "probable" || !pred.material) continue;
      changed = true;
      addedPredictions = true;
      if (pred.osmWayId !== null) {
        const list = predByWay.get(pred.osmWayId) ?? [];
        if (!list.some((p) => p.id === pred.id)) {
          list.push(pred);
          predByWay.set(pred.osmWayId, list);
        }
      } else {
        const [a, b] = pred.coordinates;
        const minX = Math.floor((Math.min(a[0], b[0]) - 0.00006) / baseIndex.cellSize);
        const maxX = Math.floor((Math.max(a[0], b[0]) + 0.00006) / baseIndex.cellSize);
        const minY = Math.floor((Math.min(a[1], b[1]) - 0.00004) / baseIndex.cellSize);
        const maxY = Math.floor((Math.max(a[1], b[1]) + 0.00004) / baseIndex.cellSize);
        if ((maxX - minX + 1) * (maxY - minY + 1) > 4096) continue;
        for (let cx = minX; cx <= maxX; cx += 1) {
          for (let cy = minY; cy <= maxY; cy += 1) {
            const ckey = `${cx}:${cy}`;
            const list = predByCell.get(ckey) ?? [];
            if (!list.some((p) => p.id === pred.id)) {
              list.push(pred);
              predByCell.set(ckey, list);
            }
          }
        }
      }
    }
    if (changed) mergedCellCache.clear();
    return addedPredictions;
  };

  ingestData(initialTiles, initialPredictions);

  class D1OverlayCells extends Map<string, RoadSegmentRecord[]> {
    private tileKeyForCell(cellKey: string): string | null {
      const colonIdx = cellKey.indexOf(":");
      if (colonIdx === -1) return null;
      const x = Number(cellKey.slice(0, colonIdx));
      const y = Number(cellKey.slice(colonIdx + 1));
      return `${Math.floor(x / 10)}_${Math.floor(y / 10)}`;
    }

    hasTileKey(key: string): boolean {
      const baseCells = baseIndex.cells as Map<string, RoadSegmentRecord[]> & { hasTileKey?: (k: string) => boolean };
      return d1TileKeys.has(key) || (baseCells.hasTileKey?.(key) ?? true);
    }

    override has(cellKey: string): boolean {
      if (baseIndex.cells.has(cellKey) || d1Cells.has(cellKey)) return true;
      const tileKey = this.tileKeyForCell(cellKey);
      return tileKey !== null && d1TileKeys.has(tileKey);
    }

    override get(cellKey: string): RoadSegmentRecord[] | undefined {
      const cached = mergedCellCache.get(cellKey);
      if (cached !== undefined) return cached;

      const tileKey = this.tileKeyForCell(cellKey);
      if (tileKey && pendingTilesByKey.has(tileKey)) {
        ensureTileHydrated(tileKey);
      }

      const baseSegs = baseIndex.cells.get(cellKey);
      const extraSegs = d1Cells.get(cellKey);
      if (!baseSegs && !extraSegs && !this.has(cellKey)) return undefined;

      const combinedMap = new Map<string, { seg: RoadSegmentRecord; fromD1: boolean }>();
      for (const seg of baseSegs ?? []) {
        combinedMap.set(edgeSignature(seg), { seg, fromD1: false });
      }
      for (const seg of extraSegs ?? []) {
        const sig = edgeSignature(seg);
        const existing = combinedMap.get(sig);
        if (!existing) {
          combinedMap.set(sig, { seg, fromD1: true });
        } else if (existing.seg.surfaceCategory === "unknown" && seg.surfaceCategory !== "unknown") {
          combinedMap.set(sig, { seg, fromD1: true });
        } else if (hasConditionalTag(seg.rawTags) && !hasConditionalTag(existing.seg.rawTags)) {
          combinedMap.set(sig, {
            seg: { ...existing.seg, rawTags: { ...existing.seg.rawTags, ...seg.rawTags } },
            fromD1: existing.fromD1,
          });
        }
      }

      const cellPreds = predByCell.get(cellKey) ?? [];
      const cellEv = evByCell.get(cellKey) ?? [];
      const out: RoadSegmentRecord[] = [];
      for (const { seg, fromD1 } of combinedMap.values()) {
        // Apply verified community/operator evidence on D1 segments BEFORE probable AI predictions.
        let current = seg;
        if (fromD1 && (cellEv.length > 0 || evByHash.has(seg.segmentHash))) {
          const scopedEv = [...(evByHash.get(seg.segmentHash) ?? []), ...cellEv];
          current = applyRoadEvidence(seg, scopedEv);
        }
        const wayPreds = current.osmWayId !== null ? predByWay.get(current.osmWayId) : undefined;
        if (!wayPreds && !cellPreds.length) {
          out.push(current);
        } else {
          out.push(applyProbablePrediction(current, [...(wayPreds ?? []), ...cellPreds]));
        }
      }
      mergedCellCache.set(cellKey, out);
      return out;
    }
  }

  return {
    cellSize: baseIndex.cellSize,
    cells: new D1OverlayCells(),
    allSegments: [],
    addD1Data: ingestData,
  };
}
