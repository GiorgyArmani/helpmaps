import type { Region } from "@/config/types";
import type { Signal } from "@/domain/scout";

export interface HeatSpot {
  code: string;
  name: string;
  lat: number;
  lng: number;
  /** Cuántos reportes lo sostienen. */
  count: number;
  /** De 0 a 1, contra el estado con más. */
  level: number;
}

const DAYS = 7;

/**
 * Dónde se concentra lo que se reporta, por estado.
 *
 * Una emergencia pesa el triple que un corte de luz. La ayuda en marcha no calienta: una
 * jornada médica no es un problema. Lo que no dice el estado se queda fuera: no se adivina.
 */
export function heatByRegion(
  signals: Pick<Signal, "topic" | "region" | "published_at">[],
  regions: Region[],
  now = Date.now(),
): HeatSpot[] {
  const found = regions
    .map((r) => {
      const own = signals.filter(
        (s) => s.region === r.code && s.topic !== "help" && now - Date.parse(s.published_at) < DAYS * 86_400_000,
      );
      const weight = own.reduce((sum, s) => sum + (s.topic === "emergency" ? 3 : 1), 0);
      return { r, count: own.length, weight };
    })
    .filter((x) => x.count > 0);
  const top = Math.max(...found.map((x) => x.weight));
  return found.map(({ r, count, weight }) => ({
    code: r.code,
    name: r.name,
    lat: r.lat,
    lng: r.lng,
    count,
    level: weight / top,
  }));
}
