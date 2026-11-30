/** The user's routing objective is independent of the existence of a distinct alternative. */
export type RouteKind = "safe" | "fast";

export function journeyObjective(activeRoute: RouteKind, _hasDistinctAlternative: boolean): RouteKind {
  return activeRoute;
}

/** A shared geometry can serve either objective without changing the selected mode. */
export function rerouteDisplayKind(objective: RouteKind, _hasDistinctAlternative: boolean): RouteKind {
  return objective;
}

export type RerouteSurface = {
  paveMeters: number;
  unknownSurfaceMeters?: number;
  /** Part of the unknown metres where there is no surface data at all (lib/surface-coverage.ts). */
  outsideSurfaceDataMeters?: number;
};

/** A reroute that took a much shorter route than the fastest one (lib/route-optimization.ts). */
export type ShorterRoute = { savedMeters: number; extraSeconds: number };

/** Describe only the searched candidates, never claim all possible routes were exhausted. */
export function rerouteOutcomeNotice(
  objective: RouteKind, hasDistinctAlternative: boolean, antiPaveStatus?: string, surface?: RerouteSurface,
  shorter?: ShorterRoute,
): string {
  if (objective === "fast") return "Nuovo percorso più rapido";
  let notice = "Anti-pavé mantenuto";
  if (shorter) {
    const kilometres = (shorter.savedMeters / 1_000).toFixed(1).replace(".", ",");
    notice += ` · percorso più corto di ${kilometres} km rispetto al più rapido, circa ${Math.max(1, Math.round(shorter.extraSeconds / 60))} min in più`;
  }
  if (antiPaveStatus === "generation-failed" || antiPaveStatus === "generation-skipped") {
    notice += " · ricerca incompleta: uso il migliore disponibile e riprovo al prossimo ricalcolo";
  } else if (shorter) {
    // The shorter route already says why it is shown; the other outcomes describe the fastest one.
  } else if (antiPaveStatus === "over-extra-time") {
    notice += " · le alternative con meno pavé superano il tempo extra scelto";
  } else if (antiPaveStatus === "access-restricted") {
    notice += " · le alternative con meno pavé hanno restrizioni di accesso";
  } else if (antiPaveStatus === "no-pave") {
    notice += " · nessun tratto significativo di pavé rilevato nei dati disponibili";
  } else if (antiPaveStatus === "fastest-avoids-pave") {
    notice += " · il migliore disponibile è anche il più rapido";
  } else if (!hasDistinctAlternative) {
    notice += " · nessuna alternativa migliore trovata nei limiti scelti";
  }
  if (surface && Number.isFinite(surface.paveMeters) && surface.paveMeters > 0) {
    notice += ` · restano ${Math.round(surface.paveMeters)} m di pavé noto`;
  }
  if (surface && Number.isFinite(surface.unknownSurfaceMeters) && (surface.unknownSurfaceMeters ?? 0) > 0) {
    notice += ` · ${Math.round(surface.unknownSurfaceMeters!)} m di fondo non verificato`;
    const outside = surface.outsideSurfaceDataMeters ?? 0;
    if (outside > 0) notice += ` (${Math.round(outside)} m fuori dalla zona con dati sul fondo)`;
  }
  return notice;
}
