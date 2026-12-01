/**
 * Compiles Geofabrik Milan Metro OSM ways (NDJSON) into compact per-tile payloads for D1 (`road_surface_tiles`).
 *
 * - Keeps static `data/surfaces/milan-tiles/*` untouched.
 * - For tiles outside the 117 static tiles: stores full compiled road segments.
 * - For tiles inside the 117 static tiles: stores delta segments (conditional-access ways previously
 *   dropped, new OSM ways, or newly surface-tagged ways replacing static `unknown`).
 * - Preserves ODbL 1.0 provenance and NEVER guesses asphalt for untagged ways.
 *
 * Usage:
 *   node scripts/osm/compile-d1-metro-tiles.mjs [--input=<ndjson>] [--export-dir=<dir>] [--sqlite=<path>]
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { normalizeOsmFeature } from "./normalize.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "../..");
const defaultCache = join(process.env.LOCALAPPDATA || "/tmp", "lastrico-cache");

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const inputPath = resolve(opt("input", join(defaultCache, "geofabrik", "milan-metro-ways.ndjson")));
const exportDir = resolve(opt("export-dir", join(defaultCache, "d1-export")));
const sqlitePath = opt("sqlite", "");
const manifestOut = resolve(opt("manifest", join(root, "data/sources/milan-d1-metro-tiles.manifest.json")));

const K_ENUM = ["confirmed_rough", "probable_rough", "confirmed_smooth", "unpaved_loose", "unknown"];
const HC_ENUM = [
  "unknown", "steps", "motorway", "trunk", "primary", "secondary", "tertiary",
  "unclassified", "residential", "living_street", "service", "pedestrian",
  "cycleway", "footway", "path", "track",
];
const DIR_MAP = { both: 0, forward: 1, backward: 2, unknown: 3 };
const CONDITIONAL_ACCESS_RE = /^(access|vehicle|motor_vehicle|motorcar|motorcycle|bicycle):conditional$/;

const TILE_MIN_X = 894;
const TILE_MAX_X = 945;
const TILE_MIN_Y = 4529;
const TILE_MAX_Y = 4565;

function hasConditionalAccess(tags) {
  return Object.keys(tags || {}).some((k) => CONDITIONAL_ACCESS_RE.test(k));
}

function extractRelevantTags(tags) {
  if (!tags) return undefined;
  const filtered = {};
  let count = 0;
  for (const k of Object.keys(tags)) {
    if (
      k === "layer" || k === "bridge" || k === "tunnel" || k === "service" ||
      k === "motorcar" || k === "motor_vehicle" || k === "vehicle" || k === "access" ||
      k === "motorcycle" || k === "bicycle" || k === "smoothness" || k === "foot" ||
      k.includes(":conditional") || k.includes(":forward") || k.includes(":backward") ||
      (k.startsWith("cycleway:") && (k.includes("oneway") || k.includes("conditional")))
    ) {
      filtered[k] = tags[k];
      count += 1;
    }
  }
  return count > 0 ? filtered : undefined;
}

function coordEdgeKey(wayId, a, b) {
  const f = `${a[0].toFixed(6)},${a[1].toFixed(6)}`;
  const t = `${b[0].toFixed(6)},${b[1].toFixed(6)}`;
  return f <= t ? `${wayId}:${f}->${t}` : `${wayId}:${t}->${f}`;
}

function loadStaticWayIndex() {
  const metaPath = join(root, "data/surfaces/milan-tiles/metadata.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const staticTileKeys = new Set(meta.tileKeys || []);
  // Track per-way best static surface category AND exact static edge keys so clipped boundary
  // stubs never suppress unclipped segments on the outer side of boundary static tiles.
  const staticWayCategory = new Map();
  const staticEdges = new Set();
  for (const key of staticTileKeys) {
    const tile = JSON.parse(readFileSync(join(root, "data/surfaces/milan-tiles", `${key}.json`), "utf8"));
    const tuples = Array.isArray(tile) ? tile : tile.tuples;
    for (const t of tuples) {
      const w = t.length === 11 ? t[0] : t[1];
      const c = t.length === 11 ? t[2] : t[3];
      const kId = t.length === 11 ? t[3] : t[4];
      if (w === null) continue;
      const cat = K_ENUM[kId] ?? "unknown";
      staticEdges.add(coordEdgeKey(w, [c[0], c[1]], [c[2], c[3]]));
      const prev = staticWayCategory.get(w);
      if (!prev || (prev === "unknown" && cat !== "unknown")) {
        staticWayCategory.set(w, cat);
      }
    }
  }
  return { staticTileKeys, staticWayCategory, staticEdges, staticMeta: meta };
}

function encodeTilePayload(segments) {
  const names = [];
  const nameMap = new Map();
  const surfaceVals = [];
  const surfaceValMap = new Map();
  const tagSets = [];
  const tagSetMap = new Map();

  const getNameId = (n) => {
    if (!n) return -1;
    let id = nameMap.get(n);
    if (id === undefined) {
      id = names.length;
      nameMap.set(n, id);
      names.push(n);
    }
    return id;
  };

  const getSurfaceValId = (v) => {
    if (!v || v === "unknown") return -1;
    let id = surfaceValMap.get(v);
    if (id === undefined) {
      id = surfaceVals.length;
      surfaceValMap.set(v, id);
      surfaceVals.push(v);
    }
    return id;
  };

  const getTagSetId = (t) => {
    if (!t) return -1;
    const s = JSON.stringify(t);
    let id = tagSetMap.get(s);
    if (id === undefined) {
      id = tagSets.length;
      tagSetMap.set(s, id);
      tagSets.push(t);
    }
    return id;
  };

  const tuples = segments.map((seg) => {
    const flags = (seg.isOneway ? 1 : 0) |
      (seg.isMotorAllowed ? 2 : 0) |
      (seg.isBicycleAllowed ? 4 : 0) |
      (seg.embeddedRails ? 8 : 0) |
      (seg.cycling?.value?.hasFacility ? 16 : 0) |
      ((seg.inferredCircularOnewayModes ?? 0) << 5);
    const ma = seg.modeAccess;
    const maBits = ma ? ((ma.car ? 1 : 0) | (ma.motorcycle ? 2 : 0) | (ma.bicycle ? 4 : 0)) : -1;
    const md = seg.modeDirections;
    const mdBits = md ? (
      (DIR_MAP[md.car ?? "both"] << 4) |
      (DIR_MAP[md.motorcycle ?? "both"] << 2) |
      (DIR_MAP[md.bicycle ?? "both"])
    ) : -1;
    const coords = [
      Number(seg.coordinates[0][0].toFixed(6)),
      Number(seg.coordinates[0][1].toFixed(6)),
      Number(seg.coordinates[1][0].toFixed(6)),
      Number(seg.coordinates[1][1].toFixed(6)),
    ];
    const kId = K_ENUM.indexOf(seg.surfaceCategory);
    const svId = getSurfaceValId(seg.surface?.value);
    const tagSetId = getTagSetId(extractRelevantTags(seg.rawTags));
    const hcIdx = HC_ENUM.indexOf(seg.highwayClass);
    return [
      seg.osmWayId,
      getNameId(seg.name),
      coords,
      kId,
      seg.roughnessWeight,
      svId,
      flags,
      mdBits,
      maBits,
      hcIdx >= 0 ? hcIdx : 0,
      tagSetId,
    ];
  });

  return JSON.stringify({ v: 1, names, surfaceVals, tagSets, tuples });
}

const sqlLit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);

async function main() {
  if (!existsSync(inputPath)) {
    throw new Error(`Missing extracted Geofabrik NDJSON: ${inputPath}`);
  }
  const { staticTileKeys, staticWayCategory, staticEdges } = loadStaticWayIndex();
  const geofabrikManifest = JSON.parse(readFileSync(join(root, "data/sources/milan-geofabrik-metro.manifest.json"), "utf8"));
  const ingestedAt = new Date().toISOString();
  const sourceTs = geofabrikManifest.source?.pbfModifiedUtc ?? ingestedAt;

  const tileBuckets = new Map();
  const byCategoryMeters = { confirmed_rough: 0, probable_rough: 0, confirmed_smooth: 0, unpaved_loose: 0, unknown: 0 };
  let totalWaysProcessed = 0;
  let totalSegmentsEmitted = 0;
  let totalDeltaStaticSegments = 0;
  let totalConditionalSegments = 0;

  const rl = createInterface({ input: createReadStream(inputPath, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const way = JSON.parse(line);
    totalWaysProcessed += 1;
    const cond = hasConditionalAccess(way.tags);
    const normalized = normalizeOsmFeature(
      { id: way.id, tags: way.tags, coordinates: way.coordinates },
      { ingestedAt, surfaceRules: "2026-11" },
    );

    const staticCat = staticWayCategory.get(way.id);
    for (const seg of normalized.segments) {
      const hasAnyModeAccess = Boolean(seg.modeAccess?.car || seg.modeAccess?.motorcycle || seg.modeAccess?.bicycle);
      const isNonFootwayRestricted = seg.highwayClass !== "footway" && seg.highwayClass !== "steps"
        && seg.highwayClass !== "path" && seg.highwayClass !== "track" && seg.highwayClass !== "unknown";
      if (!hasAnyModeAccess && !cond && !isNonFootwayRestricted) continue;
      if (seg.highwayClass === "service" && !seg.name && seg.surfaceCategory === "unknown") continue;
      if ((seg.highwayClass === "footway" || seg.highwayClass === "steps" || seg.highwayClass === "path" || seg.highwayClass === "track")
        && seg.surfaceCategory === "unknown" && !seg.cycling?.value?.hasFacility) {
        continue;
      }

      const [a, b] = seg.coordinates;
      const minX = Math.floor(Math.min(a[0], b[0]) * 100);
      const maxX = Math.floor(Math.max(a[0], b[0]) * 100);
      const minY = Math.floor(Math.min(a[1], b[1]) * 100);
      const maxY = Math.floor(Math.max(a[1], b[1]) * 100);

      for (let tx = minX; tx <= maxX; tx += 1) {
        if (tx < TILE_MIN_X || tx > TILE_MAX_X) continue;
        for (let ty = minY; ty <= maxY; ty += 1) {
          if (ty < TILE_MIN_Y || ty > TILE_MAX_Y) continue;
          const tileKey = `${tx}_${ty}`;
          const inStaticTile = staticTileKeys.has(tileKey);
          if (inStaticTile) {
            const isNewWay = staticCat === undefined;
            const isMissingBoundaryEdge = !staticEdges.has(coordEdgeKey(way.id, seg.coordinates[0], seg.coordinates[1]));
            const isNewlyTagged = staticCat === "unknown" && seg.surfaceCategory !== "unknown";
            if (!cond && !isNewWay && !isMissingBoundaryEdge && !isNewlyTagged) continue;
            totalDeltaStaticSegments += 1;
          }
          if (cond) totalConditionalSegments += 1;

          let bucket = tileBuckets.get(tileKey);
          if (!bucket) {
            bucket = { segments: [], knownMeters: 0, unknownMeters: 0 };
            tileBuckets.set(tileKey, bucket);
          }
          bucket.segments.push(seg);
          if (seg.surfaceCategory === "unknown") bucket.unknownMeters += seg.lengthMeters;
          else bucket.knownMeters += seg.lengthMeters;
        }
      }
    }
  }

  // Deduplicate within each tile and encode payloads
  rmSync(exportDir, { recursive: true, force: true });
  mkdirSync(exportDir, { recursive: true });

  const sortedKeys = Array.from(tileBuckets.keys()).sort();
  let totalPayloadBytes = 0;
  let maxTileBytes = 0;
  let maxTileKey = "";
  let totalKnownMeters = 0;
  let totalUnknownMeters = 0;
  let staticDeltaTiles = 0;
  let outerMetroTiles = 0;

  const rows = [];
  for (const key of sortedKeys) {
    const bucket = tileBuckets.get(key);
    const seen = new Set();
    const deduped = [];
    for (const seg of bucket.segments) {
      const id = `${seg.osmWayId ?? ""}:${seg.segmentHash}`;
      if (seen.has(id)) continue;
      seen.add(id);
      deduped.push(seg);
      byCategoryMeters[seg.surfaceCategory] += seg.lengthMeters;
    }
    totalSegmentsEmitted += deduped.length;
    const payload = encodeTilePayload(deduped);
    const bytes = Buffer.byteLength(payload, "utf8");
    if (bytes > 950_000) {
      throw new Error(`Tile ${key} payload (${bytes} bytes) exceeds 950 KB D1 row safety cap`);
    }
    totalPayloadBytes += bytes;
    if (bytes > maxTileBytes) {
      maxTileBytes = bytes;
      maxTileKey = key;
    }
    const knownMeters = Math.round(bucket.knownMeters);
    const unknownMeters = Math.round(bucket.unknownMeters);
    totalKnownMeters += knownMeters;
    totalUnknownMeters += unknownMeters;
    if (staticTileKeys.has(key)) staticDeltaTiles += 1;
    else outerMetroTiles += 1;

    rows.push({
      area: "milan",
      tileKey: key,
      payload,
      segmentCount: deduped.length,
      knownMeters,
      unknownMeters,
      source: "geofabrik:nord-ovest-latest",
      license: "ODbL 1.0 (© OpenStreetMap contributors, Geofabrik)",
      sourceTimestamp: sourceTs,
      ingestedAt,
    });
  }

  // Write batched SQL files (~900 KB max per batch, <= 65k payload chars per statement for D1's 100 KB SQL limit).
  const MAX_BATCH_BYTES = 900_000;
  const MAX_PAYLOAD_CHUNK_CHARS = 65_000;
  let batchIndex = 1;
  let currentSql = [];
  let currentBytes = 0;
  const batchFiles = [];

  const flushBatch = () => {
    if (!currentSql.length) return;
    const file = join(exportDir, `milan-tiles-${String(batchIndex).padStart(3, "0")}.sql`);
    writeFileSync(file, currentSql.join("\n") + "\n", "utf8");
    batchFiles.push(file);
    batchIndex += 1;
    currentSql = [];
    currentBytes = 0;
  };

  for (const r of rows) {
    const chunks = [];
    for (let offset = 0; offset < r.payload.length; offset += MAX_PAYLOAD_CHUNK_CHARS) {
      chunks.push(r.payload.slice(offset, offset + MAX_PAYLOAD_CHUNK_CHARS));
    }
    const stmts = [
      `INSERT INTO road_surface_tiles (area, tile_key, payload, segment_count, known_meters, unknown_meters, source, license, source_timestamp, ingested_at) VALUES (${sqlLit(r.area)}, ${sqlLit(r.tileKey)}, ${sqlLit(chunks[0] ?? "")}, ${r.segmentCount}, ${r.knownMeters}, ${r.unknownMeters}, ${sqlLit(r.source)}, ${sqlLit(r.license)}, ${sqlLit(r.sourceTimestamp)}, ${sqlLit(r.ingestedAt)}) ON CONFLICT(area, tile_key) DO UPDATE SET payload=excluded.payload, segment_count=excluded.segment_count, known_meters=excluded.known_meters, unknown_meters=excluded.unknown_meters, source=excluded.source, license=excluded.license, source_timestamp=excluded.source_timestamp, ingested_at=excluded.ingested_at;`,
    ];
    for (let k = 1; k < chunks.length; k += 1) {
      stmts.push(`UPDATE road_surface_tiles SET payload = payload || ${sqlLit(chunks[k])} WHERE area = ${sqlLit(r.area)} AND tile_key = ${sqlLit(r.tileKey)};`);
    }
    const blockBytes = stmts.reduce((acc, s) => acc + Buffer.byteLength(s, "utf8") + 1, 0);
    if (currentSql.length > 0 && currentBytes + blockBytes > MAX_BATCH_BYTES) {
      flushBatch();
    }
    currentSql.push(...stmts);
    currentBytes += blockBytes;
  }
  flushBatch();

  if (sqlitePath) {
    mkdirSync(dirname(resolve(sqlitePath)), { recursive: true });
    const db = new DatabaseSync(resolve(sqlitePath));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS road_surface_tiles (
        area TEXT NOT NULL, tile_key TEXT NOT NULL, payload TEXT NOT NULL,
        segment_count INTEGER NOT NULL, known_meters INTEGER NOT NULL, unknown_meters INTEGER NOT NULL,
        source TEXT NOT NULL, license TEXT NOT NULL, source_timestamp TEXT, ingested_at TEXT NOT NULL,
        PRIMARY KEY (area, tile_key)
      );`);
      db.exec("BEGIN IMMEDIATE");
      const insertStmt = db.prepare(`INSERT INTO road_surface_tiles (area, tile_key, payload, segment_count, known_meters, unknown_meters, source, license, source_timestamp, ingested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(area, tile_key) DO UPDATE SET payload=excluded.payload, segment_count=excluded.segment_count, known_meters=excluded.known_meters, unknown_meters=excluded.unknown_meters, source=excluded.source, license=excluded.license, source_timestamp=excluded.source_timestamp, ingested_at=excluded.ingested_at`);
      for (const r of rows) {
        insertStmt.run(r.area, r.tileKey, r.payload, r.segmentCount, r.knownMeters, r.unknownMeters, r.source, r.license, r.sourceTimestamp, r.ingestedAt);
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }

  const manifest = {
    schemaVersion: "1.0.0",
    generatedAt: ingestedAt,
    source: geofabrikManifest.source,
    bounds: geofabrikManifest.bounds,
    statistics: {
      waysProcessed: totalWaysProcessed,
      totalTileRows: rows.length,
      outerMetroTiles,
      staticDeltaTiles,
      totalSegmentsEmitted,
      deltaStaticSegments: totalDeltaStaticSegments,
      conditionalAccessSegments: totalConditionalSegments,
      totalPayloadBytes,
      totalPayloadMB: Number((totalPayloadBytes / (1024 * 1024)).toFixed(2)),
      maxTileBytes,
      maxTileKey,
      sqlBatchCount: batchFiles.length,
      knownMeters: totalKnownMeters,
      unknownMeters: totalUnknownMeters,
      surfaceBreakdownMeters: Object.fromEntries(Object.entries(byCategoryMeters).map(([k, v]) => [k, Math.round(v)])),
    },
  };
  writeFileSync(manifestOut, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(manifest.statistics, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
