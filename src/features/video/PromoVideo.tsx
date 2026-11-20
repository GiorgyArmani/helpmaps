"use client";

import { useState } from "react";
import { PROMO_VIDEO } from "@/content/video";

/**
 * El video sin el peso de YouTube hasta que alguien lo pide.
 *
 * Un `<iframe>` de YouTube son ~1 MB de JavaScript y varias conexiones a Google en cuanto
 * se pinta, lo vea la persona o no. Aquí se pinta la miniatura —nuestra, 40 KB— con el botón
 * de reproducir, y sólo al tocarlo entra el reproductor, ya arrancando. La miniatura se
 * queda debajo mientras carga: no hay hueco en blanco.
 */
export default function PromoVideo({ playLabel, className }: { playLabel: string; className?: string }) {
  const [playing, setPlaying] = useState(false);
  const v = PROMO_VIDEO;

  return (
    <div className={className ? `pv ${className}` : "pv"}>
      {/* eslint-disable-next-line @next/next/no-img-element -- local, fixed 16:9 asset; the box reserves its space */}
      <img src={v.thumb} alt="" className="pv-img" width={1280} height={720} loading="lazy" decoding="async" />
      {playing ? (
        <iframe
          className="pv-frame"
          src={`https://www.youtube-nocookie.com/embed/${v.id}?autoplay=1&rel=0&playsinline=1`}
          title={v.title}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          referrerPolicy="strict-origin-when-cross-origin"
        />
      ) : (
        <button type="button" className="pv-play" onClick={() => setPlaying(true)} aria-label={`${playLabel}: ${v.title}`}>
          <span className="pv-play-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28">
              <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor" />
            </svg>
          </span>
        </button>
      )}
    </div>
  );
}
