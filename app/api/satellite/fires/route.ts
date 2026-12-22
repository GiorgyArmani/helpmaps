import { getSite } from "@/server/emergency";
import { countryFires } from "@/server/fires";

/**
 * GET /api/satellite/fires — focos de calor de las últimas 24 h dentro del país, en GeoJSON.
 *
 * Pasa por aquí porque la NASA no permite leerlos desde otra página, y porque su archivo trae el
 * continente entero. El mapa la usa como una capa declarada en la fila del país (`layers`).
 */
export async function GET() {
  const fires = await countryFires((await getSite()).country.code);
  // Un mapa sin focos porque la NASA no contestó se leería como «no hay incendios».
  if (!fires) return Response.json({ error: "satellite_unavailable" }, { status: 502 });
  return Response.json(
    {
      type: "FeatureCollection",
      features: fires.map((f) => ({
        type: "Feature",
        properties: { frp: f.frp },
        geometry: { type: "Point", coordinates: [f.lng, f.lat] },
      })),
    },
    { headers: { "Cache-Control": "public, s-maxage=1800, stale-while-revalidate=3600" } },
  );
}
