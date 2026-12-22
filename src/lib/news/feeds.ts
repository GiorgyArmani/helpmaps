import "server-only";
import { isRelevant, type NewsFeed, type NewsKeywords } from "@/domain/news";
import { normalize } from "@/domain/scout";

/**
 * Fetching and filtering the press feeds.
 *
 * Ported from AcopioVE, which has been running it since the first day of the earthquake.
 * The parsing is deliberately regex over the XML rather than a parser dependency: these
 * are RSS 2.0 and Atom, the four fields that matter are the same in both, and a malformed
 * feed has to cost that feed rather than throw.
 */

export interface Headline {
  sourceId: string;
  sourceName: string;
  title: string;
  link: string;
  summary: string;
  /** La publicación completa cuando la fuente la da, recortada. De aquí salen los puntos. */
  text: string;
  /** Habla de la emergencia: va al boletín. El resto sólo sirve para buscar puntos y actividades. */
  relevant: boolean;
  /** ISO, or null when the feed's date is unparseable. */
  publishedAt: string | null;
}

export interface FeedResult {
  headlines: Headline[];
  /** What each source contributed, so a silent outage is visible instead of guessed at. */
  sources: { id: string; name: string; count: number; error?: string }[];
}

const MAX_PER_FEED = 15;
const TIMEOUT_MS = 12_000;
const MAX_TEXT = 1_800;
export const MAX_AGE_MS = 7 * 86_400_000;

export function clean(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>?/gm, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d{2,6});/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([\da-f]{2,5});/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function field(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return clean(m?.[1]);
}

/** Atom puts the URL in an attribute; RSS puts it in the element body. */
function link(block: string): string {
  const rss = block.match(/<link>([\s\S]*?)<\/link>/);
  if (rss?.[1]) return clean(rss[1]);
  const atom = block.match(/<link[^>]*href="([^"]+)"/);
  return atom?.[1]?.trim() ?? "";
}

/** Dice de qué lugar es. Compara sin tildes: en Telegram se escribe «Merida». */
function mentions(text: string, places: string[]): boolean {
  const hay = ` ${normalize(text)} `;
  return places.some((p) => hay.includes(` ${normalize(p)} `));
}

/** El canal público de Telegram, en la vista web que no pide cuenta: `https://t.me/s/<canal>`. */
function telegramPosts(html: string, feed: NewsFeed, keywords: NewsKeywords): Headline[] {
  return html
    .split('<div class="tgme_widget_message_wrap')
    .slice(1)
    .flatMap((block) => {
      const raw = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/)?.[1];
      const id = block.match(/data-post="([\w/]+)"/)?.[1];
      const text = clean(raw?.replace(/<br\s*\/?>/g, " "));
      if (!id || !text) return [];
      return [
        {
          sourceId: feed.id,
          sourceName: feed.name,
          title: text.length > 140 ? `${text.slice(0, 139).trimEnd()}…` : text,
          link: `https://t.me/${id}`,
          summary: text.slice(0, 400),
          text: text.slice(0, MAX_TEXT),
          relevant: isRelevant(text, keywords),
          publishedAt: isoDate(block.match(/<time[^>]*datetime="([^"]+)"/)?.[1] ?? ""),
        },
      ];
    });
}

function isoDate(raw: string): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Un feed que publica poco arrastra notas de hace meses. Sin fecha, se deja pasar. */
function isFresh(h: Headline): boolean {
  return !h.publishedAt || Date.now() - Date.parse(h.publishedAt) < MAX_AGE_MS;
}

async function fetchOne(feed: NewsFeed, keywords: NewsKeywords, places: string[]): Promise<{
  headlines: Headline[];
  entry: FeedResult["sources"][number];
}> {
  try {
    const res = await fetch(feed.url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        // Varios medios bloquean a un lector que no se identifica.
        "user-agent": "HelpMaps/1.0 (+https://helpmaps.net)",
        // `Accept` explícito porque el fetch de Node no manda ninguno y algunos medios
        // negocian contenido. No es lo que arregla el 406 de los feeds de la ONU: eso es
        // un bloqueo antibot de su infraestructura, que responde
        // "Blocked due to bot activity" con un contacto para pedir que lo levanten. Se ve
        // en el error solo porque abajo se guarda el CUERPO de la respuesta y no nada más
        // el código.
        accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
      },
      // Siempre fresco: un boletín se genera cada pocas horas y servir titulares de una
      // corrida anterior sería peor que no generarlo.
      cache: "no-store",
    });
    if (!res.ok) {
      // Con el cuerpo, no solo el código. "HTTP 406" a secas no le dice nada a quien
      // opera el boletín; el medio casi siempre explica qué esperaba recibir.
      const body = await res.text().catch(() => "");
      const detail = body.replace(/\s+/g, " ").trim().slice(0, 140);
      return {
        headlines: [],
        entry: {
          id: feed.id,
          name: feed.name,
          count: 0,
          error: detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`,
        },
      };
    }

    const xml = await res.text();
    if (new URL(feed.url).hostname === "t.me") {
      const posts = telegramPosts(xml, feed, keywords).filter(
        (h) => isFresh(h) && (h.relevant || mentions(h.text, places)),
      );
      return { headlines: posts, entry: { id: feed.id, name: feed.name, count: posts.length } };
    }
    const search = feed.url.startsWith("https://news.google.com/rss/search");

    const blocks =
      xml.match(/<item[\s>][\s\S]*?<\/item>/g) ??
      xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) ??
      [];

    const headlines: Headline[] = [];
    for (const block of blocks.slice(0, MAX_PER_FEED)) {
      const fullTitle = field(block, "title");
      if (!fullTitle) continue;
      // Google pega el medio al final del título y repite el título como descripción.
      const outlet = search ? field(block, "source") : "";
      const title = outlet ? fullTitle.replace(` - ${outlet}`, "") : fullTitle;
      const summary = search ? "" : field(block, "description") || field(block, "summary");
      const text = (field(block, "content:encoded") || summary).slice(0, MAX_TEXT);
      const relevant = isRelevant(`${title} ${summary}`, keywords);
      if (!relevant && !mentions(`${title} ${text}`, places)) continue;
      const headline: Headline = {
        sourceId: feed.id,
        sourceName: outlet || feed.name,
        title,
        link: link(block),
        summary,
        text,
        relevant,
        publishedAt: isoDate(field(block, "pubDate") || field(block, "updated") || field(block, "published")),
      };
      if (isFresh(headline)) headlines.push(headline);
    }

    return { headlines, entry: { id: feed.id, name: feed.name, count: headlines.length } };
  } catch (err) {
    // Una fuente caída devuelve vacío y el resto sigue. Es la regla de todo el agregador
    // de AcopioVE y la razón por la que el boletín nunca se queda sin salir.
    return {
      headlines: [],
      entry: {
        id: feed.id,
        name: feed.name,
        count: 0,
        error: err instanceof Error ? err.message.slice(0, 120) : "error",
      },
    };
  }
}

/**
 * Every usable headline across the declared feeds, newest first. `places` lets through what
 * happens in the country without being about the emergency (see `Headline.relevant`).
 */
export async function collectHeadlines(
  feeds: NewsFeed[],
  keywords: NewsKeywords,
  places: string[],
): Promise<FeedResult> {
  // En paralelo: son una docena de peticiones a servidores ajenos y en serie el boletín
  // tardaría más que el tiempo de vida de la función que lo genera.
  const results = await Promise.all(feeds.map((f) => fetchOne(f, keywords, places)));

  // La misma nota llega por su medio y por la búsqueda: gana la que trae el texto completo.
  const byTitle = new Map<string, Headline>();
  for (const h of results.flatMap((r) => r.headlines)) {
    const key = normalize(h.title);
    const other = byTitle.get(key);
    if (!other || h.text.length > other.text.length) byTitle.set(key, h);
  }
  const headlines = [...byTitle.values()].sort((a, b) =>
    (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
  );

  return { headlines, sources: results.map((r) => r.entry) };
}
