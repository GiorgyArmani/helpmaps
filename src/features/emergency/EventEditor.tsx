"use client";

import { useState } from "react";
import { Button, Field, Input, Notice, Select, TextArea } from "@/ui/primitives";
import { Icon } from "@/ui/icons";
import { useSite, useSiteHelpers } from "@/features/app/SiteProvider";
import { useI18n } from "@/i18n/context";
import type { DictKey } from "@/i18n";
import { getSupabase } from "@/lib/supabase/client";
import { saveEmergencyEvents } from "@/data/emergencies";
import { zoneId } from "@/domain/area";
import { HAZARDS, type EmergencyEvent, type Hazard } from "@/domain/emergencyEvents";

/** Las emergencias del país: anunciar, ordenar por prioridad, corregir y terminar. */
export default function EventEditor({
  emergencyId,
  events,
  onEvents,
}: {
  /** La fila cuyo `events` se escribe. Null en un despliegue servido por preset. */
  emergencyId: string | null;
  events: EmergencyEvent[];
  onEvents: (next: EmergencyEvent[]) => void;
}) {
  const { t } = useI18n();
  const site = useSite();
  const { regionLabel } = useSiteHelpers();
  /** `id` vacío = nueva. */
  const [draft, setDraft] = useState<EmergencyEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  if (!emergencyId) return <Notice tone="info">{t("events.noRow")}</Notice>;

  async function persist(next: EmergencyEvent[]) {
    const sb = getSupabase();
    if (!sb || !emergencyId) return;
    setBusy(true);
    setFailed(false);
    try {
      await saveEmergencyEvents(sb, emergencyId, next);
      onEvents(next);
      setDraft(null);
    } catch (err) {
      console.error("[events]", err);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const error = failed ? <Notice tone="danger">{t("events.saveError")}</Notice> : null;

  if (draft) {
    const toggleRegion = (code: string) =>
      setDraft({
        ...draft,
        regions: draft.regions.includes(code)
          ? draft.regions.filter((c) => c !== code)
          : [...draft.regions, code],
      });

    const save = () => {
      const event = {
        ...draft,
        name: draft.name.trim(),
        message: draft.message?.trim() || undefined,
      };
      if (event.id) {
        void persist(events.map((e) => (e.id === event.id ? event : e)));
      } else {
        const id = zoneId(event.name, new Set(events.map((e) => e.id)));
        void persist([...events, { ...event, id }]);
      }
    };

    return (
      <div className="zoneform">
        {error}
        <Field label={t("events.name")}>
          <Input
            value={draft.name}
            placeholder={t("events.namePlaceholder")}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </Field>
        <Field label={t("events.hazard")}>
          <Select
            value={draft.hazard}
            onChange={(e) => setDraft({ ...draft, hazard: e.target.value as Hazard })}
          >
            {HAZARDS.map((h) => (
              <option key={h} value={h}>
                {t(`events.hazard.${h}` as DictKey)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("events.message")} optional hint={t("events.messageHint")}>
          <TextArea
            rows={3}
            value={draft.message ?? ""}
            onChange={(e) => setDraft({ ...draft, message: e.target.value })}
          />
        </Field>
        <fieldset className="zonesev">
          <legend>{t("events.where")}</legend>
          <p className="zonehint">{t("events.whereHint")}</p>
          <div className="evregions">
            {site.country.regions.map((r) => (
              <label key={r.code}>
                <input
                  type="checkbox"
                  checked={draft.regions.includes(r.code)}
                  onChange={() => toggleRegion(r.code)}
                />
                {r.name}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="zoneacts">
          <Button block loading={busy} disabled={!draft.name.trim()} onClick={save}>
            {draft.id ? t("common.save") : t("events.announce")}
          </Button>
          <Button variant="ghost" block disabled={busy} onClick={() => setDraft(null)}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  const active = events.filter((e) => e.active);
  const ended = events.filter((e) => !e.active);

  const row = (event: EmergencyEvent, first: boolean) => (
    <div key={event.id} className="zonerow evrow">
      <span
        className={`zonedot${event.active ? " zonedot-s3" : ""}`}
        aria-hidden="true"
      />
      <div className="zonerow-main">
        <b>{event.name}</b>
        <span className="zonerow-meta">
          {t(`events.hazard.${event.hazard}` as DictKey)} ·{" "}
          {event.regions.length ? event.regions.map(regionLabel).join(", ") : t("events.country")}
        </span>
        {event.message ? <span className="zonerow-meta">{event.message}</span> : null}
        <div className="evacts">
          {event.active && !first ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => void persist([event, ...events.filter((e) => e.id !== event.id)])}
            >
              {t("events.first")}
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy} onClick={() => setDraft(event)}>
            {t("common.edit")}
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void persist(
                events.map((e) => (e.id === event.id ? { ...e, active: !e.active } : e)),
              )
            }
          >
            {event.active ? t("events.end") : t("events.resume")}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="zonelist">
      <p className="zoneintro">{t("events.intro")}</p>
      {error}
      {active.length === 0 ? <p className="zoneempty">{t("events.empty")}</p> : null}
      {active.map((e, i) => row(e, i === 0))}
      <button
        type="button"
        className="addbtn"
        disabled={busy}
        onClick={() =>
          setDraft({ id: "", name: "", hazard: "other", regions: [], active: true })
        }
      >
        <Icon.plus />
        {t("events.new")}
      </button>
      {ended.length > 0 ? (
        <>
          <h3 className="evended">{t("events.ended")}</h3>
          {ended.map((e) => row(e, false))}
        </>
      ) : null}
    </div>
  );
}
