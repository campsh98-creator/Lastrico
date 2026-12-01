#!/usr/bin/env python3
"""
Phase 4.43 — SurfaceAI + StreetSurfaceVis Evaluation on Representative Milan Road Segments.

- Trains & calibrates the predeclared `texture_hgb` model from `experiments/surface-vision/surfvis/`
  on StreetSurfaceVis V1.0 (CC BY-SA 4.0, Zenodo DOI 10.5281/zenodo.11449977).
- Queries free, token-free street-level imagery APIs (Panoramax STAC + KartaView v2.0, CC BY-SA 4.0)
  on representative public Milan OSM segments (ground-truth sett/paving_stones/asphalt + untagged unknown).
- Checks MAPILLARY_ACCESS_TOKEN honestly without bypassing auth.
- NEVER stores raw imagery, URLs, or unlicensed model weights in Git or D1.
- Outputs:
  * outputs/phase443-ai-evaluation.json (aggregate metrics, confusion matrix, error analysis)
  * data/evidence/milan-ai-surface-predictions.json (metadata-only probable/unknown predictions, never 'verified')
  * <cache>/d1-export/milan-predictions-001.sql (SQL statements for D1 `road_surface_predictions`)
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import math
import os
import random
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
import zipfile

import numpy as np
import truststore

truststore.inject_into_ssl()
import requests  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "experiments" / "surface-vision"))

from surfvis import CLASSES, PAVE_CLASS, WORK_SIZE  # noqa: E402
from surfvis import features as F  # noqa: E402
from surfvis import metrics as M  # noqa: E402
from surfvis import models as MD  # noqa: E402
from surfvis import pipeline as P  # noqa: E402
from surfvis import splits as S  # noqa: E402
from surfvis.data import (  # noqa: E402
    STREETSURFACEVIS_FILES,
    load_streetsurfacevis,
    verify_file,
    zenodo_url,
)
from surfvis.imageio import load_focal_rgb  # noqa: E402


MODEL_VERSION = "surfvis-texture_hgb-s256-v1"
DATASET_SOURCE = "StreetSurfaceVis v1.0 (DOI 10.5281/zenodo.11449977, CC BY-SA 4.0)"


def haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    lat_mid = math.radians((lat1 + lat2) * 0.5)
    return math.hypot((lon2 - lon1) * 111_320.0 * math.cos(lat_mid), (lat2 - lat1) * 110_540.0)


def bearing_deg(a: list[float], b: list[float]) -> float:
    lat1, lat2 = math.radians(a[1]), math.radians(b[1])
    dlon = math.radians(b[0] - a[0])
    y = math.sin(dlon) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def angle_diff_deg(a: float, b: float) -> float:
    return abs(((a - b + 180.0) % 360.0) - 180.0)


def way_midpoint_and_bearing(coords: list[list[float]]) -> tuple[list[float], float]:
    mid_idx = max(1, len(coords) // 2)
    a, b = coords[mid_idx - 1], coords[mid_idx]
    return [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5], bearing_deg(a, b)


def download_streetsurfacevis(data_dir: Path, variant: str) -> tuple[Path, Path]:
    data_dir.mkdir(parents=True, exist_ok=True)
    paths: dict[str, Path] = {}
    for key in ("csv", variant):
        spec = STREETSURFACEVIS_FILES[key]
        dest = data_dir / spec["name"]
        if dest.exists():
            verify_file(dest, spec["size"], spec["md5"])
            paths[key] = dest
            continue
        part = dest.with_suffix(dest.suffix + ".part")
        with requests.get(zenodo_url(spec["name"]), stream=True, timeout=60, headers={"User-Agent": "lastrico-phase443"}) as resp:
            resp.raise_for_status()
            with part.open("wb") as fh:
                for chunk in resp.iter_content(chunk_size=1 << 20):
                    if chunk:
                        fh.write(chunk)
        verify_file(part, spec["size"], spec["md5"])
        part.replace(dest)
        paths[key] = dest
    return paths["csv"], paths[variant]


def _extract_one_worker(raw_bytes: bytes):
    try:
        rgb = load_focal_rgb(raw_bytes, WORK_SIZE)
        vec, _, _ = F.extract(rgb)
        return True, vec
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"[:300]


def load_or_extract_parallel(records, cache_path: Path, zip_path: Path):
    from surfvis import FEATURE_VERSION
    key = hashlib.sha256(("|".join(r.image_id for r in records) + FEATURE_VERSION + str(WORK_SIZE)).encode()).hexdigest()
    names, cmask = F.feature_names()
    if cache_path.exists():
        z = np.load(cache_path, allow_pickle=False)
        if str(z["key"]) == key:
            return (
                z["X"], [str(x) for x in z["names"]], z["colour_mask"], z["ok"],
                [{"image_id": a, "error": b} for a, b in zip(z["fail_ids"].tolist(), z["fail_err"].tolist())],
                0.0, True,
            )

    t0 = time.perf_counter()
    rows, ok, failures = [], [], []
    workers = max(2, min(12, os.cpu_count() or 4))

    def raw_iter():
        with zipfile.ZipFile(zip_path) as zf:
            for rec in records:
                _, member = rec.source
                yield zf.read(member)

    with ProcessPoolExecutor(max_workers=workers) as pool:
        for i, (success, payload) in enumerate(pool.map(_extract_one_worker, raw_iter(), chunksize=64)):
            if success:
                rows.append(payload)
                ok.append(i)
            else:
                failures.append({"image_id": records[i].image_id, "error": payload})

    X = np.vstack(rows) if rows else np.zeros((0, len(names)))
    secs = time.perf_counter() - t0
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        cache_path, key=key, X=X, names=np.asarray(names), colour_mask=cmask,
        ok=np.asarray(ok, dtype=np.int64),
        fail_ids=np.asarray([f["image_id"] for f in failures], dtype=str),
        fail_err=np.asarray([f["error"] for f in failures], dtype=str),
    )
    return X, names, cmask, np.asarray(ok, dtype=np.int64), failures, secs, False


def train_streetsurfacevis_model(data_dir: Path, variant: str) -> tuple[dict, dict]:
    csv_path, zip_path = download_streetsurfacevis(data_dir, variant)
    records, load_info = load_streetsurfacevis(csv_path, zip_path)
    cache_file = data_dir / f"features-s{variant}-fv1.npz"
    X, names, cmask, ok, failures, feat_secs, from_cache = load_or_extract_parallel(records, cache_file, zip_path)
    records = [records[i] for i in ok]
    cfg = P.DEFAULT_CONFIG
    y = np.asarray([CLASSES.index(r.label) for r in records], dtype=np.int64)
    lat = np.asarray([r.lat for r in records])
    lon = np.asarray([r.lon for r in records])
    is_test = np.asarray([r.is_test for r in records], dtype=bool)
    ids = [r.image_id for r in records]
    contrib = [r.contributor for r in records]

    split = S.geographic_split(
        lat, lon, y, is_test,
        cell_deg=cfg["cell_deg"], cal_fraction=cfg["cal_fraction"],
        min_per_class=cfg["min_per_class"], buffer_km=cfg["buffer_km"], salt=cfg["salt"],
    )
    leak = S.leakage_report(split, lat, lon, ids, contrib)
    tr, ca, te = split["train"], split["calibration"], split["test"]
    model = MD.fit_and_calibrate(MD.PRIMARY_MODEL, X[tr], y[tr], X[ca], y[ca], cmask, seed=cfg["seed"])

    p_te = MD.predict(model, X[te], len(CLASSES))
    report_te = M.multiclass_report(p_te, y[te], CLASSES, abstain_threshold=0.70)
    k_sett = CLASSES.index(PAVE_CLASS)
    pred_te = p_te.argmax(axis=1)
    cm_b = M.confusion_matrix((y[te] == k_sett).astype(int), (pred_te == k_sett).astype(int), 2)
    tn, fp, fn, tp = (int(v) for v in cm_b.ravel())

    ssv_metrics = {
        "variant": variant,
        "loadInfo": load_info,
        "featureFailures": len(failures),
        "featuresFromCache": from_cache,
        "featureSeconds": round(feat_secs, 2),
        "splitSummary": split["summary"],
        "leakageZero": leak["image_level_leakage_total"] == 0 and leak["cell_level_leakage_total"] == 0,
        "testMetrics": {
            "accuracy": round(report_te["accuracy"], 4),
            "macroF1": round(report_te["macro_f1"], 4),
            "brier": round(report_te["brier_multiclass"], 4),
            "eceTopLabel": round(report_te["ece_top_label"], 4),
            "abstainAt070": report_te.get("abstention"),
            "settPrecision": round(tp / (tp + fp), 4) if (tp + fp) else 0.0,
            "settRecall": round(tp / (tp + fn), 4) if (tp + fn) else 0.0,
            "settPrecisionWilson95": [round(x, 4) if x is not None else None for x in M.wilson_interval(tp, tp + fp)],
            "settRecallWilson95": [round(x, 4) if x is not None else None for x in M.wilson_interval(tp, tp + fn)],
            "settSupport": tp + fn,
        },
    }
    return model, ssv_metrics


def select_milan_sample_ways(ndjson_path: Path, max_per_group: int = 25, seed: int = 443) -> tuple[list[dict], list[dict]]:
    rng = random.Random(seed)
    gt_buckets: dict[str, list[dict]] = defaultdict(list)
    unknown_candidates: list[dict] = []

    with ndjson_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            way = json.loads(line)
            tags = way.get("tags", {})
            hw = tags.get("highway", "")
            if hw not in {"primary", "secondary", "tertiary", "residential", "unclassified", "living_street", "trunk"}:
                continue
            coords = way.get("coordinates", [])
            if len(coords) < 2:
                continue
            mid, brg = way_midpoint_and_bearing(coords)
            # Focus imagery sampling within urban/inner-metro Milan (where open street-level photos concentrate)
            if not (9.10 <= mid[0] <= 9.28 and 45.40 <= mid[1] <= 45.53):
                continue

            surf = (tags.get("surface") or "").strip().lower()
            entry = {
                "osm_way_id": way["id"],
                "highway": hw,
                "name": tags.get("name"),
                "coordinates": [coords[0], coords[-1]],
                "midpoint": mid,
                "bearing": brg,
                "osm_surface": surf or None,
            }
            if surf in {"sett", "cobblestone:flattened", "cobblestone", "milanese_paving"}:
                entry["gt_class"] = "sett"
                gt_buckets["sett"].append(entry)
            elif surf in {"paving_stones", "paving_stones:lanes"}:
                entry["gt_class"] = "paving_stones"
                gt_buckets["paving_stones"].append(entry)
            elif surf in {"asphalt", "concrete"}:
                entry["gt_class"] = "asphalt"
                gt_buckets["asphalt"].append(entry)
            elif not surf and not tags.get("surface_bike"):
                unknown_candidates.append(entry)

    gt_sample: list[dict] = []
    for cls in ("sett", "paving_stones", "asphalt"):
        pool = gt_buckets[cls]
        rng.shuffle(pool)
        gt_sample.extend(pool[:max_per_group])

    rng.shuffle(unknown_candidates)
    unknown_sample = unknown_candidates[: max_per_group * 2]
    return gt_sample, unknown_sample


def query_panoramax(session: requests.Session, lon: float, lat: float, way_bearing: float) -> list[dict]:
    pad_lon = 0.00045
    pad_lat = 0.00032
    bbox = f"{lon - pad_lon:.5f},{lat - pad_lat:.5f},{lon + pad_lon:.5f},{lat + pad_lat:.5f}"
    r = session.get(f"https://api.panoramax.xyz/api/search?bbox={bbox}&limit=12", timeout=12)
    if r.status_code != 200:
        return []
    out = []
    for feat in r.json().get("features", []):
        props = feat.get("properties", {})
        coords = feat.get("geometry", {}).get("coordinates", [])
        if len(coords) < 2:
            continue
        dist = haversine_m(lon, lat, coords[0], coords[1])
        if dist > 28.0:
            continue
        az = props.get("view:azimuth")
        if az is not None:
            diff = angle_diff_deg(float(az), way_bearing)
            if diff > 50.0 and angle_diff_deg(float(az), (way_bearing + 180.0) % 360.0) > 50.0:
                continue
        url = (feat.get("assets", {}).get("sd") or feat.get("assets", {}).get("thumb") or {}).get("href")
        if not url:
            continue
        out.append({
            "source": "panoramax",
            "license": "CC BY-SA 4.0",
            "id": str(feat.get("id", "")),
            "url": url,
            "captured_at": props.get("datetime"),
            "distance_m": dist,
        })
    out.sort(key=lambda x: x["distance_m"])
    return out[:3]


def query_kartaview(session: requests.Session, lon: float, lat: float, way_bearing: float) -> list[dict]:
    url = f"https://api.kartaview.org/2.0/photo/?lat={lat:.6f}&lng={lon:.6f}&radius=35&join=sequence&itemsPerPage=15&page=1"
    r = session.get(url, timeout=12)
    if r.status_code != 200:
        return []
    data = (r.json().get("result") or {}).get("data") or []
    out = []
    for p in data:
        try:
            plat, plng = float(p["lat"]), float(p["lng"])
            dist = haversine_m(lon, lat, plng, plat)
            if dist > 28.0:
                continue
            hdg = p.get("heading")
            if hdg is not None:
                diff = angle_diff_deg(float(hdg), way_bearing)
                if diff > 50.0 and angle_diff_deg(float(hdg), (way_bearing + 180.0) % 360.0) > 50.0:
                    continue
            img_url = p.get("fileurlProc") or p.get("fileurlLTh") or p.get("fileurlTh")
            if not img_url:
                continue
            out.append({
                "source": "kartaview",
                "license": "CC BY-SA 4.0",
                "id": str(p.get("id", "")),
                "url": img_url,
                "captured_at": p.get("shotDate") or p.get("dateAdded"),
                "distance_m": dist,
            })
        except Exception:
            continue
    out.sort(key=lambda x: x["distance_m"])
    return out[:3]


def classify_segment_imagery(
    session: requests.Session,
    model: dict,
    seg: dict,
    min_sleep: float = 0.25,
) -> dict | None:
    mid_lon, mid_lat = seg["midpoint"]
    brg = seg["bearing"]

    candidates = query_panoramax(session, mid_lon, mid_lat, brg)
    time.sleep(min_sleep)
    if not candidates:
        candidates = query_kartaview(session, mid_lon, mid_lat, brg)
        time.sleep(min_sleep)
    if not candidates:
        return None

    probs = []
    sources_used = set()
    latest_ts = None
    for cand in candidates:
        try:
            resp = session.get(cand["url"], timeout=15)
            if resp.status_code != 200 or not resp.content:
                continue
            rgb = load_focal_rgb(resp.content, WORK_SIZE)
            vec, _, _ = F.extract(rgb)
            p = MD.predict(model, vec.reshape(1, -1), len(CLASSES))[0]
            probs.append(p)
            sources_used.add(cand["source"])
            ts = cand.get("captured_at")
            if ts and (latest_ts is None or str(ts) > str(latest_ts)):
                latest_ts = str(ts)
            del resp, rgb
        except Exception:
            continue
        time.sleep(min_sleep)

    if not probs:
        return None

    mean_prob = np.mean(np.vstack(probs), axis=0)
    top_idx = int(np.argmax(mean_prob))
    pred_class = CLASSES[top_idx]
    confidence = float(mean_prob[top_idx])

    return {
        "osm_way_id": seg["osm_way_id"],
        "gt_class": seg.get("gt_class"),
        "highway": seg["highway"],
        "coordinates": seg["coordinates"],
        "midpoint": seg["midpoint"],
        "predicted_class": pred_class,
        "confidence": round(confidence, 4),
        "probs": {CLASSES[i]: round(float(mean_prob[i]), 4) for i in range(len(CLASSES))},
        "image_count": len(probs),
        "imagery_source": "+".join(sorted(sources_used)),
        "imagery_license": "CC BY-SA 4.0",
        "observed_at": latest_ts,
    }


def sql_lit(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def main() -> None:
    default_cache = Path(os.environ.get("LOCALAPPDATA", "/tmp")) / "lastrico-cache"
    parser = argparse.ArgumentParser()
    parser.add_argument("--variant", default="256", choices=["256", "1024"])
    parser.add_argument("--ndjson", type=Path, default=default_cache / "geofabrik" / "milan-metro-ways.ndjson")
    parser.add_argument("--ssv-dir", type=Path, default=default_cache / "street-surface-vis")
    parser.add_argument("--export-sql", type=Path, default=default_cache / "d1-export" / "milan-predictions-001.sql")
    parser.add_argument("--eval-out", type=Path, default=REPO_ROOT / "outputs" / "phase443-ai-evaluation.json")
    parser.add_argument("--pred-out", type=Path, default=REPO_ROOT / "data" / "evidence" / "milan-ai-surface-predictions.json")
    parser.add_argument("--max-per-group", type=int, default=35)
    args = parser.parse_args()

    t0 = time.perf_counter()
    mapillary_token_present = bool(os.environ.get("MAPILLARY_ACCESS_TOKEN"))
    model, ssv_metrics = train_streetsurfacevis_model(args.ssv_dir, args.variant)

    gt_sample, unknown_sample = select_milan_sample_ways(args.ndjson, max_per_group=args.max_per_group)
    session = requests.Session()
    session.headers.update({"User-Agent": "lastrico-phase443-research/1.0 (https://github.com/campsh98-creator/Lastrico)"})

    gt_results = []
    cache_dir = args.ssv_dir / "way_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    for seg in gt_sample:
        cf = cache_dir / f"gt_{seg['osm_way_id']}.json"
        if cf.exists():
            res = json.loads(cf.read_text(encoding="utf-8"))
        else:
            res = classify_segment_imagery(session, model, seg)
            cf.write_text(json.dumps(res) if res else "null", encoding="utf-8")
        if res:
            gt_results.append(res)

    unknown_results = []
    for seg in unknown_sample:
        cf = cache_dir / f"unk_{seg['osm_way_id']}.json"
        if cf.exists():
            res = json.loads(cf.read_text(encoding="utf-8"))
        else:
            res = classify_segment_imagery(session, model, seg)
            cf.write_text(json.dumps(res) if res else "null", encoding="utf-8")
        if res:
            unknown_results.append(res)

    # Evaluate Milan ground-truth accuracy / precision / recall / ECE / abstention
    eval_classes = ["asphalt", "paving_stones", "sett"]
    y_true = [CLASSES.index(r["gt_class"]) for r in gt_results]
    p_mat = np.asarray([[r["probs"][c] for c in CLASSES] for r in gt_results]) if gt_results else np.zeros((0, len(CLASSES)))

    gt_eval = {"segmentsQueried": len(gt_sample), "segmentsWithImagery": len(gt_results)}
    if gt_results:
        y_arr = np.asarray(y_true, dtype=np.int64)
        pred_arr = p_mat.argmax(axis=1)
        conf_arr = p_mat.max(axis=1)
        acc = float(np.mean(pred_arr == y_arr))
        per_class = {}
        for cls in eval_classes:
            k = CLASSES.index(cls)
            tp = int(np.sum((y_arr == k) & (pred_arr == k)))
            fp = int(np.sum((y_arr != k) & (pred_arr == k)))
            fn = int(np.sum((y_arr == k) & (pred_arr != k)))
            prec = tp / (tp + fp) if (tp + fp) else 0.0
            rec = tp / (tp + fn) if (tp + fn) else 0.0
            per_class[cls] = {
                "support": tp + fn,
                "predicted": tp + fp,
                "tp": tp,
                "fp": fp,
                "fn": fn,
                "precision": round(prec, 4),
                "recall": round(rec, 4),
                "precisionWilson95": [round(x, 4) if x is not None else None for x in M.wilson_interval(tp, tp + fp)],
                "recallWilson95": [round(x, 4) if x is not None else None for x in M.wilson_interval(tp, tp + fn)],
            }
        accepted_mask = conf_arr >= 0.75
        gt_eval.update({
            "totalImagesEvaluated": sum(r["image_count"] for r in gt_results),
            "accuracyArgmax": round(acc, 4),
            "acceptedAt075Share": round(float(np.mean(accepted_mask)), 4),
            "acceptedAt075Accuracy": round(float(np.mean(pred_arr[accepted_mask] == y_arr[accepted_mask])), 4) if accepted_mask.any() else None,
            "perClass": per_class,
            "errorCases": [
                {
                    "osmWayId": r["osm_way_id"],
                    "gtClass": r["gt_class"],
                    "predictedClass": r["predicted_class"],
                    "confidence": r["confidence"],
                    "highway": r["highway"],
                    "imagerySource": r["imagery_source"],
                }
                for r in gt_results if r["predicted_class"] != r["gt_class"]
            ][:20],
        })

    # Convert unknown-segment classifications into metadata-only D1 predictions (never 'verified'!)
    ingested_at = datetime.now(timezone.utc).isoformat()
    pred_records = []
    probable_count = 0
    abstained_count = 0
    for r in unknown_results:
        cls = r["predicted_class"]
        conf = r["confidence"]
        # Conservative thresholds: rough probable >= 0.75, smooth probable >= 0.80, otherwise abstained ('unknown')
        is_probable_rough = cls == "sett" and conf >= 0.75
        is_probable_smooth = cls == "asphalt" and conf >= 0.80
        if is_probable_rough or is_probable_smooth:
            status = "probable"
            material = cls
            probable_count += 1
        else:
            status = "unknown"
            material = None
            abstained_count += 1

        mid_lon, mid_lat = r["midpoint"]
        tile_key = f"{math.floor(mid_lon * 100)}_{math.floor(mid_lat * 100)}"
        coords = r["coordinates"]
        pred_id = f"ai:p443:{r['osm_way_id']}"
        pred_records.append({
            "id": pred_id,
            "area": "milan",
            "tileKey": tile_key,
            "osmWayId": r["osm_way_id"],
            "segmentHash": None,
            "coordinates": coords,
            "material": material,
            "verificationStatus": status,
            "confidence": conf,
            "source": f"ai:{r['imagery_source']}:{MODEL_VERSION}",
            "modelVersion": MODEL_VERSION,
            "imageryLicense": "CC BY-SA 4.0 (Panoramax/KartaView + StreetSurfaceVis)",
            "imageCount": r["image_count"],
            "observedAt": r["observed_at"],
            "ingestedAt": ingested_at,
        })

    args.pred_out.parent.mkdir(parents=True, exist_ok=True)
    args.pred_out.write_text(json.dumps(pred_records, indent=2) + "\n", encoding="utf-8")

    args.export_sql.parent.mkdir(parents=True, exist_ok=True)
    sql_lines = []
    for p in pred_records:
        sql_lines.append(
            "INSERT INTO road_surface_predictions "
            "(id, area, tile_key, osm_way_id, segment_hash, start_lng, start_lat, end_lng, end_lat, material, verification_status, confidence, source, model_version, imagery_license, image_count, observed_at, ingested_at) "
            f"VALUES ({sql_lit(p['id'])}, {sql_lit(p['area'])}, {sql_lit(p['tileKey'])}, {sql_lit(p['osmWayId'])}, {sql_lit(p['segmentHash'])}, "
            f"{p['coordinates'][0][0]}, {p['coordinates'][0][1]}, {p['coordinates'][1][0]}, {p['coordinates'][1][1]}, "
            f"{sql_lit(p['material'])}, {sql_lit(p['verificationStatus'])}, {p['confidence']}, {sql_lit(p['source'])}, "
            f"{sql_lit(p['modelVersion'])}, {sql_lit(p['imageryLicense'])}, {p['imageCount']}, {sql_lit(p['observedAt'])}, {sql_lit(p['ingestedAt'])}) "
            "ON CONFLICT(id) DO UPDATE SET material=excluded.material, verification_status=excluded.verification_status, "
            "confidence=excluded.confidence, source=excluded.source, image_count=excluded.image_count, observed_at=excluded.observed_at, ingested_at=excluded.ingested_at;"
        )
    args.export_sql.write_text("\n".join(sql_lines) + ("\n" if sql_lines else ""), encoding="utf-8")

    evaluation = {
        "schemaVersion": "1.0.0",
        "generatedAt": ingested_at,
        "elapsedSeconds": round(time.perf_counter() - t0, 2),
        "model": {
            "version": MODEL_VERSION,
            "architecture": "Calibrated HistGradientBoostingClassifier (156 GLCM/LBP/Sobel/FFT/Colour features)",
            "trainingDataset": DATASET_SOURCE,
            "surfaceAiWeightsUsed": False,
            "surfaceAiWeightsReason": "SurfaceAI/models-moved has no declared license; trained cleanly from CC BY-SA 4.0 StreetSurfaceVis using repo surfvis pipeline.",
        },
        "imagerySources": {
            "panoramax": "https://api.panoramax.xyz (CC BY-SA 4.0, token-free)",
            "kartaview": "https://api.kartaview.org (CC BY-SA 4.0, token-free)",
            "mapillary": "available" if mapillary_token_present else "token_required_not_present (Graph API v4 requires developer token; not bypassed)",
            "rawImageryStored": False,
        },
        "streetSurfaceVisHeldOut": ssv_metrics,
        "milanGroundTruthEvaluation": gt_eval,
        "milanUnknownSegmentsInference": {
            "unknownWaysQueried": len(unknown_sample),
            "unknownWaysWithImagery": len(unknown_results),
            "probableAssigned": probable_count,
            "abstainedRemainingUnknown": abstained_count,
            "probableRoughAssigned": sum(1 for p in pred_records if p["verificationStatus"] == "probable" and p["material"] == "sett"),
            "probableSmoothAssigned": sum(1 for p in pred_records if p["verificationStatus"] == "probable" and p["material"] == "asphalt"),
        },
    }
    args.eval_out.parent.mkdir(parents=True, exist_ok=True)
    args.eval_out.write_text(json.dumps(evaluation, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "ssvTestAccuracy": ssv_metrics["testMetrics"]["accuracy"],
        "ssvSettPrecision": ssv_metrics["testMetrics"]["settPrecision"],
        "milanGtWithImagery": gt_eval["segmentsWithImagery"],
        "milanGtAccuracy": gt_eval.get("accuracyArgmax"),
        "milanUnknownProbable": probable_count,
        "milanUnknownAbstained": abstained_count,
    }, indent=2))


if __name__ == "__main__":
    main()
