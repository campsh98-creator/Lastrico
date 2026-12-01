#!/usr/bin/env python3
"""
Extract Milan & Metropolitan Area drivable/cyclable OSM ways from Geofabrik Nord-Ovest PBF.

Outputs:
  1. Local NDJSON cache (outside Git): <cache>/milan-metro-ways.ndjson
  2. Provenance & aggregate statistics manifest (in Git): data/sources/milan-geofabrik-metro.manifest.json

License / Attribution:
  Source: OpenStreetMap contributors via Geofabrik (nord-ovest-latest.osm.pbf), ODbL 1.0.
  Never guesses surface=asphalt for untagged roads: untagged ways remain genuinely unknown.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import osmium

MILAN_METRO_BOUNDS = {
    "west": 8.95,
    "south": 45.30,
    "east": 9.45,
    "north": 45.65,
}

EXACT_TAG_KEYS = {
    "highway",
    "name",
    "surface",
    "surface_bike",
    "smoothness",
    "tracktype",
    "area",
    "junction",
    "oneway",
    "access",
    "vehicle",
    "motor_vehicle",
    "motorcar",
    "motorcycle",
    "bicycle",
    "foot",
    "layer",
    "bridge",
    "tunnel",
    "service",
    "railway",
    "embedded_rails",
    "railway:tram",
    "tram",
    "oneway:tram",
    "lanes:tram",
    "public_transport",
    "platform",
    "ramp:bicycle",
    "maxspeed",
}

SKIP_HIGHWAYS = {
    "proposed",
    "construction",
    "abandoned",
    "razed",
    "disused",
    "corridor",
    "elevator",
    "bus_guideway",
    "raceway",
    "bridleway",
    "via_ferrata",
}


def should_keep_tag(key: str) -> bool:
    if key in EXACT_TAG_KEYS:
        return True
    if key.startswith(("cycleway", "footway", "oneway:", "tram:", "lanes:tram:")):
        return True
    if ":conditional" in key or ":forward" in key or ":backward" in key:
        return True
    return False


def haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    lat_mid = math.radians((lat1 + lat2) * 0.5)
    dx = (lon2 - lon1) * 111_320.0 * math.cos(lat_mid)
    dy = (lat2 - lat1) * 110_540.0
    return math.hypot(dx, dy)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def extract(pbf_path: Path, out_ndjson: Path, manifest_path: Path, bounds: dict[str, float]) -> dict:
    t0 = time.perf_counter()
    out_ndjson.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.parent.mkdir(parents=True, exist_ok=True)

    west, south, east, north = bounds["west"], bounds["south"], bounds["east"], bounds["north"]

    way_count = 0
    total_km = 0.0
    surface_tagged_km = 0.0
    conditional_ways = 0
    by_highway_km: dict[str, dict[str, float]] = defaultdict(lambda: {"total_km": 0.0, "tagged_km": 0.0, "ways": 0})
    surface_values_km: dict[str, float] = defaultdict(float)

    fp = (
        osmium.FileProcessor(str(pbf_path))
        .with_locations("flex_mem")
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
        .with_filter(osmium.filter.KeyFilter("highway"))
    )

    with out_ndjson.open("w", encoding="utf-8", newline="\n") as out:
        for way in fp:
            tags = {k: v for k, v in way.tags if should_keep_tag(k)}
            hw = tags.get("highway", "").strip().lower()
            if not hw or hw in SKIP_HIGHWAYS or tags.get("area") == "yes":
                continue

            coords: list[list[float]] = []
            in_bounds = False
            for node in way.nodes:
                if not node.location.valid():
                    continue
                lon = round(node.location.lon, 6)
                lat = round(node.location.lat, 6)
                coords.append([lon, lat])
                if west <= lon <= east and south <= lat <= north:
                    in_bounds = True

            if not in_bounds or len(coords) < 2:
                continue

            length_m = 0.0
            for i in range(1, len(coords)):
                length_m += haversine_m(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
            if length_m <= 0:
                continue

            way_count += 1
            km = length_m / 1000.0
            total_km += km
            by_highway_km[hw]["total_km"] += km
            by_highway_km[hw]["ways"] += 1

            raw_surface = (tags.get("surface") or tags.get("surface_bike") or "").strip().lower()
            if raw_surface:
                surface_tagged_km += km
                by_highway_km[hw]["tagged_km"] += km
                surface_values_km[raw_surface] += km

            if any(":conditional" in k for k in tags):
                conditional_ways += 1

            ts = way.timestamp.isoformat() if way.timestamp else None
            record = {
                "id": way.id,
                "version": way.version,
                "timestamp": ts,
                "tags": tags,
                "coordinates": coords,
            }
            out.write(json.dumps(record, separators=(",", ":")) + "\n")

    elapsed = round(time.perf_counter() - t0, 2)
    pbf_stat = pbf_path.stat()
    pbf_sha = sha256_file(pbf_path)

    manifest = {
        "schemaVersion": "1.0.0",
        "dataset": "geofabrik-nord-ovest-milan-metro",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "source": {
            "provider": "Geofabrik",
            "url": "https://download.geofabrik.de/europe/italy/nord-ovest-latest.osm.pbf",
            "attribution": "© OpenStreetMap contributors, Geofabrik",
            "license": "ODbL 1.0",
            "pbfBytes": pbf_stat.st_size,
            "pbfSha256": pbf_sha,
            "pbfModifiedUtc": datetime.fromtimestamp(pbf_stat.st_mtime, tz=timezone.utc).isoformat(),
        },
        "bounds": bounds,
        "extraction": {
            "tool": f"pyosmium",
            "elapsedSeconds": elapsed,
            "waysExtracted": way_count,
            "conditionalAccessWays": conditional_ways,
            "totalKm": round(total_km, 2),
            "surfaceTaggedKm": round(surface_tagged_km, 2),
            "untaggedUnknownKm": round(total_km - surface_tagged_km, 2),
            "taggedCoveragePercent": round((surface_tagged_km / total_km) * 100.0, 2) if total_km else 0.0,
        },
        "highwayBreakdown": {
            hw: {
                "ways": int(stats["ways"]),
                "totalKm": round(stats["total_km"], 2),
                "taggedKm": round(stats["tagged_km"], 2),
                "taggedPercent": round((stats["tagged_km"] / stats["total_km"]) * 100.0, 1) if stats["total_km"] else 0.0,
            }
            for hw, stats in sorted(by_highway_km.items(), key=lambda kv: -kv[1]["total_km"])
        },
        "topSurfaceTagsKm": {
            k: round(v, 2)
            for k, v in sorted(surface_values_km.items(), key=lambda kv: -kv[1])[:25]
        },
    }

    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    default_cache = Path(os.environ.get("LOCALAPPDATA", "/tmp")) / "lastrico-cache" / "geofabrik"
    parser = argparse.ArgumentParser(description="Extract Milan Metro OSM ways from Geofabrik PBF using PyOsmium.")
    parser.add_argument("--pbf", type=Path, default=default_cache / "nord-ovest-latest.osm.pbf")
    parser.add_argument("--out", type=Path, default=default_cache / "milan-metro-ways.ndjson")
    parser.add_argument("--manifest", type=Path, default=Path("data/sources/milan-geofabrik-metro.manifest.json"))
    args = parser.parse_args()

    manifest = extract(args.pbf, args.out, args.manifest, MILAN_METRO_BOUNDS)
    print(json.dumps(manifest["extraction"], indent=2))


if __name__ == "__main__":
    main()
