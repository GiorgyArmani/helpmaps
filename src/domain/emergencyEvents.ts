/**
 * Las emergencias en curso de un país. Puede haber varias a la vez, o ninguna.
 *
 * La fila de `emergencies` es el DESPLIEGUE (dominio, marca, regiones, puntos) y no se
 * apaga cuando pasa un terremoto. Lo que empieza y termina es esto. El orden de la lista es
 * la prioridad: la primera es la que se anuncia primero.
 */

export const HAZARDS = [
  "earthquake",
  "flood",
  "storm",
  "fire",
  "landslide",
  "conflict",
  "other",
] as const;

export type Hazard = (typeof HAZARDS)[number];

export interface EmergencyEvent {
  /** Estable: sobrevive a un cambio de nombre. */
  id: string;
  name: string;
  hazard: Hazard;
  /** Códigos de región donde está pasando. Vacío = todo el país. */
  regions: string[];
  /** Qué debe saber la gente. Opcional. */
  message?: string;
  /** `false` = terminó: no se anuncia, pero queda en el historial del equipo. */
  active: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Lee la columna `events`. Una entrada mal escrita se descarta, igual que en `parseZones`. */
export function parseEvents(value: unknown): EmergencyEvent[] {
  if (!Array.isArray(value)) return [];
  const out: EmergencyEvent[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const id = str(o.id);
    const name = str(o.name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      hazard: HAZARDS.find((h) => h === o.hazard) ?? "other",
      regions: Array.isArray(o.regions) ? o.regions.map(str).filter(Boolean) : [],
      message: str(o.message) || undefined,
      // Sólo un `true` explícito anuncia algo a todo el país.
      active: o.active === true,
    });
  }
  return out;
}

export function activeEvents(events: EmergencyEvent[]): EmergencyEvent[] {
  return events.filter((e) => e.active);
}

/** El centro de las regiones de un evento, o null si es de todo el país. */
export function eventCenter(
  event: EmergencyEvent,
  regions: { code: string; lat: number; lng: number }[],
): { lat: number; lng: number } | null {
  const own = regions.filter((r) => event.regions.includes(r.code));
  if (own.length === 0) return null;
  return {
    lat: own.reduce((a, r) => a + r.lat, 0) / own.length,
    lng: own.reduce((a, r) => a + r.lng, 0) / own.length,
  };
}
