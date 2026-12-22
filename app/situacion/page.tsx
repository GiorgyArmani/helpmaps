import type { Metadata } from "next";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { IS_HUB, LANGUAGE, siteUrl } from "@/config";
import { translator, type Translate } from "@/i18n";
import { currentEmergency, getSite } from "@/server/emergency";
import { countryFires } from "@/server/fires";
import { supabasePublic } from "@/lib/supabase/server";
import { fetchBulletins } from "@/data/news";
import { fetchSignals } from "@/data/signals";
import { activeEvents } from "@/domain/emergencyEvents";
import { regionSlug } from "@/domain/scout";
import BulletinBody from "@/features/news/BulletinBody";
import { fetchDirectory } from "../organizaciones/directory";
import { JsonLd, RegionLinks, Shell, Signals } from "./parts";

/**
 * `/situacion` — qué está pasando en el país, con sus fuentes.
 *
 * Es la puerta de quien pregunta en un buscador o a un asistente, no de quien ya conoce
 * HelpMaps. Por eso es una página del servidor y no una vista del mapa, y por eso cada bloque
 * abre con la respuesta en una frase que se entiende citada sola.
 */
const t = translator(LANGUAGE.default);

export async function generateMetadata(): Promise<Metadata> {
  const country = (await getSite()).country.name;
  const title = t("situation.title", { country });
  const description = t("situation.metaDesc", { country });
  return { title, description, alternates: { canonical: "/situacion" }, openGraph: { title, description } };
}

async function Satellite({ code, country, t }: { code: string; country: string; t: Translate }) {
  const fires = await countryFires(code);
  if (!fires) return null;
  return (
    <section className="olp-band" aria-labelledby="sit-sat">
      <h2 id="sit-sat" className="olp-h2">{t("situation.satTitle")}</h2>
      <p className="olp-sub">{t("situation.sat", { n: fires.length.toLocaleString(LANGUAGE.default), country })}</p>
    </section>
  );
}

export default async function SituationPage() {
  if (IS_HUB) notFound();
  const [emergency, site] = await Promise.all([currentEmergency(), getSite()]);
  const { country } = site;
  const lang = LANGUAGE.default;
  const sb = supabasePublic();
  const [signals, bulletins, directory] = await Promise.all([
    sb && emergency ? fetchSignals(sb, emergency.id) : [],
    sb && emergency ? fetchBulletins(sb, emergency.id, 1) : [],
    fetchDirectory(emergency?.id ?? null),
  ]);
  const bulletin = bulletins[0];
  const active = activeEvents(emergency?.events ?? []);
  const regions = country.regions
    .map((r) => ({ code: r.code, name: r.name, count: directory.filter((d) => d.region === r.code).length }))
    .filter((r) => r.count > 0 || signals.some((s) => s.region === r.code));
  const base = siteUrl();

  return (
    <Shell t={t}>
      <JsonLd
        data={{
          "@type": "CollectionPage",
          name: t("situation.title", { country: country.name }),
          url: `${base}/situacion`,
          inLanguage: lang,
          dateModified: bulletin?.generated_at,
          about: active.map((e) => ({ "@type": "Event", name: e.name, description: e.message })),
          hasPart: regions.map((r) => ({
            "@type": "CollectionPage",
            name: t("situation.regionTitle", { region: r.name }),
            url: `${base}/situacion/${regionSlug(r.code)}`,
          })),
        }}
      />

      <section className="olp-band sit-hero">
        <h1 className="olp-h1">{t("situation.title", { country: country.name })}</h1>
        <p className="olp-lead">
          {active.length > 0
            ? t("situation.active", { names: active.map((e) => e.name).join("; ") })
            : t("situation.noActive", { country: country.name })}{" "}
          {t("situation.places", { n: directory.length.toLocaleString(lang), country: country.name })}
        </p>
        {bulletin ? (
          <p className="sit-when">
            {t("situation.updated", {
              date: new Date(bulletin.generated_at).toLocaleDateString(lang, { day: "numeric", month: "long", year: "numeric" }),
            })}
          </p>
        ) : null}
      </section>

      <section className="olp-band" aria-labelledby="sit-reg">
        <h2 id="sit-reg" className="olp-h2">{t("situation.whereTitle", { country: country.name })}</h2>
        <p className="olp-sub">{t("situation.whereLead")}</p>
        <RegionLinks regions={regions} />
      </section>

      {signals.length > 0 ? (
        <section className="olp-band" aria-labelledby="sit-sig">
          <h2 id="sit-sig" className="olp-h2">{t("situation.signalsTitle")}</h2>
          <p className="olp-sub">{t("situation.auto")}</p>
          <Signals signals={signals} regions={country.regions} lang={lang} t={t} />
        </section>
      ) : null}

      {/* La NASA tarda unos segundos la primera vez: el resto de la página no la espera. */}
      <Suspense fallback={<div className="olp-band"><div className="skel sit-skel" /></div>}>
        <Satellite code={country.code} country={country.name} t={t} />
      </Suspense>

      {bulletin ? (
        <section className="olp-band sit-press" aria-labelledby="sit-press">
          <h2 id="sit-press" className="olp-h2">{t("news.title")}</h2>
          {bulletin.model ? <p className="olp-sub">{t("news.autoWarn")}</p> : null}
          <BulletinBody text={bulletin.summary} />
        </section>
      ) : null}
    </Shell>
  );
}
