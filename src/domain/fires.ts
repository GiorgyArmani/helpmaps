export interface Fire {
  lat: number;
  lng: number;
  /** Potencia radiativa en MW: cuánto calor vio el satélite. */
  frp: number;
}

/** Unos 5 km: varias pasadas ven el mismo fuego, y un teléfono no puede dibujar miles de puntos. */
const CELL = 0.05;

/** Los focos de los CSV de la NASA que caen dentro del país: el más intenso de cada celda. */
export function firesInside(csvs: string[], inside: (lat: number, lng: number) => boolean): Fire[] {
  const cells = new Map<string, Fire>();
  for (const csv of csvs) {
    const [head = "", ...lines] = csv.trim().split("\n");
    const cols = head.trim().split(",");
    for (const line of lines) {
      const values = line.split(",");
      const get = (name: string) => values[cols.indexOf(name)];
      const fire = { lat: Number(get("latitude")), lng: Number(get("longitude")), frp: Number(get("frp")) };
      if (get("confidence") === "low" || !Object.values(fire).every(Number.isFinite)) continue;
      if (!inside(fire.lat, fire.lng)) continue;
      const key = `${Math.round(fire.lat / CELL)},${Math.round(fire.lng / CELL)}`;
      if (fire.frp > (cells.get(key)?.frp ?? -1)) cells.set(key, fire);
    }
  }
  return [...cells.values()];
}
