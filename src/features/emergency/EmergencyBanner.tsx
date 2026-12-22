"use client";

import { Icon } from "@/ui/icons";
import { useSiteHelpers } from "@/features/app/SiteProvider";
import { useI18n } from "@/i18n/context";
import { activeEvents, type EmergencyEvent } from "@/domain/emergencyEvents";

/**
 * Las emergencias en curso, sobre el mapa.
 *
 * El renglón cerrado las NOMBRA a todas —ninguna queda escondida tras la primera— y al
 * tocarlo se abre el detalle. `<details>` nativo: teclado y lector de pantalla incluidos.
 */
export default function EmergencyBanner({ events }: { events: EmergencyEvent[] }) {
  const { t } = useI18n();
  const { regionLabel } = useSiteHelpers();
  const active = activeEvents(events);
  const only = active.length === 1 ? active[0]! : null;
  if (active.length === 0) return null;

  const place = (e: EmergencyEvent) =>
    e.regions.length ? e.regions.map(regionLabel).join(", ") : t("events.country");

  const head = (
    <>
      <Icon.alert />
      <span className="embanner-item">
        <b>{only ? only.name : t("events.many", { n: active.length })}</b>
        <span className="embanner-sub">
          {only ? place(only) : active.map((e) => e.name).join(" · ")}
        </span>
      </span>
    </>
  );

  // Una sola y sin mensaje: no hay nada que desplegar.
  if (only && !only.message) return <div className="embanner embanner-row">{head}</div>;

  return (
    <details className="embanner">
      <summary className="embanner-row">
        {head}
        <Icon.chevron className="embanner-chev" />
      </summary>
      <ul className="embanner-list">
        {active.map((e) => (
          <li key={e.id} className="embanner-item">
            {only ? null : (
              <>
                <b>{e.name}</b>
                <span>{place(e)}</span>
              </>
            )}
            {e.message ? <p>{e.message}</p> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
