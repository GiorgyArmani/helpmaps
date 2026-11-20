/**
 * El video de HelpMaps — 3.er lugar en la categoría Digital del concurso Ideas del IESA y
 * premio VeneEmergencia (noviembre de 2026).
 *
 * Va en `/inicio` y en un aviso que sale UNA vez por navegador al entrar (ver
 * `features/video/VideoAnnouncement.tsx`). Para cambiar de video se cambia `id` y `seenKey`
 * —con una clave nueva el aviso vuelve a salir a todo el mundo— y la miniatura en `public/`.
 *
 * La miniatura se sirve desde nuestro dominio: YouTube no recibe nada hasta que la persona
 * toca «Reproducir», y entonces por `youtube-nocookie.com`.
 */
export const PROMO_VIDEO = {
  id: "u_j-ZFHZp88",
  title: "HelpMaps Venezuela: el futuro de la respuesta ante emergencias",
  thumb: "/video/helpmaps-iesa.webp",
  url: "https://youtu.be/u_j-ZFHZp88",
  seenKey: "hm:video:iesa-2026",
} as const;
