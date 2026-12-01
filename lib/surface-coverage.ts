import { distanceMeters } from "./navigation-fix-processor.ts";

type Box = { west: number; south: number; east: number; north: number };

/**
 * The box beyond which the Milan road tiles hold nothing at all (their manifest's bounds), much smaller than the area
 * the app navigates in. Inside it some roads still have no data, so this never overstates what is outside.
 */
export const SURFACE_DATA_BOUNDS: Record<string, Box> = {
  milan: { west: 9.1203, south: 45.4135, east: 9.2553, north: 45.511 },
};

export const MILAN_METRO_COVERAGE_BOUNDS: Box = {
  west: 8.95,
  south: 45.30,
  east: 9.45,
  north: 45.65,
};

const SAMPLE_METERS = 25;

/** Metres of a route that lie outside the surface data. Those metres are unverified, never smooth. */
export function metersOutsideSurfaceData(
  coordinates: [number, number][],
  areaId: string,
  expandedCoverage = false,
): number {
  const box = areaId === "milan" && expandedCoverage ? MILAN_METRO_COVERAGE_BOUNDS : SURFACE_DATA_BOUNDS[areaId];
  if (!box) return 0;
  let outside = 0;
  for (let index = 1; index < coordinates.length; index += 1) {
    const [a, b] = [coordinates[index - 1], coordinates[index]];
    const length = distanceMeters(a, b);
    const samples = Math.max(1, Math.ceil(length / SAMPLE_METERS));
    for (let sample = 0; sample < samples; sample += 1) {
      const ratio = (sample + 0.5) / samples;
      const lon = a[0] + (b[0] - a[0]) * ratio;
      const lat = a[1] + (b[1] - a[1]) * ratio;
      if (lon < box.west || lon > box.east || lat < box.south || lat > box.north) outside += length / samples;
    }
  }
  return Math.round(outside);
}
