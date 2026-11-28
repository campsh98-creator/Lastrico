import type { GeoCoordinate, RoadSegmentRecord, SurfaceMaterial } from "./road-intelligence-types.ts";
import type { RoadIntelligenceIndex } from "./road-intelligence-scoring.ts";

export type RoadEvidence = {
  id: string;
  segmentHash: string | null;
  coordinates: [GeoCoordinate, GeoCoordinate];
  material: SurfaceMaterial | null;
  status: "pending" | "verified" | "rejected";
  source: string;
  confidence: number;
  observedAt: string | null;
  ingestedAt: string;
  /** Explicitly imported evidence, never uploaded automatically. GPS alone cannot classify surface. */
  gpsEvidence?: unknown;
};

const rough = new Set(["sett", "cobblestone", "unhewn_cobblestone"]);
const smooth = new Set(["asphalt", "concrete"]);
const loose = new Set(["unpaved", "compacted", "gravel", "fine_gravel"]);
const materials = new Set([...rough, ...smooth, ...loose, "paving_stones", "paved", "other", "unknown"]);

export function validateRoadEvidence(value: RoadEvidence): RoadEvidence {
  if (!value || typeof value.id !== "string" || !value.id.trim() || value.id.length > 200
    || typeof value.source !== "string" || !value.source.trim() || value.source.length > 500
    || !["pending", "verified", "rejected"].includes(value.status)
    || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1
    || (value.segmentHash !== null && (typeof value.segmentHash !== "string" || !value.segmentHash))
    || (value.material !== null && !materials.has(value.material))
    || !Array.isArray(value.coordinates) || value.coordinates.length !== 2
    || value.coordinates.some((p) => !Array.isArray(p) || p.length !== 2
      || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)
    || !Number.isFinite(Date.parse(value.ingestedAt))
    || (value.observedAt !== null && !Number.isFinite(Date.parse(value.observedAt)))) {
    throw new Error("Invalid attributed road evidence");
  }
  return value;
}

function distanceToLine(point: GeoCoordinate, a: GeoCoordinate, b: GeoCoordinate): number {
  const lonScale = 111320 * Math.cos(point[1] * Math.PI / 180);
  const x = (point[0] - a[0]) * lonScale, y = (point[1] - a[1]) * 110540;
  const dx = (b[0] - a[0]) * lonScale, dy = (b[1] - a[1]) * 110540;
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - t * dx, y - t * dy);
}

function applies(e: RoadEvidence, road: RoadSegmentRecord): boolean {
  if (e.status !== "verified" || e.material === null || e.material === "unknown" || e.confidence < 0.7) return false;
  if (e.segmentHash !== null && e.segmentHash !== road.segmentHash) return false;
  // Require the entire OSM segment inside the surveyed corridor, not a street-name or point match.
  // Tight tolerance avoids transferring an observation to most parallel carriageways/tram tracks.
  const [a, b] = e.coordinates;
  if (road.coordinates.some((p) => distanceToLine(p, a, b) > 4)) return false;
  const dx = (b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), dy = b[1] - a[1];
  const [ra, rb] = road.coordinates;
  const rx = (rb[0] - ra[0]) * Math.cos(ra[1] * Math.PI / 180), ry = rb[1] - ra[1];
  return Math.abs(dx * rx + dy * ry) / (Math.hypot(dx, dy) * Math.hypot(rx, ry) || 1) > 0.97;
}

export function applyRoadEvidence(road: RoadSegmentRecord, evidence: RoadEvidence[]): RoadSegmentRecord {
  const matching = evidence.filter((e) => applies(e, road));
  if (!matching.length) return road;
  const candidates = matching.sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
  const roughEvidence = candidates.find((e) => rough.has(e.material!) || e.material === "paving_stones");
  const selected = roughEvidence ?? candidates[0];
  const existingRough = road.surfaceCategory === "confirmed_rough" || road.surfaceCategory === "probable_rough";
  const material = existingRough && smooth.has(selected.material!) ? road.surface.value! : selected.material!;
  const conflicting = candidates.some((e) => e.material !== material)
    || (road.surface.state === "known" && road.surface.value !== material && road.surface.value !== "unknown");
  const category = rough.has(material) ? "confirmed_rough" : material === "paving_stones" ? "probable_rough"
    : smooth.has(material) ? "confirmed_smooth" : loose.has(material) ? "unpaved_loose" : "unknown";
  return {
    ...road,
    surface: {
      state: conflicting ? "conflicting" : "known", value: material,
      sourceId: material === selected.material ? selected.source : road.surface.sourceId,
      authority: material === selected.material ? "community_verified" : road.surface.authority,
      confidence: material === selected.material ? selected.confidence : road.surface.confidence,
      observedAt: material === selected.material ? selected.observedAt : road.surface.observedAt,
      ingestedAt: selected.ingestedAt,
      ...(conflicting ? { conflicts: [
        ...(road.surface.value && road.surface.sourceId ? [{ value: road.surface.value, sourceId: road.surface.sourceId, authority: road.surface.authority }] : []),
        ...candidates.map((e) => ({ value: e.material!, sourceId: e.source, authority: "community_verified" as const })),
      ] } : {}),
    },
    surfaceCategory: category,
    roughnessWeight: rough.has(material) ? 1 : material === "paving_stones" ? 0.65 : loose.has(material) ? 0.7 : 0,
  };
}

/** Request-local lazy overlay. Cached OSM tiles, access and direction records remain untouched. */
export function overlayRoadEvidence(index: RoadIntelligenceIndex, evidence: RoadEvidence[]): RoadIntelligenceIndex {
  if (!evidence.length) return index;
  const byHash = new Map<string, RoadEvidence[]>();
  const byCell = new Map<string, RoadEvidence[]>();
  for (const e of evidence) {
    if (e.status !== "verified" || !e.material || e.confidence < 0.7) continue;
    if (e.segmentHash) {
      byHash.set(e.segmentHash, [...(byHash.get(e.segmentHash) ?? []), e]);
      continue;
    }
    const [a, b] = e.coordinates;
    const minX = Math.floor((Math.min(a[0], b[0]) - .00006) / .001);
    const maxX = Math.floor((Math.max(a[0], b[0]) + .00006) / .001);
    const minY = Math.floor((Math.min(a[1], b[1]) - .00004) / .001);
    const maxY = Math.floor((Math.max(a[1], b[1]) + .00004) / .001);
    // Geographic reports longer than 5 km require segmentation at ingestion.
    if ((maxX - minX + 1) * (maxY - minY + 1) > 4096) continue;
    for (let x = minX; x <= maxX; x++) for (let y = minY; y <= maxY; y++) {
      const key = `${x}:${y}`;
      byCell.set(key, [...(byCell.get(key) ?? []), e]);
    }
  }
  const records = new WeakMap<RoadSegmentRecord, RoadSegmentRecord>();
  const transform = (road: RoadSegmentRecord) => {
    if (!records.has(road)) {
      const point = road.coordinates[0];
      const scopedEvidence = [...(byHash.get(road.segmentHash) ?? []), ...(byCell.get(`${Math.floor(point[0] / .001)}:${Math.floor(point[1] / .001)}`) ?? [])];
      records.set(road, applyRoadEvidence(road, scopedEvidence));
    }
    return records.get(road)!;
  };
  class EvidenceCells extends Map<string, RoadSegmentRecord[]> {
    hasTileKey(key: string) {
      const cells = index.cells as Map<string, RoadSegmentRecord[]> & { hasTileKey?: (key: string) => boolean };
      return cells.hasTileKey?.(key) ?? true;
    }
    override has(key: string) { return index.cells.has(key); }
    override get(key: string) { return index.cells.get(key)?.map(transform); }
  }
  return { cellSize: index.cellSize, cells: new EvidenceCells(), allSegments: index.allSegments.map(transform) };
}
