"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { PROMO_VIDEO } from "@/content/video";
import { useI18n } from "@/i18n/context";
import { useSite } from "@/features/app/SiteProvider";
import { useConsent } from "@/features/consent/consent";
import { Icon } from "@/ui/icons";
import PromoVideo from "./PromoVideo";

// Donde la persona está a mitad de algo (entrar, recuperar la cuenta, una invitación) o
// trabajando (admin), un aviso encima estorba. Sale en la siguiente página que abra.
const SKIP = ["/admin", "/login", "/registro", "/recuperar", "/reset", "/invitacion"];

function seen(): boolean {
  try {
    return localStorage.getItem(PROMO_VIDEO.seenKey) === "1";
  } catch {
    // Sin almacenamiento no se puede recordar que ya se cerró: mejor no salir que salir en
    // cada página.
    return true;
  }
}

function markSeen() {
  try {
    localStorage.setItem(PROMO_VIDEO.seenKey, "1");
  } catch {}
}

/**
 * El aviso del video: una vez por navegador, al entrar a HelpMaps.
 *
 * Espera a que esté contestado el aviso de cookies —que es el mismo tipo de tarjeta
 * centrada—: dos velos apilados son una pared, y el de cookies tiene que contestarse primero.
 * Se cierra con «Cerrar», con Escape o tocando el velo, y cualquiera lo da por visto.
 */
export default function VideoAnnouncement() {
  const site = useSite();
  const { t } = useI18n();
  const consent = useConsent();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const consentPending = Boolean(site.integrations.analytics.ga) && consent === null;
  const skip = SKIP.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  useEffect(() => {
    if (consentPending || skip || seen()) return;
    // Un instante después de pintar: que se vea dónde se ha entrado antes del aviso.
    const id = window.setTimeout(() => setOpen(true), 600);
    return () => window.clearTimeout(id);
  }, [consentPending, skip]);

  useEffect(() => {
    if (open) ref.current?.querySelector<HTMLElement>("button")?.focus();
  }, [open]);

  if (!open) return null;

  const close = () => {
    markSeen();
    setOpen(false);
  };

  const share = async () => {
    const text = t("video.shareText");
    if (navigator.share) {
      try {
        await navigator.share({ title: PROMO_VIDEO.title, text, url: PROMO_VIDEO.url });
      } catch {}
      return;
    }
    try {
      await navigator.clipboard.writeText(`${text} ${PROMO_VIDEO.url}`);
      setCopied(true);
    } catch {
      window.open(PROMO_VIDEO.url, "_blank", "noopener");
    }
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") return close();
    if (e.key !== "Tab" || !ref.current) return;
    const items = [...ref.current.querySelectorAll<HTMLElement>("button, iframe")];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="ck-scrim va-scrim" onClick={(e) => e.target === e.currentTarget && close()}>
      <div ref={ref} className="ck va" role="dialog" aria-modal="true" aria-labelledby="va-title" onKeyDown={onKey}>
        <PromoVideo playLabel={t("video.play")} className="va-video" />
        <div className="va-body">
          <h2 id="va-title" className="va-title">
            {t("video.title")}
          </h2>
          <p className="va-text">{t("video.text", { platform: site.brand.platform })}</p>
          <div className="ck-actions">
            <button type="button" className="btng btnsm ck-btn" onClick={share}>
              <Icon.share width={16} height={16} aria-hidden="true" />
              {copied ? t("video.copied") : t("video.share")}
            </button>
            <button type="button" className="btnp btnsm ck-btn va-close" onClick={close}>
              {t("video.close")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
