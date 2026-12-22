import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IS_HUB, LANGUAGE, siteUrl } from "@/config";
import { translator, type DictKey } from "@/i18n";
import { currentEmergency, getSite } from "@/server/emergency";
import { supabasePublic } from "@/lib/supabase/server";
import { fetchSignals } from "@/data/signals";
import { regionSlug } from "@/domain/scout";
import type { LocationType } from "@/domain/types";
import { Icon } from "@/ui/icons";
import { fetchDirectory } from "../../organizaciones/directory";
import { JsonLd, Shell, Signals } from "../parts";

/** `/situacion/<estado>` — dónde hay ayuda en un estado y qué está pasando ahí. */
const t = translator(LANGUAGE.default);
/** Lo que busca quien necesita o quiere ayudar, primero. */
const ORDER: LocationType[] = ["donation_centre", "shelter", "comedor", "iniciativa", "hospital", "morgue"];

type Params = { params: Promise<{ estado: string }> };

async function findRegion(slug: string) {
  const { country } = await getSite();
  return { country, region: IS_HUB ? undefined : country.regions.find((r) => regionSlug(r.code) === slug) };
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { country, region } = await findRegion((await params).estado);
  if (!region) return {};
  const title = t("situation.regionMeta", { region: region.name });
  const description = t("situation.regionDesc", { region: region.name, country: country.name });
  return {
    title,
    description,
    alternates: { canonical: `/situacion/${regionSlug(region.code)}` },
    openGraph: { title, description },
  };
}

export default async function RegionPage({ params }: Params) {
  const { country, region } = await findRegion((await params).estado);
  if (!region) notFound();
  const emergencyId = (await currentEmergency())?.id ?? null;
  const lang = LANGUAGE.default;
  const sb = supabasePublic();
  const [signals, directory] = await Promise.all([
    sb && emergencyId ? fetchSignals(sb, emergencyId, region.code) : [],
    fetchDirectory(emergencyId),
  ]);
  const places = directory.filter((d) => d.region === region.code && ORDER.includes(d.type));
  // Una página vacía no le sirve a nadie y un buscador la penaliza.
  if (places.length === 0 && signals.length === 0) notFound();

  const groups = ORDER.map((type) => ({ type, list: places.filter((p) => p.type === type) })).filter((g) => g.list.length > 0);
  const label = (type: LocationType, n: number) => t(`type.${type}${n === 1 ? "" : ".plural"}` as DictKey);
  const summary = new Intl.ListFormat(lang).format(
    groups.map((g) => `${g.list.length} ${label(g.type, g.list.length).toLocaleLowerCase(lang)}`),
  );
  const base = siteUrl();
  const url = `${base}/situacion/${regionSlug(region.code)}`;

  return (
    <Shell t={t}>
      <JsonLd
        data={{
          "@type": "CollectionPage",
          name: t("situation.regionTitle", { region: region.name }),
          url,
          inLanguage: lang,
          breadcrumb: {
            "@type": "BreadcrumbList",
            itemListElement: [
              { "@type": "ListItem", position: 1, name: country.name, item: `${base}/situacion` },
              { "@type": "ListItem", position: 2, name: region.name, item: url },
            ],
          },
          mainEntity: {
            "@type": "ItemList",
            numberOfItems: places.length,
            itemListElement: places.map((p, i) => ({
              "@type": "ListItem",
              position: i + 1,
              item: {
                "@type": "Place",
                name: p.name,
                url: `${base}/c/${p.id}`,
                address: {
                  "@type": "PostalAddress",
                  addressLocality: p.municipality ?? undefined,
                  addressRegion: region.name,
                  addressCountry: country.code,
                },
                geo:
                  p.lat !== null && p.lng !== null
                    ? { "@type": "GeoCoordinates", latitude: p.lat, longitude: p.lng }
                    : undefined,
              },
            })),
          },
        }}
      />

      <section className="olp-band sit-hero">
        <Link href="/situacion" className="sit-back">
          <Icon.back width={18} height={18} />
          {country.name}
        </Link>
        <h1 className="olp-h1">{t("situation.regionTitle", { region: region.name })}</h1>
        {summary ? (
          <p className="olp-lead">{t("situation.regionLead", { region: region.name, list: summary })}</p>
        ) : null}
        <p className="sit-when">{t("situation.confirm")}</p>
      </section>

      {signals.length > 0 ? (
        <section className="olp-band" aria-labelledby="sit-sig">
          <h2 id="sit-sig" className="olp-h2">{t("situation.regionSignals", { region: region.name })}</h2>
          <p className="olp-sub">{t("situation.auto")}</p>
          <Signals signals={signals} regions={[]} lang={lang} t={t} />
        </section>
      ) : null}

      {groups.map((g) => (
        <section key={g.type} className="olp-band" aria-labelledby={`sit-${g.type}`}>
          <h2 id={`sit-${g.type}`} className="olp-h2">
            {t("situation.typeIn", { type: label(g.type, 2), region: region.name })}
          </h2>
          <ul className="sit-list">
            {g.list.map((p) => (
              <li key={p.id}>
                <Link href={`/c/${p.id}`} className="sit-row" prefetch={false}>
                  <span className="sit-row-t">{p.name}</span>
                  {p.municipality ? <span className="sit-row-m">{p.municipality}</span> : null}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Shell>
  );
}
