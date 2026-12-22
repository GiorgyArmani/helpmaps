import type { ReactNode } from "react";
import Link from "next/link";
import { BRAND, COUNTRY } from "@/config";
import type { DictKey, Translate } from "@/i18n";
import { Icon } from "@/ui/icons";
import { CookiePrefsLink } from "@/features/consent/CookieConsent";
import { regionSlug, TOPICS, type Signal, type Topic } from "@/domain/scout";
import "../organizaciones/orgs.css";
import "./situacion.css";

const TOPIC_ICON: Record<Topic, keyof typeof Icon> = {
  emergency: "alert",
  services: "waves",
  health: "hospital",
  food: "meal",
  mobility: "users",
  help: "heart",
};

export interface RegionInfo {
  code: string;
  name: string;
}

/** Datos para buscadores y asistentes. Se escapa `<`: los titulares vienen de fuera. */
export function JsonLd({ data }: { data: Record<string, unknown> }) {
  const json = JSON.stringify({ "@context": "https://schema.org", ...data }).replace(/</g, "\\u003c");
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} />;
}

export function Shell({ t, children }: { t: Translate; children: ReactNode }) {
  return (
    <main className="olp sit">
      <header className="olp-top">
        <Link href="/" className="olp-brand">
          <span className="olp-logo" aria-hidden="true">
            {BRAND.logo ? (
              // eslint-disable-next-line @next/next/no-img-element -- un asset estático
              <img src={BRAND.logo} alt="" />
            ) : (
              BRAND.emoji || COUNTRY.code.slice(0, 1)
            )}
          </span>
          <span className="olp-brand-n">{BRAND.name}</span>
        </Link>
        <Link href="/" className="olp-toplink">
          {t("orgs.toMap")}
          <Icon.chevron width={16} height={16} />
        </Link>
      </header>
      {children}
      <footer className="sit-foot">
        <Link href="/situacion">{t("situation.nav")}</Link>
        <Link href="/organizaciones">{t("home.footOrgs")}</Link>
        <Link href="/docs/privacidad">{t("footer.privacy")}</Link>
        <Link href="/docs/terminos">{t("footer.terms")}</Link>
        <CookiePrefsLink className="olp-foot-cookie" label={t("footer.cookies")} />
      </footer>
    </main>
  );
}

/** Las señales por tema. Cada una lleva a donde se publicó. */
export function Signals({ signals, regions, lang, t }: { signals: Signal[]; regions: RegionInfo[]; lang: string; t: Translate }) {
  return (
    <>
      {TOPICS.map((topic) => {
        const list = signals.filter((s) => s.topic === topic);
        if (list.length === 0) return null;
        const Glyph = Icon[TOPIC_ICON[topic]];
        return (
          <section key={topic} className="sit-group">
            <h3 className="sit-h3">
              <Glyph width={20} height={20} aria-hidden="true" />
              {t(`situation.topic.${topic}` as DictKey)}
            </h3>
            <ul className="sit-list">
              {list.map((s) => {
                const region = regions.find((r) => r.code === s.region)?.name;
                return (
                  <li key={s.key}>
                    <a href={s.source_url} target="_blank" rel="noopener noreferrer" className="sit-row">
                      <span className="sit-row-t">{s.title}</span>
                      <span className="sit-row-m">
                        {region ? `${region}, ` : null}
                        <time dateTime={s.published_at}>
                          {new Date(s.published_at).toLocaleDateString(lang, { day: "numeric", month: "long" })}
                        </time>
                        {`. ${t("situation.source", { name: s.source_name })}`}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </>
  );
}

export function RegionLinks({ regions }: { regions: (RegionInfo & { count: number })[] }) {
  return (
    <ul className="sit-regions">
      {regions.map((r) => (
        <li key={r.code}>
          <Link href={`/situacion/${regionSlug(r.code)}`} className="sit-region">
            <span>{r.name}</span>
            <span className="sit-region-n">{r.count}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
