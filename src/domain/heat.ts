import type { Region } from "@/config/types";
import type { AffectedZone } from "@/domain/area";
import type { EmergencyEvent } from "@/domain/emergencyEvents";
import type { Signal } from "@/domain/scout";

export interface HeatSpot {
  code: string;
  name: string;
  lat: number;
  lng: number;
  /** Lo que está pasando: emergencias, servicios, salud, comida, migración. */
  situations: number;
  /** Lo que alguien está haciendo: jornadas, entregas, colectas. */
  actions: number;
  /** De 0 a 1, contra el estado con más. En 0 sólo hay ayuda en marcha. */
  level: number;
}

const DAYS = 7;

/** Lo de esta semana: el mapa y el panel cuentan lo mismo. */
export function recentSignals<T extends Pick<Signal, "published_at">>(signals: T[], now = Date.now()): T[] {
  return signals.filter((s) => now - Date.parse(s.published_at) < DAYS * 86_400_000);
}

/**
 * Dónde se concentra lo que se reporta, por estado.
 *
 * Una emergencia pesa el triple que un corte de luz. La ayuda en marcha no calienta: una
 * jornada médica no es un problema. Lo que no dice el estado se queda fuera: no se adivina.
 */
export function heatByRegion(
  signals: Pick<Signal, "topic" | "region">[],
  regions: Region[],
): HeatSpot[] {
  const found = regions
    .map((r) => {
      const own = signals.filter((s) => s.region === r.code);
      const actions = own.filter((s) => s.topic === "help").length;
      const emergencies = own.filter((s) => s.topic === "emergency").length;
      const situations = own.length - actions;
      return { r, situations, actions, weight: situations + emergencies * 2 };
    })
    .filter((x) => x.situations + x.actions > 0);
  const top = Math.max(1, ...found.map((x) => x.weight));
  return found.map(({ r, situations, actions, weight }) => ({
    code: r.code,
    name: r.name,
    lat: r.lat,
    lng: r.lng,
    situations,
    actions,
    level: weight / top,
  }));
}

export interface GraphLink {
  key: string;
  from: [number, number];
  to: [number, number];
}

/**
 * Qué estados están unidos por una emergencia: del centro de su zona dibujada a cada uno.
 * Sin zona, del primer estado a los demás. Sólo une lo que el equipo declaró en la emergencia.
 */
export function emergencyLinks(
  events: { event: EmergencyEvent; zones: AffectedZone[] }[],
  spots: HeatSpot[],
  center: (ring: [number, number][]) => [number, number],
): GraphLink[] {
  return events.flatMap(({ event, zones }) => {
    const own = event.regions.flatMap((code) => spots.find((s) => s.code === code) ?? []);
    const from = zones[0] ? center(zones[0].ring) : own[0] ? ([own[0].lat, own[0].lng] as [number, number]) : null;
    if (!from) return [];
    return (zones[0] ? own : own.slice(1)).map((s) => ({ key: `${event.id}:${s.code}`, from, to: [s.lat, s.lng] }));
  });
}
