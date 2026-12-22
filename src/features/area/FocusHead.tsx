"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { FeatureCollection, Point } from "geojson";
import { fetchSignals } from "@/data/signals";
import { NEAR_KM, splitByZones } from "@/domain/area";
import { pointsNeedingHelp } from "@/domain/center";
import { regionSlug, type Signal } from "@/domain/scout";
import type { LocationType } from "@/domain/types";
import { useSiteHelpers } from "@/features/app/SiteProvider";
import type { Connected, Focus } from "@/features/area/focus";
import type { DictKey } from "@/i18n";
import { useI18n } from "@/i18n/context";
import { getSupabase } from "@/lib/supabase/client";
import { Icon } from "@/ui/icons";

/** Lo que alguien en una emergencia necesita encontrar. Lo que no haya, se dice. */
const ESSENTIAL: LocationType[] = ["shelter", "donation_centre", "comedor", "hospital"];
const SIGNALS_SHOWN = 3;

/** La cabecera de lo que está abierto: qué ayuda hay conectada, cuál falta y qué se reporta. */
export default function FocusHead({
  focus,
  connected,
  emergencyId,
  firesUrl,
  firesOn,
  onFires,
  onClose,
}: {
  focus: Focus;
  connected: Connected;
  emergencyId: string | null;
  /** La capa de focos de este despliegue, si la declara. */
  firesUrl: string | null;
  firesOn: boolean;
  onFires: () => void;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const { regionLabel } = useSiteHelpers();
  // `null` = todavía no se sabe. Quien monta esto le da `key={focus.key}`: otra zona, otro estado.
  const [signals, setSignals] = useState<Signal[] | null>(null);
  const [fires, setFires] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    const sb = getSupabase();
    void (sb && emergencyId ? fetchSignals(sb, emergencyId) : Promise.resolve([])).then((all) => {
      if (!alive) return;
      const own = all.filter(
        (s) => focus.regions.length === 0 || (s.region !== null && focus.regions.includes(s.region)),
      );
      // Primero la emergencia; el resto conserva el orden por fecha con el que llega.
      setSignals([...own.filter((s) => s.topic === "emergency"), ...own.filter((s) => s.topic !== "emergency")]);
    });
    if (firesUrl && focus.zones.length > 0) {
      fetch(firesUrl)
        .then((r) => (r.ok ? (r.json() as Promise<FeatureCollection<Point>>) : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((geo) => {
          const points = geo.features.map(({ geometry: { coordinates: c } }) => ({ lat: c[1]!, lng: c[0]! }));
          const { inside, near } = splitByZones(focus.zones, points);
          if (alive) setFires(inside.length + near.length);
        })
        // Sin satélite no se dice nada: un «0 focos» aquí sería inventado.
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [focus, emergencyId, firesUrl]);

  const all = [...connected.inside, ...connected.near];
  const needs = pointsNeedingHelp(all).length;
  const label = (type: LocationType, n: number) => t(`type.${type}${n === 1 ? "" : ".plural"}` as DictKey);
  const count = (type: LocationType) => all.filter((c) => c.type === type).length;
  const missing = ESSENTIAL.filter((type) => count(type) === 0);
  const list = (items: string[], type: "conjunction" | "disjunction") =>
    new Intl.ListFormat(lang, { type }).format(items);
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
        {focus.note ? <em className="zonehead-note">{focus.note}</em> : null}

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

        {fires ? (
          <button type="button" className="focus-row" aria-pressed={firesOn} onClick={onFires}>
            <span className="focus-row-t">{t(fires === 1 ? "focus.fireOne" : "focus.fires", { n: fires, km: NEAR_KM })}</span>
            <span className="focus-row-act">{t(firesOn ? "focus.hide" : "focus.show")}</span>
          </button>
        ) : null}

        {signals === null ? <div className="skel focus-skel" /> : null}
        {signals && signals.length > 0 ? (
          <>
            <h3 className="focus-h">
              {focus.regions.length > 0
                ? t("situation.regionSignals", { region: list(focus.regions.map(regionLabel), "conjunction") })
                : t("news.title")}
            </h3>
            <ul className="focus-signals">
              {signals.slice(0, SIGNALS_SHOWN).map((s) => (
                <li key={s.key}>
                  <a href={s.source_url} target="_blank" rel="noopener noreferrer" className="focus-row">
                    <span className="focus-row-t">
                      {s.title}
                      <small>
                        {new Date(s.published_at).toLocaleDateString(lang, { day: "numeric", month: "long" })}
                        {`. ${t("situation.source", { name: s.source_name })}`}
                      </small>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
            <Link href={only ? `/situacion/${regionSlug(only)}` : "/situacion"} className="focus-more">
              {t("focus.more")}
              <Icon.chevron width={16} height={16} />
            </Link>
          </>
        ) : null}
      </div>
    </section>
  );
}
