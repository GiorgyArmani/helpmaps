"use client";

import Link from "next/link";
import { NEAR_KM } from "@/domain/area";
import { pointsNeedingHelp } from "@/domain/center";
import { regionSlug, type Signal } from "@/domain/scout";
import type { LocationType } from "@/domain/types";
import { useSiteHelpers } from "@/features/app/SiteProvider";
import type { Connected, Focus } from "@/features/area/focus";
import type { DictKey } from "@/i18n";
import { useI18n } from "@/i18n/context";
import { Icon } from "@/ui/icons";

/** Lo que alguien en una emergencia necesita encontrar. Lo que no haya, se dice. */
const ESSENTIAL: LocationType[] = ["shelter", "donation_centre", "comedor", "hospital"];
const SIGNALS_SHOWN = 5;

/** Cada reporte se abre aquí mismo: qué dice la fuente, y el enlace para leerla entera. */
function Reports({ title, signals }: { title: string; signals: Signal[] }) {
  const { t, lang } = useI18n();
  if (signals.length === 0) return null;
  return (
    <>
      <h3 className="focus-h">{title}</h3>
      <ul className="focus-signals">
        {signals.slice(0, SIGNALS_SHOWN).map((s) => (
          <li key={s.key}>
            <details className="focus-report">
              <summary className="focus-row">
                <span className="focus-row-t">
                  {s.title}
                  <small>
                    {t(`situation.topic.${s.topic}` as DictKey)}
                    {" · "}
                    {new Date(s.published_at).toLocaleDateString(lang, { day: "numeric", month: "long" })}
                  </small>
                </span>
                <Icon.chevron width={16} height={16} />
              </summary>
              <blockquote>{s.quote}</blockquote>
              <a href={s.source_url} target="_blank" rel="noopener noreferrer" className="focus-more">
                {t("focus.read", { name: s.source_name })}
                <Icon.chevron width={16} height={16} />
              </a>
            </details>
          </li>
        ))}
      </ul>
    </>
  );
}

/** La cabecera de lo que está abierto: qué ayuda hay conectada, cuál falta y qué se reporta. */
export default function FocusHead({
  focus,
  connected,
  ready,
  signals: fetched,
  onClose,
}: {
  focus: Focus;
  connected: Connected;
  /** Si los puntos ya llegaron. Antes, «no hay refugios» sería mentira. */
  ready: boolean;
  /** Las del país, o `null` mientras llegan. */
  signals: Signal[] | null;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const { regionLabel } = useSiteHelpers();

  const own = (fetched ?? []).filter(
    (s) => focus.regions.length === 0 || (s.region !== null && focus.regions.includes(s.region)),
  );
  // Primero la emergencia; el resto conserva el orden por fecha con el que llega.
  const situations = [
    ...own.filter((s) => s.topic === "emergency"),
    ...own.filter((s) => s.topic !== "emergency" && s.topic !== "help"),
  ];
  const actions = own.filter((s) => s.topic === "help");

  const all = [...connected.inside, ...connected.near];
  const needs = pointsNeedingHelp(all).length;
  const label = (type: LocationType, n: number) => t(`type.${type}${n === 1 ? "" : ".plural"}` as DictKey);
  const count = (type: LocationType) => all.filter((c) => c.type === type).length;
  const missing = ESSENTIAL.filter((type) => count(type) === 0);
  const list = (items: string[], type: "conjunction" | "disjunction") =>
    new Intl.ListFormat(lang, { type }).format(items);
  const where = list(focus.regions.map(regionLabel), "conjunction");
  const only = focus.regions.length === 1 ? focus.regions[0]! : null;

  return (
    <section className={`zonehead zonehead-s${focus.severity ?? 3}`} aria-label={focus.label}>
      <button
        type="button"
        className="listhead-back"
        onClick={onClose}
        aria-label={t("common.close")}
        title={t("common.close")}
      >
        <Icon.close />
      </button>
      <div className="zonehead-main">
        <b>{focus.label}</b>
        {ready ? (
          <span className="zonehead-meta">
            {[
              focus.severity ? t(`area.sev.${focus.severity}` as DictKey) : null,
              focus.zones.length > 0
                ? t(connected.inside.length === 1 ? "area.insideOne" : "area.insideN", { n: connected.inside.length })
                : t("focus.inRegions", { n: connected.inside.length }),
              focus.zones.length > 0 ? t("focus.near", { n: connected.near.length, km: NEAR_KM }) : null,
              needs > 0 ? t("area.insideNeeds", { n: needs }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null}
        {focus.note ? <em className="zonehead-note">{focus.note}</em> : null}

        {ready ? (
          <>
            <ul className="focus-types">
              {ESSENTIAL.filter((type) => count(type) > 0).map((type) => (
                <li key={type}>
                  <b>{count(type)}</b> {label(type, count(type)).toLocaleLowerCase(lang)}
                </li>
              ))}
            </ul>
            {missing.length > 0 ? (
              <p className="focus-missing">
                {t("focus.missing", {
                  types: list(missing.map((type) => label(type, 2).toLocaleLowerCase(lang)), "disjunction"),
                })}
              </p>
            ) : null}
          </>
        ) : (
          <div className="skel focus-skel" />
        )}
        {fetched === null ? <div className="skel focus-skel" /> : null}
        <Reports
          title={focus.regions.length > 0 ? t("situation.regionSignals", { region: where }) : t("news.title")}
          signals={situations}
        />
        <Reports
          title={focus.regions.length > 0 ? t("focus.actions", { region: where }) : t("situation.topic.help")}
          signals={actions}
        />
        {own.length > 0 ? (
          <Link href={only ? `/situacion/${regionSlug(only)}` : "/situacion"} className="focus-more">
            {t("focus.more")}
            <Icon.chevron width={16} height={16} />
          </Link>
        ) : null}
      </div>
    </section>
  );
}
