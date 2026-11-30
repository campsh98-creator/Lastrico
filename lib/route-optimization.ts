import type { EngineRoute } from "./routing-providers";
import type { TransportMode } from "./routing-types";
import { routeFitsExtraMinutes } from "./route-time-budget.ts";

export type OptimizationCandidate = {
  route: EngineRoute;
  paveMeters?: number;
  riskMeters: number;
  surfaceScore: {
    paveMeters?: number;
    smoothSurfaceMeters?: number;
    smoothMeters?: number;
    unknownMeters: number;
    totalMeters: number;
    confirmedRestrictionMeters?: number;
    blockingRestrictionMeters?: number;
    /** Confirmed stone (sett, cobblestone) only; probable paving_stones excluded. */
    confirmedMeters?: number;
    /** Probable stone (paving_stones) only. */
    probableMeters?: number;
  };
};

/**
 * An anti-pavé alternative may not add confirmed stone to reduce probable paving_stones or
 * unpaved risk: that swaps known stone for uncertain evidence (Phase 4.25 benchmark: 7 of the
 * selected Milan alternatives did this, up to +326 m). The tolerance covers rounding and junction
 * sampling differences between two routes on the same street.
 */
export const CONFIRMED_PAVE_INCREASE_TOLERANCE_METERS = 10;
/**
 * Phase 4.31 decision review: a small increase of confirmed stone is accepted when it removes far
 * more probable stone, so overall discomfort drops (Milan benchmark: Moscova → Crocetta by car,
 * +24 m confirmed for −388 m probable, −19% weighted discomfort, was excluded at every avoidance
 * level). At most 10% of the probable stone removed and never more than 50 m, so the large swaps
 * the rule was written against (up to +326 m) stay excluded.
 */
export const CONFIRMED_PAVE_SWAP_SHARE = 0.1;
export const CONFIRMED_PAVE_SWAP_MAX_METERS = 50;
/**
 * Phase 4.37: seconds a U-turn maneuver costs when comparing routes. Milan only (the policy field
 * is absent elsewhere). A penalty, never a rejection: Phase 4.36 measured that rejecting every
 * U-turn candidate loses 12% of the avoided stone, while 60 s changes only 3 of 298 picks.
 */
export const U_TURN_PENALTY_SECONDS = 60;

export function uTurnCount(route: EngineRoute): number {
  return (route.instructions ?? []).filter((instruction) => instruction.direction === "uturn").length;
}

/**
 * Phase 4.37: whether `candidate` adds confirmed stone to `reference` beyond the tolerance the selection uses
 * (a small increase is accepted when it removes far more probable stone). Shared by the selection and by the
 * guard on penalised-search candidates, so the two cannot drift apart.
 */
export function addsConfirmedPave(candidate: OptimizationCandidate, reference: OptimizationCandidate): boolean {
  const confirmed = candidate.surfaceScore.confirmedMeters;
  const referenceConfirmed = reference.surfaceScore.confirmedMeters;
  if (confirmed === undefined || referenceConfirmed === undefined) return false;
  const probableRemoved = Math.max(0, (reference.surfaceScore.probableMeters ?? 0) - (candidate.surfaceScore.probableMeters ?? 0));
  const tolerance = Math.max(CONFIRMED_PAVE_INCREASE_TOLERANCE_METERS,
    Math.min(CONFIRMED_PAVE_SWAP_MAX_METERS, probableRemoved * CONFIRMED_PAVE_SWAP_SHARE));
  return confirmed > referenceConfirmed + tolerance;
}

export type OptimizationPolicy = {
  minimumPaveReduction: number;
  balancedPaveDivisor: number;
  /** Seconds added to a route's time per U-turn maneuver when comparing; 0 or absent: none. */
  uTurnPenaltySeconds?: number;
  limits: Record<"balanced" | "strong" | "maximum", { factor: number; seconds: number }>;
};

export function isLegalCandidate(candidate: OptimizationCandidate, mode: TransportMode) {
  const { route, surfaceScore } = candidate;
  const correctProfile = mode === "car"
    ? (route.provider === "valhalla-fossgis" && route.profile === "auto")
      || (route.provider === "osrm-public-fallback" && route.profile === "driving")
    : route.provider === "valhalla-fossgis" && route.profile === mode;
  // Provider profiles retain turn/access restrictions. Reject additional, unambiguous
  // local contradictions; missing OSM evidence is not proof of illegal travel.
  const restrictedMeters = surfaceScore.blockingRestrictionMeters ?? surfaceScore.confirmedRestrictionMeters ?? 0;
  return correctProfile && restrictedMeters === 0
    && Number.isFinite(route.duration) && route.duration >= 0
    && Number.isFinite(candidate.riskMeters) && candidate.riskMeters >= 0
    && Number.isFinite(surfaceScore.unknownMeters) && surfaceScore.unknownMeters >= 0;
}

function compare(a: OptimizationCandidate, b: OptimizationCandidate) {
  return a.route.duration - b.route.duration || a.riskMeters - b.riskMeters
    || a.surfaceScore.unknownMeters - b.surfaceScore.unknownMeters
    || JSON.stringify(a.route.coordinates).localeCompare(JSON.stringify(b.route.coordinates));
}

export function fastestLegalCandidate<T extends OptimizationCandidate>(candidates: T[], mode: TransportMode): T | undefined {
  return candidates.filter((candidate) => isLegalCandidate(candidate, mode)).sort(compare)[0];
}

export function paretoFrontier<T extends OptimizationCandidate>(candidates: T[]): T[] {
  const objectives = (candidate: T) => [candidate.route.duration, candidate.riskMeters, candidate.surfaceScore.unknownMeters];
  return candidates.filter((candidate) => {
    const values = objectives(candidate);
    return !candidates.some((other) => {
      const alternative = objectives(other);
      return alternative.every((value, i) => value <= values[i])
        && alternative.some((value, i) => value < values[i]);
    });
  }).sort(compare);
}

export function selectOptimizedRoute<T extends OptimizationCandidate>(
  candidates: T[], fast: T, mode: TransportMode, avoidance: "balanced" | "strong" | "maximum",
  maximumExtraMinutes: number | null, policy: OptimizationPolicy,
  equivalent: (a: EngineRoute, b: EngineRoute) => boolean,
): { safe: T; frontier: T[]; verdicts: Map<T, SelectionVerdict>; scores: Map<T, { burden: number; utility: number }> } {
  const limit = policy.limits[avoidance];
  const eligible = candidates.filter((candidate) => isLegalCandidate(candidate, mode)
    && (candidate === fast || !equivalent(candidate.route, fast.route))
    && candidate.route.duration <= fast.route.duration * limit.factor + limit.seconds
    && routeFitsExtraMinutes(candidate.route.duration, fast.route.duration, maximumExtraMinutes));
  const frontier = paretoFrontier(eligible);
  // Conservative burden, not a prediction: each added unknown metre can hide a
  // rough metre. A route cannot win merely by replacing known stone with missing data.
  // When a detour achieves stone reduction by genuinely increasing confirmed smooth road,
  // extra length through unmapped streets carries a bounded uncertainty penalty rather
  // than being equated 100% to confirmed cobblestone.
  const rawPave = (candidate: T) => candidate.paveMeters ?? candidate.surfaceScore.paveMeters ?? candidate.riskMeters;
  const rawSmooth = (candidate: T) => candidate.surfaceScore.smoothSurfaceMeters ?? candidate.surfaceScore.smoothMeters ?? 0;
  const fastPave = rawPave(fast);
  const fastSmooth = rawSmooth(fast);

  const burden = (candidate: T) => {
    const deltaUnk = Math.max(0, candidate.surfaceScore.unknownMeters - fast.surfaceScore.unknownMeters);
    if (deltaUnk === 0) return candidate.riskMeters;
    const paveSaved = Math.max(0, fastPave - rawPave(candidate));
    const smoothGained = Math.max(0, rawSmooth(candidate) - fastSmooth);
    const unbackedReduction = Math.max(0, paveSaved - smoothGained);
    const highRiskUnknown = Math.min(deltaUnk, unbackedReduction);
    const remainingUnknown = deltaUnk - highRiskUnknown;
    // Conservative safeguard: cap the discounted unknown meters at 1.25x the cobblestone saved.
    // Any excess unknown meters beyond 1.25x paveSaved are penalized at the full 1.0x rate.
    const discountedUnknownCap = paveSaved > 0 ? paveSaved * 1.25 : 0;
    const discountedUnknown = Math.min(remainingUnknown, discountedUnknownCap);
    const excessUnknown = remainingUnknown - discountedUnknown;
    return candidate.riskMeters + highRiskUnknown + discountedUnknown * 0.35 + excessUnknown * 1.0;
  };
  const secondsWeight = avoidance === "maximum" ? 0 : policy.balancedPaveDivisor / (avoidance === "balanced" ? 60 : 600);
  const uTurnSeconds = (candidate: T) => (policy.uTurnPenaltySeconds ?? 0) * uTurnCount(candidate.route);
  const utility = (candidate: T) => burden(candidate)
    + ((candidate.route.duration + uTurnSeconds(candidate)) - (fast.route.duration + uTurnSeconds(fast))) * secondsWeight;
  const addsConfirmed = (candidate: T) => addsConfirmedPave(candidate, fast);
  const reducing = frontier.filter((candidate) => !equivalent(candidate.route, fast.route)
    && !addsConfirmed(candidate)
    && rawPave(candidate) <= rawPave(fast)
    && candidate.riskMeters + policy.minimumPaveReduction <= fast.riskMeters
    && burden(candidate) + policy.minimumPaveReduction <= burden(fast));
  reducing.sort((a, b) => utility(a) - utility(b) || compare(a, b));
  // An explicit extra-time budget authorises that time cost. When the weighted
  // comfort/time utility would discard every improving route, retain the best
  // surface alternative within that hard budget rather than silently reverting
  // to fastest. Unknown-surface and legal-access safeguards above still apply.
  const utilityWinner = reducing.find((candidate) => utility(candidate) < utility(fast));
  const authorisedFallback = maximumExtraMinutes !== null
    ? [...reducing].sort((a, b) => burden(a) - burden(b) || compare(a, b))[0]
    : undefined;
  const safe = utilityWinner ?? authorisedFallback ?? fast;
  // Phase 4.31: the first rule that keeps each candidate from being offered, in the order the
  // selection applies them, so a missing alternative can be explained rather than guessed.
  const verdicts = new Map<T, SelectionVerdict>();
  for (const candidate of candidates) {
    verdicts.set(candidate, candidate === safe && safe !== fast ? "selected"
      : candidate === fast ? "fastest"
        : !isLegalCandidate(candidate, mode) ? "illegal"
          : equivalent(candidate.route, fast.route) ? "equivalent-to-fastest"
            : candidate.route.duration > fast.route.duration * limit.factor + limit.seconds ? "over-avoidance-time-limit"
              : !routeFitsExtraMinutes(candidate.route.duration, fast.route.duration, maximumExtraMinutes) ? "over-extra-minutes"
                : !frontier.includes(candidate) ? "dominated"
                  : addsConfirmed(candidate) ? "adds-confirmed-pave"
                    : rawPave(candidate) > rawPave(fast) ? "more-known-pave"
                      : candidate.riskMeters + policy.minimumPaveReduction > fast.riskMeters ? "risk-reduction-too-small"
                        : burden(candidate) + policy.minimumPaveReduction > burden(fast) ? "unknown-surface-burden"
                          : utility(candidate) >= utility(fast) ? "time-cost-exceeds-saving"
                            : "a-better-alternative-was-chosen");
  }
  const scores = new Map<T, { burden: number; utility: number }>(candidates.map((candidate) => [candidate, { burden: burden(candidate), utility: utility(candidate) }]));
  return { safe, frontier, verdicts, scores };
}

export type SelectionVerdict = "selected" | "fastest" | "illegal" | "equivalent-to-fastest" | "over-avoidance-time-limit"
  | "over-extra-minutes" | "dominated" | "adds-confirmed-pave" | "more-known-pave" | "risk-reduction-too-small"
  | "unknown-surface-burden" | "time-cost-exceeds-saving" | "a-better-alternative-was-chosen" | "shorter-than-fastest";

/**
 * Phase 4.42 (field trace of 29 November): after a missed motorway exit the fastest reroute was a 21 km loop to a
 * destination 6 km away, while a 10 km route took three and a half minutes more. The selection above compares time and
 * surface only. These thresholds are judgement values from that one case, not calibrated ones.
 */
export const SHORTER_ROUTE_POLICY = {
  minimumSavedMeters: 3_000,
  minimumSavedShare: 0.35,
  maximumExtraSeconds: 240,
  maximumExtraShare: 0.3,
  minimumSavedMetersPerExtraMinute: 2_000,
} as const;

/** Never worse on any surface measure the selection knows, nor in U-turns. Unknown is not smooth. */
function noWorseThan(candidate: OptimizationCandidate, reference: OptimizationCandidate) {
  const pave = (item: OptimizationCandidate) => item.paveMeters ?? item.surfaceScore.paveMeters ?? item.riskMeters;
  return candidate.riskMeters <= reference.riskMeters
    && pave(candidate) <= pave(reference)
    && (candidate.surfaceScore.confirmedMeters ?? 0) <= (reference.surfaceScore.confirmedMeters ?? 0)
    && candidate.surfaceScore.unknownMeters <= reference.surfaceScore.unknownMeters
    && uTurnCount(candidate.route) <= uTurnCount(reference.route);
}

/**
 * A much shorter legal route that costs little more time than `fastest` and is no worse than it, within the person's
 * time limits; undefined when there is none. For reroutes that found no anti-pavé alternative.
 */
export function shorterRouteInstead<T extends OptimizationCandidate>(
  candidates: T[], fastest: T, mode: TransportMode, avoidance: "balanced" | "strong" | "maximum",
  maximumExtraMinutes: number | null, policy: OptimizationPolicy,
  equivalent: (a: EngineRoute, b: EngineRoute) => boolean,
): T | undefined {
  const rule = SHORTER_ROUTE_POLICY;
  const limit = policy.limits[avoidance];
  const { distance, duration } = fastest.route;
  return candidates.filter((candidate) => {
    const savedMeters = distance - candidate.route.distance;
    const extraSeconds = candidate.route.duration - duration;
    return candidate !== fastest
      && isLegalCandidate(candidate, mode)
      && !equivalent(candidate.route, fastest.route)
      && savedMeters >= Math.max(rule.minimumSavedMeters, distance * rule.minimumSavedShare)
      && extraSeconds <= Math.min(rule.maximumExtraSeconds, duration * rule.maximumExtraShare)
      && savedMeters * 60 >= extraSeconds * rule.minimumSavedMetersPerExtraMinute
      && candidate.route.duration <= duration * limit.factor + limit.seconds
      && routeFitsExtraMinutes(candidate.route.duration, duration, maximumExtraMinutes)
      && noWorseThan(candidate, fastest);
  }).sort(compare)[0];
}
