import "server-only";
import { supabasePublic } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { fetchSignals, insertSignals } from "@/data/signals";
import { insertBulletin, lastBulletinAt } from "@/data/news";
import { collectHeadlines } from "@/lib/news/feeds";
import { searchPages } from "@/lib/news/search";
import { activitiesSection, buildBulletin } from "@/lib/news/bulletin";
import { findAlerts, findInHeadlines, findSignals, queueFindings } from "@/lib/news/scout";
import { newsEnabled } from "@/domain/news";
import { recentSignals } from "@/domain/heat";
import { activeEvents } from "@/domain/emergencyEvents";
import { eventFeeds, eventKeywords, searchQueries, unseenSignals, withActivities } from "@/domain/scout";
import type { ResolvedEmergency } from "@/config/fromRow";

// Regenerating the press bulletin — the one piece of this module that costs money.
//
// Two callers share it: the original `POST /api/news` (an external scheduler, or a
// person with the secret and curl) and `GET /api/news/cron`, which is how Vercel's own
// scheduler calls in. Vercel only ever sends a GET, with `Authorization: Bearer`, so the
// POST alone left production without a bulletin for a week: nothing called it.

export type RegenerateResult =
  | { status: 400; body: { error: "news_not_configured" } }
  | { status: 503; body: { error: "service_role_not_configured" } }
  | { status: 200; body: Record<string, unknown> };

/**
 * Authorised when the caller presents the shared secret either way a scheduler can:
 *
 *   - `x-cron-secret: <NEWS_CRON_SECRET>` — the header this project always accepted.
 *   - `Authorization: Bearer <CRON_SECRET>` — what Vercel Cron sends when the project
 *     has a `CRON_SECRET` variable. The same value in `NEWS_CRON_SECRET` is accepted
 *     too, so one secret is enough.
 *
 * With no secret configured at all the answer is "no", never "anyone": a deployment that
 * forgot it goes without a bulletin, one left open goes without a balance.
 */
export function cronAuthorized(req: Request): boolean {
  const shared = process.env.NEWS_CRON_SECRET?.trim();
  const vercel = process.env.CRON_SECRET?.trim();
  if (!shared && !vercel) return false;

  const header = req.headers.get("x-cron-secret");
  if (shared && header === shared) return true;

  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!bearer) return false;
  return (Boolean(vercel) && bearer === vercel) || (Boolean(shared) && bearer === shared);
}

/**
 * Regenerate one emergency's bulletin, unless it is too soon.
 *
 * `force` skips the freshness check; `dry` collects and synthesises but writes nothing,
 * which is how you check that the feeds answer before switching a scheduler on.
 */
export async function regenerateBulletin(
  emergency: ResolvedEmergency,
  { dry = false, force = false }: { dry?: boolean; force?: boolean } = {},
): Promise<RegenerateResult> {
  if (!newsEnabled(emergency.news)) return { status: 400, body: { error: "news_not_configured" } };

  const admin = supabaseAdmin();
  const reader = supabasePublic();

  // ¿Toca? El cron puede correr más seguido que el ciclo declarado sin que eso signifique
  // pagar otra síntesis: se pregunta antes de gastar.
  if (!force && !dry && reader) {
    const last = await lastBulletinAt(reader, emergency.id);
    if (last) {
      const hours = (Date.now() - last.getTime()) / 3_600_000;
      if (hours < emergency.news.refreshHours) {
        return {
          status: 200,
          body: { skipped: "too_soon", lastAt: last.toISOString(), hours: round(hours) },
        };
      }
    }
  }

  const { country } = emergency.site;
  const active = activeEvents(emergency.events);
  // Las búsquedas salen de las emergencias activas: anunciar una basta para empezar a seguirla.
  const [feeds, web] = await Promise.all([
    collectHeadlines(
      [...eventFeeds(active, country), ...emergency.news.feeds],
      eventKeywords(emergency.news.keywords, active, country.regions),
      [country.name, ...country.regions.map((r) => r.name), ...emergency.news.keywords.place],
    ),
    searchPages(searchQueries(active, country, new Date()), country.code),
  ]);
  const headlines = [...web.headlines, ...feeds.headlines];
  const sources = [...feeds.sources, web.entry];
  const relevant = headlines.filter((h) => h.relevant);

  // Buscar puntos es un añadido: si falla, el boletín sale igual.
  const failed = <T,>(what: string, empty: T) => (err: unknown): T => {
    console.error(`[news] ${what}:`, err);
    return empty;
  };
  const [bulletin, found, facts, alerts] = await Promise.all([
    buildBulletin(relevant, {
      emergency: active.map((e) => e.name).join("; ") || "las emergencias recientes",
      country: country.name,
    }),
    findInHeadlines(headlines, emergency).catch(
      failed("la detección de puntos falló", { points: [], activities: [] }),
    ),
    findSignals(headlines, emergency).catch(failed("las señales fallaron", [])),
    findAlerts(emergency).catch(failed("GDACS no respondió", [])),
  ]);
  const signals = withActivities(facts, found.activities, headlines);
  bulletin.summary = activitiesSection(found.activities) + bulletin.summary;

  if (dry) {
    return {
      status: 200,
      body: { dry: true, headlines: relevant.length, read: headlines.length, sources, preview: bulletin.summary, points: found.points, signals, alerts },
    };
  }

  if (!admin) return { status: 503, body: { error: "service_role_not_configured" } };

  await insertBulletin(admin, emergency.id, bulletin, sources);
  const queued = await queueFindings(admin, emergency.id, found.points, alerts).catch(
    failed("no se pudo guardar lo detectado", 0),
  );
  const known = recentSignals(await fetchSignals(admin, emergency.id));
  const saved = await insertSignals(admin, emergency.id, unseenSignals(signals, known)).catch(
    failed("no se pudieron guardar las señales", 0),
  );
  return {
    status: 200,
    body: { ok: true, headlines: relevant.length, read: headlines.length, sources, model: bulletin.model, activities: found.activities.length, queued, signals: saved },
  };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
