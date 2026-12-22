import "server-only";
import { BORDERS } from "~/config/borders";
import { pointInRing } from "@/domain/area";
import { firesInside, type Fire } from "@/domain/fires";

// Focos de calor que ven los satélites VIIRS. Los publica NASA FIRMS, gratis y sin clave.
// shortcut: archivos de Suramérica; elegir la región de FIRMS cuando se abra un país de otra.
const SOURCES = ["suomi-npp-viirs-c2/csv/SUOMI", "noaa-20-viirs-c2/csv/J1", "noaa-21-viirs-c2/csv/J2"].map(
  (s) => `https://firms.modaps.eosdis.nasa.gov/data/active_fire/${s}_VIIRS_C2_South_America_24h.csv`,
);

/** Los de las últimas 24 h dentro del país. `null` = no se sabe, que no es lo mismo que ninguno. */
export async function countryFires(countryCode: string): Promise<Fire[] | null> {
  const border = BORDERS[countryCode.toUpperCase()];
  if (!border) return null;
  const files = await Promise.allSettled(
    SOURCES.map(async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), next: { revalidate: 1800 } });
      if (!res.ok) throw new Error(`FIRMS: HTTP ${res.status}`);
      return res.text();
    }),
  );
  const ok = files.flatMap((f) => (f.status === "fulfilled" ? [f.value] : []));
  return ok.length > 0 ? firesInside(ok, (lat, lng) => pointInRing(border, lat, lng)) : null;
}
