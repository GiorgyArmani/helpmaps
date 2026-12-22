import "server-only";
import { clean, MAX_AGE_MS, type FeedResult, type Headline } from "@/lib/news/feeds";
import { claude, MODEL } from "@/lib/news/model";
import { foreignSite, pageDate } from "@/domain/scout";

// El buscador de la API de Claude, usado como una fuente más.
//
// Claude sólo encuentra las páginas. El texto lo lee nuestro servidor, y de ahí en adelante
// pasa por las mismas comprobaciones que un feed: cita literal, enlace nuestro.

const MAX_PAGES = 12;
/** Más que un feed: una lista de «dónde donar» trae las direcciones al final. */
const MAX_PAGE_TEXT = 8_000;

interface Page {
  url: string;
  title: string;
  publishedAt: string;
}

/** Una búsqueda cuesta US$ 0,01. Va cada una en su llamada: juntas se releen entre sí y cuestan más. */
async function searchOne(query: string): Promise<Page[]> {
  const res = await claude()!.messages.create(
    {
      model: MODEL,
      max_tokens: 1_000,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: `Busca exactamente esto, una sola vez, y responde sólo «listo»: ${query}` }],
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 1, allowed_callers: ["direct"] }],
    },
    { signal: AbortSignal.timeout(15_000) },
  );
  return res.content.flatMap((b) => {
    if (b.type !== "web_search_tool_result") return [];
    if (!Array.isArray(b.content)) throw new Error(`búsqueda: ${b.content.error_code}`);
    return b.content.flatMap((r) => {
      const date = pageDate(r.page_age ?? null);
      // Sin fecha no se sabe si el acopio sigue abierto: la red está llena de los del terremoto.
      if (!date || Date.now() - date.getTime() > MAX_AGE_MS || !r.url.startsWith("https://")) return [];
      return [{ url: r.url, title: r.title, publishedAt: date.toISOString() }];
    });
  });
}

async function readPage(page: Page): Promise<Headline | null> {
  const res = await fetch(page.url, {
    signal: AbortSignal.timeout(8_000),
    headers: { "user-agent": "HelpMaps/1.0 (+https://helpmaps.net)", accept: "text/html" },
    cache: "no-store",
  });
  if (!res.ok || !res.headers.get("content-type")?.includes("text/html")) return null;
  const blocks = (await res.text()).match(/<(p|li|h2|h3)[\s>][\s\S]*?<\/\1>/g) ?? [];
  const text = blocks.map(clean).filter((t) => t.length > 20).join("\n").slice(0, MAX_PAGE_TEXT);
  if (!text) return null;
  return {
    sourceId: "busqueda",
    sourceName: new URL(page.url).hostname.replace(/^www\./, ""),
    title: clean(page.title),
    link: page.url,
    summary: "",
    text,
    // Sólo busca puntos y actividades: el boletín sigue saliendo de los medios elegidos.
    relevant: false,
    publishedAt: page.publishedAt,
  };
}

/** Nunca lanza: si el buscador falla, el boletín sale con los medios de siempre. */
export async function searchPages(
  queries: string[],
  countryCode: string,
): Promise<{ headlines: Headline[]; entry: FeedResult["sources"][number] }> {
  const entry: FeedResult["sources"][number] = { id: "busqueda", name: "Búsqueda web", count: 0 };
  if (!claude()) return { headlines: [], entry };

  const searches = await Promise.allSettled(queries.map(searchOne));
  const failed = searches.find((s) => s.status === "rejected");
  if (failed) {
    console.error("[news] la búsqueda falló:", failed.reason);
    entry.error = String(failed.reason).slice(0, 120);
  }
  const pages = new Map(
    searches.flatMap((s) => (s.status === "fulfilled" ? s.value : []))
      .filter((p) => !foreignSite(new URL(p.url).hostname, countryCode))
      .map((p) => [p.url, p]),
  );
  const read = await Promise.allSettled([...pages.values()].slice(0, MAX_PAGES).map(readPage));
  const headlines = read.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
  entry.count = headlines.length;
  return { headlines, entry };
}
