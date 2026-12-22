import type { EmergencyEvent, Hazard } from "@/domain/emergencyEvents";
import type { NewsFeed, NewsKeywords } from "@/domain/news";
import type { LocationType } from "@/domain/types";

/**
 * Lo que HelpMaps encuentra solo en fuentes públicas.
 *
 * Aquí está la parte pura: qué se busca según las emergencias activas y qué se acepta de lo
 * que contesta el modelo. La regla es que el modelo SEÑALA y el código comprueba: el enlace
 * sale siempre de nuestra lista y cada hallazgo trae una cita que tiene que estar, literal,
 * en la fuente. Lo que no se puede comprobar se descarta.
 */

// shortcut: sólo en español, como el resto del boletín; traducir cuando se abra un país que no lo hable.
const HAZARD_WORDS: Record<Hazard, string[]> = {
  earthquake: ["terremoto", "sismo", "temblor", "réplica"],
  flood: ["inundación", "inundaciones", "desbordamiento", "crecida"],
  storm: ["tormenta", "huracán", "vaguada", "lluvias"],
  fire: ["incendio", "incendios"],
  landslide: ["deslizamiento", "deslave", "derrumbe"],
  conflict: ["enfrentamientos", "desplazados"],
  other: ["emergencia"],
};

const HELP_WORDS = ["centro de acopio", "refugio", "albergue", "donaciones", "damnificados", "voluntarios"];

/** Los tipos que se pueden detectar. Un hospital o una morgue nunca salen de una noticia. */
export const DETECTABLE: LocationType[] = ["donation_centre", "shelter", "comedor"];

export interface SourceItem {
  title: string;
  text: string;
  link: string;
  sourceName: string;
}

export interface DetectedPoint {
  /** Para no proponer dos veces lo mismo, ni siquiera si el equipo lo descartó. */
  key: string;
  name: string;
  type: LocationType;
  region: string;
  place: string;
  notes: string;
  quote: string;
  source_url: string;
  source_name: string;
}

export interface DetectedActivity {
  title: string;
  org: string;
  when: string;
  /** Código de región, o null si la fuente no lo dice. */
  region: string | null;
  quote: string;
  source_url: string;
  source_name: string;
}

export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function pointKey(name: string, region: string | null): string {
  return `${normalize(name)}|${region ?? ""}`;
}

const GENERIC = new Set("centro centros acopio refugio albergue comedor punto sede de del la el los las en y para".split(" "));
const placeWords = (name: string) => normalize(name).split(" ").filter((w) => !GENERIC.has(w));

/** «Hotel Toquisay» y «Centro de acopio en Hotel Toquisay (Bailadores)» son el mismo sitio. */
export function samePlace(a: string, b: string): boolean {
  if (normalize(a) === normalize(b)) return true;
  const [short, long] = [placeWords(a), placeWords(b)].sort((x, y) => x.length - y.length) as [string[], string[]];
  // Con una sola palabra («Bolívar») coincidiría medio país.
  return short.length >= 2 && short.every((w) => long.includes(w));
}

const anyOf = (words: string[]) =>
  `(${words.map((w) => (w.includes(" ") ? `"${w}"` : w)).join(" OR ")})`;

function googleNews(id: string, query: string, countryCode: string): NewsFeed {
  const url = new URL("https://news.google.com/rss/search");
  url.searchParams.set("q", query);
  url.searchParams.set("hl", "es-419");
  url.searchParams.set("gl", countryCode);
  url.searchParams.set("ceid", `${countryCode}:es-419`);
  return { id, name: "Google Noticias", url: url.toString() };
}

/** Dos búsquedas por emergencia activa: qué pasa, y dónde se está ayudando. */
export function eventFeeds(
  events: EmergencyEvent[],
  country: { code: string; name: string; regions: { code: string; name: string }[] },
): NewsFeed[] {
  return events.flatMap((e) => {
    const names = country.regions.filter((r) => e.regions.includes(r.code)).map((r) => r.name);
    const where = [names.length > 0 ? anyOf(names.slice(0, 8)) : "", country.name].join(" ").trim();
    return [
      googleNews(`auto-${e.id}`, `${anyOf(HAZARD_WORDS[e.hazard])} ${where} when:3d`, country.code),
      googleNews(`auto-${e.id}-ayuda`, `${anyOf(HELP_WORDS)} ${where} when:7d`, country.code),
    ];
  });
}

/**
 * Lo que se busca hoy en la web: la ayuda de las dos emergencias primeras, y dos regiones del
 * resto del país, que rotan para recorrerlas todas. Son como mucho cuatro: cada una se paga.
 */
export function searchQueries(
  events: EmergencyEvent[],
  country: { name: string; regions: { code: string; name: string }[] },
  now: Date,
): string[] {
  const month = now.toLocaleDateString("es", { month: "long", year: "numeric", timeZone: "UTC" });
  const { regions } = country;
  const day = Math.floor(now.getTime() / 86_400_000);
  const help = events.slice(0, 2).map((e) => {
    const names = regions.filter((r) => e.regions.includes(r.code)).slice(0, 3).map((r) => r.name);
    return `centro de acopio refugio ${HAZARD_WORDS[e.hazard][0]} ${[...names, country.name].join(" ")} ${month}`;
  });
  const turn = [0, 1].flatMap((i) => regions[(day * 2 + i) % regions.length]?.name ?? []);
  return [...help, ...new Set(turn.map((name) => `dónde donar dirección ${name} ${country.name} ${month}`))];
}

/** La fecha que da el buscador: «4 days ago» o «April 30, 2025». */
export function pageDate(age: string | null, now = new Date()): Date | null {
  if (!age) return null;
  const ago = age.match(/^(\d+) (hour|day|week)s? ago$/);
  if (ago) {
    const hours = { hour: 1, day: 24, week: 168 }[ago[2] as "hour" | "day" | "week"];
    return new Date(now.getTime() - Number(ago[1]) * hours * 3_600_000);
  }
  const date = new Date(age);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Un sitio de otro país, por su dominio: «Mérida» en un .mx es la de Yucatán. */
export function foreignSite(host: string, countryCode: string): boolean {
  const tld = host.split(".").pop() ?? "";
  // .tv, .me, .io, .fm y .ai los usa cualquiera.
  return tld.length === 2 && tld !== countryCode.toLowerCase() && !["tv", "me", "io", "fm", "ai"].includes(tld);
}

/** La forma en que contesta el modelo. `checkFindings` comprueba después lo que dice. */
export function findingsSchema(regionCodes: string[]): Record<string, unknown> {
  const list = (props: Record<string, unknown>) => ({
    type: "array",
    items: { type: "object", properties: props, required: Object.keys(props), additionalProperties: false },
  });
  const text = { type: "string" };
  const n = { type: "integer" };
  const props = {
    points: list({
      n, name: text, type: { type: "string", enum: DETECTABLE },
      region: { type: "string", enum: regionCodes }, place: text, notes: text, quote: text,
    }),
    activities: list({ n, title: text, org: text, when: text, region: { type: "string", enum: [...regionCodes, "none"] }, quote: text }),
  };
  return { type: "object", properties: props, required: Object.keys(props), additionalProperties: false };
}

/** Las palabras de la configuración más las de las emergencias activas. */
export function eventKeywords(
  base: NewsKeywords,
  events: EmergencyEvent[],
  regions: { code: string; name: string }[],
): NewsKeywords {
  if (events.length === 0) return base;
  const places = regions.filter((r) => events.some((e) => e.regions.includes(r.code)));
  return {
    emergency: [...new Set([...base.emergency, ...events.flatMap((e) => HAZARD_WORDS[e.hazard])])],
    // Sin lugares declarados decide sólo la palabra de emergencia: agregar uno aquí lo cambiaría.
    place:
      base.place.length === 0
        ? []
        : [...new Set([...base.place, ...places.map((r) => r.name.toLowerCase())])],
  };
}

const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";

const rows = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];

/** La fuente de un hallazgo, sólo si la cita está de verdad en ella. */
function sourceOf<T extends SourceItem>(raw: Record<string, unknown>, items: T[]): T | null {
  const item = typeof raw.n === "number" ? items[raw.n - 1] : undefined;
  const quote = normalize(str(raw.quote, 400));
  if (!item || quote.length < 12) return null;
  return normalize(`${item.title} ${item.text}`).includes(quote) ? item : null;
}

export function checkFindings(
  answer: unknown,
  items: SourceItem[],
  regionCodes: string[],
  types: LocationType[],
): { points: DetectedPoint[]; activities: DetectedActivity[] } {
  const o = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;

  const points = new Map<string, DetectedPoint>();
  for (const raw of rows(o.points)) {
    const item = sourceOf(raw, items);
    const name = str(raw.name, 80);
    const place = str(raw.place, 160);
    const region = regionCodes.find((c) => c === raw.region);
    const type = types.find((t) => t === raw.type);
    if (!item || name.length < 3 || place.length < 3 || !region || !type) continue;
    const key = pointKey(name, region);
    if (points.has(key)) continue;
    points.set(key, {
      key,
      name,
      type,
      region,
      place,
      notes: str(raw.notes, 400),
      quote: str(raw.quote, 400),
      source_url: item.link,
      source_name: item.sourceName,
    });
  }

  const activities = new Map<string, DetectedActivity>();
  for (const raw of rows(o.activities)) {
    const item = sourceOf(raw, items);
    const title = str(raw.title, 120).replace(/[[\]]/g, "");
    const org = str(raw.org, 60);
    // Sale sin que nadie lo apruebe, así que la organización también tiene que estar escrita.
    if (!item || title.length < 5 || !org) continue;
    if (!normalize(`${item.title} ${item.text}`).includes(normalize(org))) continue;
    activities.set(normalize(title), {
      title,
      org,
      when: str(raw.when, 60),
      region: regionCodes.find((c) => c === raw.region) ?? null,
      quote: str(raw.quote, 400),
      source_url: item.link,
      source_name: item.sourceName,
    });
  }

  return { points: [...points.values()], activities: [...activities.values()].slice(0, 12) };
}

// ── Señales ─────────────────────────────────────────────────────────────────

/** De qué trata una señal. En este orden se publican. */
export const TOPICS = ["emergency", "services", "health", "food", "mobility", "help"] as const;
export type Topic = (typeof TOPICS)[number];

export interface Signal {
  key: string;
  topic: Topic;
  /** Código de región, o null si es de todo el país o la fuente no lo dice. */
  region: string | null;
  title: string;
  quote: string;
  source_url: string;
  source_name: string;
  published_at: string;
}

export function signalsSchema(regionCodes: string[]): Record<string, unknown> {
  const text = { type: "string" };
  const props = {
    n: { type: "integer" },
    topic: { type: "string", enum: [...TOPICS] },
    region: { type: "string", enum: [...regionCodes, "none"] },
    title: text,
    quote: text,
  };
  const item = { type: "object", properties: props, required: Object.keys(props), additionalProperties: false };
  return {
    type: "object",
    properties: { signals: { type: "array", items: item } },
    required: ["signals"],
    additionalProperties: false,
  };
}

/** Más que esto no lo lee nadie, y las últimas de la lista son las que menos importan. */
export const MAX_SIGNALS = 15;

const titleWords = (title: string) => new Set(normalize(title).split(" ").filter((w) => w.length > 3));

/** Dos titulares del mismo hecho: comparten al menos la mitad de las palabras del más corto. */
function sameFact(a: string, b: string): boolean {
  const [x, y] = [titleWords(a), titleWords(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared >= 3 && shared / Math.min(x.size, y.size) >= 0.5;
}

export const signalKey = (url: string, topic: Topic, region: string | null) => `${url}|${topic}|${region ?? ""}`;

/** Lo que se acepta: la cita está en la fuente, y toda cifra del titular también. */
export function checkSignals(
  answer: unknown,
  items: (SourceItem & { publishedAt: string | null })[],
  regionCodes: string[],
  now = new Date(),
): Signal[] {
  const out = new Map<string, Signal>();
  for (const raw of rows((answer as Record<string, unknown> | null)?.signals)) {
    const item = sourceOf(raw, items);
    const topic = TOPICS.find((t) => t === raw.topic);
    let title = str(raw.title, 140);
    if (!item || !topic || title.length < 10) continue;
    // El modelo a veces se come el signo del final: «controlado en un 80».
    const last = title.match(/\d+$/)?.[0];
    if (last && new RegExp(`\\b${last}\\s*(%|por ciento)`).test(`${item.title} ${item.text}`)) title += " %";
    const numbers = new Set(normalize(`${item.title} ${item.text}`).split(" "));
    if (normalize(title).split(" ").some((w) => /^\d+$/.test(w) && !numbers.has(w))) continue;
    const region = regionCodes.find((c) => c === raw.region) ?? null;
    const key = signalKey(item.link, topic, region);
    if (out.has(key) || out.size >= MAX_SIGNALS) continue;
    if ([...out.values()].some((s) => s.region === region && sameFact(s.title, title))) continue;
    out.set(key, {
      key,
      topic,
      region,
      title,
      quote: str(raw.quote, 400),
      source_url: item.link,
      source_name: item.sourceName,
      published_at: item.publishedAt ?? now.toISOString(),
    });
  }
  return [...out.values()];
}

/** Lo que no se contó ya en otra corrida, aunque ahora lo traiga otro medio. */
export function unseenSignals(signals: Signal[], known: Pick<Signal, "region" | "title">[]): Signal[] {
  return signals.filter((s) => !known.some((k) => k.region === s.region && sameFact(k.title, s.title)));
}

/** Quién hace qué, en una línea. */
export const activityTitle = ({ title, org }: DetectedActivity) =>
  normalize(title).includes(normalize(org)) ? title : `${org[0]!.toUpperCase()}${org.slice(1)}: ${title}`;

/** Lo que hace una organización también es una señal: así sale en el mapa de su estado. */
export function withActivities(
  signals: Signal[],
  activities: DetectedActivity[],
  items: { link: string; publishedAt: string | null }[],
  now = new Date(),
): Signal[] {
  const out = [...signals];
  for (const a of activities) {
    const key = signalKey(a.source_url, "help", a.region);
    const title = activityTitle(a);
    if (out.some((s) => s.key === key || (s.region === a.region && sameFact(s.title, title)))) continue;
    out.push({
      key,
      topic: "help",
      region: a.region,
      title,
      quote: a.quote,
      source_url: a.source_url,
      source_name: a.source_name,
      published_at: items.find((i) => i.link === a.source_url)?.publishedAt ?? now.toISOString(),
    });
  }
  return out;
}

/** El tramo de la dirección: `la_guaira` es `/situacion/la-guaira`. */
export const regionSlug = (code: string) => code.replace(/_/g, "-");
