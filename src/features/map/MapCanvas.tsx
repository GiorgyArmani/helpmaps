"use client";

import { useCallback, useEffect, useRef, useState } from "react";
// `MarkerClusterGroup` viene de @types/leaflet.markercluster, que AUMENTA el módulo
// "leaflet" en vez de exportar lo suyo. Este import es SOLO de tipos —no emite nada— para
// traer esa declaración sin arrastrar Leaflet al bundle del servidor: el plugin se carga
// en tiempo de ejecución dentro del efecto, después de Leaflet, como todo lo que toca
// `window`.
import type {} from "leaflet.markercluster";
import type {
  Map as LeafletMap,
  LayerGroup,
  LeafletMouseEvent,
  Marker,
  DivIconOptions,
  MarkerClusterGroup,
} from "leaflet";
import "leaflet/dist/leaflet.css";
// Posicionamiento y animación de los grupos. NO se importa `MarkerCluster.Default.css`:
// ese es el aspecto por defecto del plugin, y acá el badge lo dibuja `clusterPinHtml`.
import "leaflet.markercluster/dist/MarkerCluster.css";
import type { Center } from "@/domain/types";
import type { IntensityContour, Quake } from "@/domain/hazard";
import type { GeoJsonObject } from "geojson";
import type { AffectedZone } from "@/domain/area";
import type { GraphLink, HeatSpot } from "@/domain/heat";
import { ringCenter } from "@/domain/area";
import { zoneColor, zoneFillOpacity } from "@/features/map/zoneStyle";
import type { EmergencyLayer } from "@/domain/layers";
import { coveragePins, hasCoords, hasNeed, statusOf } from "@/domain/center";
import { MAPCFG, pinTypes, typeStyle } from "@/config";
import { intensityBand } from "@/domain/hazard";
import { clusterPinHtml, glyphSvg } from "@/features/map/pinGlyphs";
import { alertColor, quakePopupHtml, quakeRadius } from "@/features/hazard/quakeMarkers";
import { Icon } from "@/ui/icons";
import { rememberFix } from "@/features/nearby/useMyLocation";
import { currentGuide, useGuide } from "@/features/guide/guide";
import { useI18n } from "@/i18n/context";
import type { DictKey } from "@/i18n";
import { useSite, useSiteHelpers } from "@/features/app/SiteProvider";

interface Props {
  /** Points with coordinates. Never a digital initiative — those come in `digital`. */
  centers: Center[];
  /** Initiatives with no seat, drawn as a coverage ring on each served region. */
  digital: Center[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Region code currently filtered; drives the viewport. */
  region: string | null;
  /** Seismic events to plot, already capped and ordered. */
  quakes: Quake[];
  /** MMI contours of the principal event — the affected zone. */
  contours: IntensityContour[];
  /** Which hazard overlays are switched on right now. */
  layers: { epicenters: boolean; intensity: boolean };
  /** Extra overlays this emergency declares, and which of them are switched on. */
  extra: EmergencyLayer[];
  extraOn: Record<string, boolean>;
  /** The point being placed in the staff form, or null when nothing is being edited. */
  draftPin: { lat: number; lng: number } | null;
  /** Fired when the draft pin is dragged, so the form's coordinates follow it. */
  onDraftPinMove: (at: { lat: number; lng: number }) => void;
  /** Zonas afectadas publicadas por esta emergencia. */
  zones: AffectedZone[];
  /** Si la capa de zonas está encendida. */
  showZones: boolean;
  /**
   * El anillo que el equipo está dibujando AHORA, o null cuando no se dibuja nada.
   *
   * Mientras no sea null, un toque en el mapa añade un vértice y cada vértice se puede
   * arrastrar. Es la única parte del mapa que ESCRIBE, y por eso se entra a ella a
   * propósito desde el panel en vez de estar siempre viva: en un mapa donde cualquiera
   * toca para ver una ficha, un clic que además dibuja es una trampa.
   */
  draftRing: [number, number][] | null;
  onDraftRingChange: (ring: [number, number][]) => void;
  /** La zona que se está editando: no se pinta dos veces mientras se dibuja encima. */
  editingZoneId: string | null;
  /** Abrir una zona: quién hay dentro y qué está pasando ahí. */
  onZoneSelect: (zone: AffectedZone) => void;
  /** El mapa de calor de lo que se reporta. Vacío si la capa está apagada. */
  heat: HeatSpot[];
  onHeatSelect: (code: string) => void;
  /** Las líneas del grafo: qué estados une cada emergencia. */
  links: GraphLink[];
  /** Lo abierto ahora mismo: sus zonas se marcan más gruesas y el mapa encuadra `bounds`. */
  focus: { key: string; zoneIds: string[]; bounds: [number, number][] } | null;
}

/**
 * The map.
 *
 * Leaflet + OpenStreetMap: no API key, no quota, and no third party learning who is
 * looking for help. Leaflet is imported dynamically because it touches `window`.
 *
 * Markers are white pills with the type glyph, the treatment the original app arrived
 * at: they read as part of the map instead of as UI pasted over it, and they stay
 * legible over any tile colour. Names appear as haloed labels once you are zoomed in
 * enough that they do not collide.
 *
 * Clustering is a hand-rolled grid, not a plugin: at country zoom the only useful
 * question is "how much is around here", and a grid answers it in one pass over an
 * array already in memory.
 */
/**
 * GeoJSON de capas, cacheado por URL mientras dure la pestaña.
 *
 * Apagar y volver a encender una capa volvía a descargarla entera. Con el conjunto de
 * edificios dañados eso son 2,7 MB por cada vez que alguien duda y toca dos veces el
 * mismo interruptor, sobre la conexión que esta aplicación da por supuesta.
 *
 * Se guarda la PROMESA, no el resultado: dos capas que apunten al mismo archivo, o dos
 * clics seguidos, comparten una sola descarga en vuelo en vez de lanzar dos.
 */
const geoCache = new Map<string, Promise<GeoJsonObject>>();

function loadGeoJson(url: string): Promise<GeoJsonObject> {
  const hit = geoCache.get(url);
  if (hit) return hit;
  const pending = fetch(url).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<GeoJsonObject>;
  });
  // Un fallo no se cachea: la próxima vez que alguien lo encienda, se vuelve a intentar.
  pending.catch(() => geoCache.delete(url));
  geoCache.set(url, pending);
  return pending;
}

/** El zoom a partir del cual los pines tienen sitio para llevar su nombre al lado. */
const LABEL_ZOOM = 14;

/**
 * A partir de acá, una zona afectada deja de rellenarse y se queda en su contorno.
 *
 * El relleno existe para VER la zona de lejos, en el encuadre del país. Pasado el nivel de
 * municipio la zona ya no cabe en la pantalla: el relleno deja de dibujar una forma y pasa
 * a ser un filtro de color sobre las calles, los nombres y los propios puntos de ayuda —
 * justo lo que alguien que ya está dentro abrió el mapa para leer.
 */
const ZONE_NEAR_ZOOM = 11;

/**
 * El pin de un punto: pastilla blanca, glifo del tipo, y el corazón si pide algo ahora.
 *
 * Extraído a una función para que la selección pueda repintar UN marcador sin reconstruir
 * la capa entera — que es lo que permite tener el índice por id.
 */
function pinIcon(center: Center, selected: boolean): DivIconOptions {
  const style = typeStyle(center.type);
  const closed = statusOf(center) === "cerrado";
  const needs = hasNeed(center) && !closed;
  return {
    className: "mkwrap",
    html:
      `<span class="mk${selected ? " mk-on" : ""}${closed ? " mk-closed" : ""}">` +
      `<span class="mkico" style="color:${selected ? "#fff" : style.color}">` +
      `${glyphSvg(style.icon, 12)}</span>` +
      // The heart marks a point that is asking for something right now: the map's whole
      // job is making that visible without a tap.
      (needs ? `<span class="mkn">${heart(selected ? "#fff" : "#c98a2e")}</span>` : "") +
      `</span>`,
    iconSize: [0, 0],
  };
}

/**
 * The coverage ring of a digital initiative: same pill as a pin, dashed, no heart. It
 * sits on a region's centroid and is deliberately not a pin — nobody should read it as
 * a place to travel to.
 */
function coverageIcon(center: Center, selected: boolean): DivIconOptions {
  const style = typeStyle(center.type);
  return {
    className: "mkwrap",
    html:
      `<span class="mk mk-digital${selected ? " mk-on" : ""}" style="color:${style.color}">` +
      `<span class="mkico" style="color:${selected ? "#fff" : style.color}">` +
      `${glyphSvg(style.icon, 12)}</span></span>`,
    iconSize: [0, 0],
  };
}

/** Un nodo del grafo: el nombre, y cuánto pasa y cuánto se hace. El texto completo va en `title`. */
function areaIcon(L: typeof import("leaflet"), name: string, spots: HeatSpot[]) {
  const node = document.createElement("span");
  node.className = "areanode";
  const label = document.createElement("b");
  label.textContent = name;
  node.append(label);
  for (const [kind, glyph] of [["situations", "alert"], ["actions", "heart"]] as const) {
    const n = spots.reduce((sum, s) => sum + s[kind], 0);
    if (n > 0) node.insertAdjacentHTML("beforeend", `<span class="areanode-${kind}">${glyphSvg(glyph, 13)}${n}</span>`);
  }
  return L.divIcon({ className: "areanode-wrap", html: node, iconSize: [0, 0] });
}

export default function MapCanvas({
  centers,
  digital,
  selectedId,
  onSelect,
  region,
  quakes,
  contours,
  layers,
  extra,
  extraOn,
  draftPin,
  onDraftPinMove,
  zones,
  showZones,
  draftRing,
  onDraftRingChange,
  editingZoneId,
  onZoneSelect,
  focus,
  heat,
  onHeatSelect,
  links,
}: Props) {
  const site = useSite();
  const helpers = useSiteHelpers();
  const { t, lang } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  // Un grupo de clusters por tipo de punto. Se crean una vez, con el mapa.
  const clustersRef = useRef<Record<string, MarkerClusterGroup> | null>(null);
  // Los marcadores por id, para poder repintar solo el que cambió de selección en vez de
  // reconstruir los setecientos.
  const markersRef = useRef<Record<string, import("leaflet").Marker>>({});
  // Las iniciativas digitales, en su propio grupo: varias que atienden la misma región
  // caen en el MISMO centroide, y sólo un grupo con abanico las deja abrir una a una.
  const digitalRef = useRef<MarkerClusterGroup | null>(null);
  // Un marcador por región atendida, así que aquí cada id tiene una lista.
  const digitalMarkersRef = useRef<Record<string, import("leaflet").Marker[]>>({});
  const labelsRef = useRef(false);
  // La selección pintada ahora mismo. `draw` la lee de acá en vez de depender de ella, para
  // no reconstruir la capa entera cada vez que alguien toca un pin.
  const selectedRef = useRef<string | null>(null);
  const hazardRef = useRef<LayerGroup | null>(null);
  // Las zonas afectadas publicadas, y aparte el anillo que se está dibujando.
  const zoneRef = useRef<LayerGroup | null>(null);
  const drawRef = useRef<LayerGroup | null>(null);
  // «Cómo llegar»: la ruta y la persona, encima de todo lo demás.
  const guideRef = useRef<LayerGroup | null>(null);
  const guideFitRef = useRef<string | null>(null);
  // Las capas propias de la emergencia, montadas por id.
  const overlayRef = useRef<LayerGroup | null>(null);
  const mountedRef = useRef<Record<string, import("leaflet").Layer>>({});
  const meRef = useRef<import("leaflet").Marker | null>(null);
  const draftRef = useRef<import("leaflet").Marker | null>(null);
  const selectRef = useRef(onSelect);
  // Same trick as `selectRef`: the drag handler is bound once when the marker is built,
  // so it has to read the CURRENT callback rather than the one captured that render.
  const draftMoveRef = useRef(onDraftPinMove);
  // Mismo motivo: el `click` del mapa y el `dragend` de cada vértice se enganchan una vez
  // y tienen que escribir sobre el anillo VIGENTE, no sobre el que había al engancharse.
  const ringRef = useRef<[number, number][] | null>(draftRing);
  const ringChangeRef = useRef(onDraftRingChange);
  const zoneSelectRef = useRef(onZoneSelect);
  const heatSelectRef = useRef(onHeatSelect);
  const [ready, setReady] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState(false);

  // Kept in a ref so a marker's click handler always calls the CURRENT callback without
  // every marker being torn down and rebuilt when the parent re-renders.
  useEffect(() => {
    selectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    draftMoveRef.current = onDraftPinMove;
  }, [onDraftPinMove]);

  useEffect(() => {
    ringRef.current = draftRing;
    ringChangeRef.current = onDraftRingChange;
  }, [draftRing, onDraftRingChange]);

  useEffect(() => {
    zoneSelectRef.current = onZoneSelect;
    heatSelectRef.current = onHeatSelect;
  }, [onZoneSelect, onHeatSelect]);

  // ── init ────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let map: LeafletMap | null = null;

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !containerRef.current || mapRef.current) return;

      map = L.map(containerRef.current, {
        center: site.country.geo.center,
        zoom: site.country.geo.zoom,
        zoomControl: false,
        attributionControl: true,
      });

      L.tileLayer(MAPCFG.tiles.url, {
        attribution: MAPCFG.tiles.attribution,
        subdomains: MAPCFG.tiles.subdomains ?? "abc",
        maxZoom: MAPCFG.tiles.maxZoom,
      }).addTo(map);
      // Drop Leaflet's own "Leaflet" prefix: the tile licence attribution stays, the
      // library plug does not need the pixels on a phone.
      map.attributionControl.setPrefix("");

      // Added BEFORE the pin layer so the seismic overlay paints underneath it. The
      // shaking is context; the shelters are the answer, and the answer stays on top.
      // Orden de pintado, de abajo hacia arriba: mapa base, capas de la emergencia, capa
      // sísmica, pines. El temblor y los daños son contexto; los puntos de ayuda son la
      // respuesta, y la respuesta va siempre encima.
      // Las zonas van abajo del todo: son el contexto más ancho de la pantalla, y una
      // mancha de país entero por encima de una capa de daño la borraría.
      zoneRef.current = L.layerGroup().addTo(map);
      overlayRef.current = L.layerGroup().addTo(map);
      hazardRef.current = L.layerGroup().addTo(map);
      // El anillo en edición, encima de todo lo que se dibuja: se está tocando.
      drawRef.current = L.layerGroup().addTo(map);
      guideRef.current = L.layerGroup().addTo(map);

      // El plugin se carga después de Leaflet porque se engancha a su namespace.
      await import("leaflet.markercluster");

      const groups: Record<string, MarkerClusterGroup> = {};
      for (const type of pinTypes()) {
        groups[type] = L.markerClusterGroup({
          chunkedLoading: true,
          maxClusterRadius: 55,
          showCoverageOnHover: false,
          // Dos puntos exactamente encima se abren en abanico al máximo zoom, en vez de
          // dejar uno inalcanzable debajo del otro.
          spiderfyOnMaxZoom: true,
          // Respeta `config/map.ts`: por debajo de ese zoom se agrupa, a partir de ahí no.
          disableClusteringAtZoom: MAPCFG.cluster.enabled ? MAPCFG.cluster.maxZoom : 0,
          iconCreateFunction: (cluster) =>
            L.divIcon({
              className: "mkwrap",
              html: clusterPinHtml(type, cluster.getChildCount()),
              iconSize: [0, 0],
            }),
        }).addTo(map);
      }
      clustersRef.current = groups;

      // Después de los grupos por tipo, para que pinte encima: un aro de cobertura sobre
      // un centroide no debe quedar enterrado bajo el clúster de los refugios de al lado.
      digitalRef.current = L.markerClusterGroup({
        chunkedLoading: true,
        maxClusterRadius: 30,
        showCoverageOnHover: false,
        spiderfyOnMaxZoom: true,
        disableClusteringAtZoom: MAPCFG.cluster.enabled ? MAPCFG.cluster.maxZoom : 0,
        iconCreateFunction: (cluster) =>
          L.divIcon({
            className: "mkwrap",
            html: clusterPinHtml("digital", cluster.getChildCount()),
            iconSize: [0, 0],
          }),
      }).addTo(map);

      mapRef.current = map;
      setReady(true);
    })();

    return () => {
      cancelled = true;
      map?.remove();
      mapRef.current = null;
      clustersRef.current = null;
      markersRef.current = {};
      digitalRef.current = null;
      digitalMarkersRef.current = {};
      hazardRef.current = null;
      overlayRef.current = null;
      mountedRef.current = {};
    };
  }, []);

  // ── mapa de calor de lo que se reporta ──────────────────────────────────
  //
  // Una mancha difusa por estado, del tamaño aproximado de un estado: la fuente dice el
  // estado y no la calle, y un punto nítido prometería una precisión que no hay. Va en su
  // propio panel, debajo de zonas y pines, y se borra al acercarse (`.map-near`).
  //
  // Encima, el grafo: un nodo por estado con lo que pasa y lo que se hace, y una línea
  // desde cada emergencia a los estados que toca. Los nodos que chocan se juntan en uno.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || heat.length === 0) return;
    let cancelled = false;
    let layer: LayerGroup | null = null;

    void (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !mapRef.current) return;
      if (!map.getPane("heat")) map.createPane("heat").style.zIndex = "350";
      // Encima de los pines (600), que en el centro de un estado se amontonan y lo taparían. No
      // esconde ninguno: el nodo cuelga por debajo y desaparece al acercarse (`.map-near`).
      if (!map.getPane("nodes")) map.createPane("nodes").style.zIndex = "610";
      layer = L.layerGroup().addTo(map);
      for (const link of links) {
        L.polyline([link.from, link.to], {
          color: zoneColor(3),
          weight: 2,
          opacity: 0.7,
          dashArray: "2 6",
          interactive: false,
          className: "arealink",
        }).addTo(layer);
      }

      const nodes = L.markerClusterGroup({
        clusterPane: "nodes",
        maxClusterRadius: 70,
        showCoverageOnHover: false,
        // Del nivel en que ya caben separados en adelante, cada estado con su nodo.
        disableClusteringAtZoom: 9,
        iconCreateFunction: (cluster) => {
          const inside = cluster.getAllChildMarkers().map((m) => spotOf.get(m)!);
          return areaIcon(L, t("heat.areas", { n: inside.length }), inside);
        },
      });
      const spotOf = new Map<unknown, HeatSpot>();
      for (const spot of heat) {
        const node = L.marker([spot.lat, spot.lng], {
          icon: areaIcon(L, spot.name, [spot]),
          title: t("heat.node", { name: spot.name, s: spot.situations, a: spot.actions }),
          pane: "nodes",
        });
        spotOf.set(node, spot);
        node.on("click", () => heatSelectRef.current(spot.code));
        nodes.addLayer(node);
      }
      nodes.addTo(layer);

      for (const spot of heat) {
        if (spot.level === 0) continue;
        const color = zoneColor(spot.level > 0.5 ? 3 : 2);
        const core = 0.25 + 0.25 * spot.level;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><radialGradient id="g"><stop offset="0" stop-color="${color}" stop-opacity="${core}"/><stop offset=".45" stop-color="${color}" stop-opacity="${core * 0.5}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient><circle cx="50" cy="50" r="50" fill="url(#g)"/></svg>`;
        const meters = (45 + 35 * spot.level) * 1000;
        const blob = L.imageOverlay(
          `data:image/svg+xml,${encodeURIComponent(svg)}`,
          L.latLng(spot.lat, spot.lng).toBounds(meters * 2),
          { pane: "heat", interactive: true, className: "heatspot", alt: spot.name },
        );
        blob.on("click", () => heatSelectRef.current(spot.code)).addTo(layer);
      }
    })();

    return () => {
      cancelled = true;
      layer?.remove();
    };
  }, [ready, heat, links, t]);

  // ── seismic overlay ─────────────────────────────────────────────────────
  //
  // Redrawn wholesale whenever the data or the toggles change. There is at most a
  // handful of epicentres and seven contour bands, so clearing and rebuilding costs
  // nothing measurable and removes a whole class of "layer left behind" bugs.
  useEffect(() => {
    if (!ready) return;
    const layer = hazardRef.current;
    if (!layer) return;
    let cancelled = false;

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !hazardRef.current) return;
      layer.clearLayers();

      // Weakest contour first (the fetch already sorts them), so the strong inner bands
      // paint over the weak outer ones where they crowd together near the epicentre.
      if (layers.intensity) {
        for (const contour of contours) {
          const band = intensityBand(contour.mmi);
          const line = L.polyline(contour.lines, {
            color: contour.color,
            weight: contour.mmi % 1 === 0 ? 2.5 : 1.5,
            opacity: 0.95,
            // Never intercept a click meant for a pin underneath the footprint.
            interactive: false,
          });
          line.addTo(layer);

          // A bare coloured line means nothing without its degree, and a 2px contour is
          // far too thin to hover. So the same path is drawn again, fat and invisible,
          // purely as a hit target. `transparent` rather than `opacity: 0` on purpose:
          // Leaflet hit-tests paths as `visiblePainted`, which asks whether `stroke` is
          // `none` — a transparent stroke is still painted, a zero-opacity one is not
          // reliably so across browsers.
          L.polyline(contour.lines, {
            color: "transparent",
            weight: 12,
          })
            .bindTooltip(
              `${t("mmi.scale")} ${band.roman} · ${t(`mmi.${band.degree}.damage` as DictKey)}`,
              { sticky: true, className: "qk-tip" },
            )
            .addTo(layer);
        }
      }

      if (layers.epicenters) {
        for (const quake of quakes) {
          const color = alertColor(quake);
          L.circleMarker([quake.lat, quake.lng], {
            radius: quakeRadius(quake.magnitude),
            color,
            weight: 2,
            fillColor: color,
            fillOpacity: 0.22,
          })
            .bindPopup(quakePopupHtml(quake, t, lang), { className: "qk-pop", maxWidth: 280 })
            .addTo(layer);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, quakes, contours, layers.intensity, layers.epicenters, t, lang]);

  // ── zonas afectadas ─────────────────────────────────────────────────────
  //
  // Los polígonos que dibuja el equipo: dónde pegó esto. En un terremoto suele sobrar
  // —la huella de USGS es una medición y gana—, pero en una inundación o un incendio es
  // lo ÚNICO que contesta hasta dónde llegó.
  //
  // Se redibujan enteras al cambiar, como la capa sísmica: son unas pocas figuras y
  // reconstruirlas no cuesta nada medible.
  useEffect(() => {
    if (!ready) return;
    const layer = zoneRef.current;
    if (!layer) return;
    let cancelled = false;

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !zoneRef.current) return;
      layer.clearLayers();
      if (!showZones) return;

      // Las más graves al final: donde dos zonas se solapan, arriba tiene que quedar la
      // peor, que es la que hay que leer.
      for (const zone of [...zones].sort((a, b) => a.severity - b.severity)) {
        // La que se está editando la dibuja el anillo en edición, más abajo. Pintarla dos
        // veces deja el polígono viejo debajo del nuevo mientras se mueve un vértice.
        if (zone.id === editingZoneId) continue;

        const color = zoneColor(zone.severity);
        const open = focus?.zoneIds.includes(zone.id) === true;
        const poly = L.polygon(zone.ring, {
          color,
          // La abierta se dibuja más gruesa: con tres zonas encima, el panel de al lado
          // tiene que poder decir CUÁL de ellas está contando.
          weight: open ? 4 : 2,
          fillColor: color,
          fillOpacity: zoneFillOpacity(zone.severity),
          /**
           * La mancha TAMBIÉN abre la zona, y esto se decidió al ver que no bastaba con
           * el rótulo: el rótulo va en el centro del anillo, que es justo donde se
           * amontonan los pines, y ahí un pin lo tapa. Eso no es un problema del robot
           * que lo encontró —«el marcador intercepta el toque»—, es un dedo que apunta al
           * nombre de la zona y abre un refugio.
           *
           * Los pines siguen ganando cuando hay uno debajo del dedo, porque están en otro
           * panel y encima: la mancha sólo recoge los toques que hoy no hacían nada.
           *
           * Mientras se dibuja NO: ahí cada toque en el mapa es un vértice, y una zona ya
           * publicada que cubre media pantalla se los comería todos.
           */
          interactive: draftRing === null,
          // La clase es lo que permite aclarar el relleno al acercarse, sin volver a
          // dibujar nada: ver `.map-near .zonepoly` en `globals.css`.
          className: "zonepoly",
        });
        poly.on("click", () => zoneSelectRef.current(zone));
        poly.addTo(layer);

        // El nombre y la gravedad EN TEXTO, sobre la zona. El color solo no informa: quien
        // no distingue el ámbar del rojo tiene que poder leer cuál es cuál, y eso vale
        // igual para quien mira el mapa a pleno sol.
        //
        // Se construye con el DOM y no con una plantilla de HTML: el rótulo lo escribe una
        // persona del equipo y así no hay ninguna cadena suya convirtiéndose en marcado.
        const label = document.createElement("span");
        label.className = `zonelbl zonelbl-s${zone.severity}${open ? " is-on" : ""}`;
        label.textContent = zone.label;
        const sev = document.createElement("i");
        sev.textContent = t(`area.sev.${zone.severity}` as DictKey);
        label.append(sev);
        // El galón dice que esto se abre. Nunca un «→» escrito: una flecha de la
        // tipografía cambia de forma y de altura con la fuente que acabe usando el
        // sistema, y no se alinea con nada.
        label.insertAdjacentHTML(
          "beforeend",
          `<svg class="zonelbl-go" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
        );

        // El rótulo SÍ se toca, y el polígono no. Es la diferencia entre un asa y una
        // trampa: una zona ocupa media pantalla, así que hacerla tocable entera
        // convertiría cualquier toque en el mapa —incluso el que iba a un refugio— en
        // «abrir la zona». El rótulo es un blanco pequeño, visible y a propósito.
        const marker = L.marker(ringCenter(zone.ring), {
          interactive: true,
          keyboard: true,
          // Encima de los pines NO: un rótulo no puede tapar un punto de ayuda.
          zIndexOffset: -200,
          icon: L.divIcon({ className: "zonelbl-wrap", html: label, iconSize: [0, 0] }),
        });
        marker.on("click", () => zoneSelectRef.current(zone));
        marker.addTo(layer);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, zones, showZones, editingZoneId, focus?.key, draftRing === null, t]);

  // ── el anillo que se está dibujando ─────────────────────────────────────
  //
  // Un vértice es un marcador arrastrable con un área de toque de 44px (la pelota que se
  // ve es más chica: ver `.vtx` en `globals.css`). Mientras se arrastra, el polígono sigue
  // al dedo sin pasar por React — un `setState` por cada píxel de arrastre sería un
  // repintado del mapa entero a 60 por segundo—; al soltar, se confirma hacia arriba.
  useEffect(() => {
    if (!ready) return;
    const layer = drawRef.current;
    if (!layer) return;
    let cancelled = false;

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !drawRef.current) return;
      layer.clearLayers();
      const ring = draftRing;
      if (!ring || ring.length === 0) return;

      const color = zoneColor(3);
      // Con dos puntos todavía no hay área: se dibuja la línea para que se vea por dónde
      // va, y el polígono aparece solo al tercer toque.
      const shape =
        ring.length >= 3
          ? L.polygon(ring, {
              color,
              weight: 2,
              dashArray: "6 4",
              fillColor: color,
              fillOpacity: 0.12,
              interactive: false,
            })
          : L.polyline(ring, { color, weight: 2, dashArray: "6 4", interactive: false });
      shape.addTo(layer);

      ring.forEach((point, index) => {
        const vertex = L.marker(point, {
          draggable: true,
          autoPan: true,
          keyboard: false,
          zIndexOffset: 1200,
          icon: L.divIcon({
            className: "mkwrap",
            html: `<span class="vtx"></span>`,
            iconSize: [0, 0],
          }),
        });

        vertex.on("drag", (e) => {
          const at = (e.target as Marker).getLatLng();
          const live = (ringRef.current ?? ring).map((p, j): [number, number] =>
            j === index ? [at.lat, at.lng] : p,
          );
          if (live.length >= 3) (shape as import("leaflet").Polygon).setLatLngs(live);
          else (shape as import("leaflet").Polyline).setLatLngs(live);
        });

        vertex.on("dragend", (e) => {
          const at = (e.target as Marker).getLatLng();
          const current = ringRef.current;
          if (!current) return;
          ringChangeRef.current(
            current.map((p, j): [number, number] => (j === index ? [at.lat, at.lng] : p)),
          );
        });

        vertex.addTo(layer);
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, draftRing]);

  // ── tocar el mapa añade un vértice ──────────────────────────────────────
  //
  // Sólo mientras hay un anillo abierto. En un mapa donde tocar sirve para abrir una
  // ficha, un clic que además dibuja sería una trampa para cualquiera que esté mirando.
  useEffect(() => {
    if (!ready) return;
    const map = mapRef.current;
    if (!map) return;
    const drawing = draftRing !== null;
    // La cruz dice, sin una sola palabra, que este mapa ahora mismo escribe.
    map.getContainer().classList.toggle("map-drawing", drawing);
    if (!drawing) return;

    const onClick = (e: LeafletMouseEvent) => {
      const current = ringRef.current;
      if (!current) return;
      ringChangeRef.current([...current, [e.latlng.lat, e.latlng.lng]]);
    };
    map.on("click", onClick);
    return () => {
      map.off("click", onClick);
    };
  }, [ready, draftRing !== null]);

  // ── capas propias de la emergencia ──────────────────────────────────────
  //
  // Se montan y desmontan por id en vez de redibujarse en bloque como la capa sísmica: una
  // de GeoJSON puede pesar megabytes y descargarla otra vez cada vez que alguien enciende
  // otra distinta sería pagarla varias veces sobre la conexión de un teléfono.
  //
  // Una capa que no responde se registra y se ignora. Ninguna de estas es la razón por la
  // que alguien abrió el mapa: si el satélite no contesta, los refugios se siguen viendo.
  useEffect(() => {
    if (!ready) return;
    const group = overlayRef.current;
    if (!group) return;
    let cancelled = false;

    void (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !overlayRef.current) return;

      // Apagar lo que ya no corresponde, incluidas las capas que la emergencia dejó de
      // declarar entre dos guardados de la consola.
      for (const [id, layer] of Object.entries(mountedRef.current)) {
        const declared = extra.find((l) => l.id === id);
        if (!declared || !extraOn[id]) {
          group.removeLayer(layer);
          delete mountedRef.current[id];
        }
      }

      for (const spec of extra) {
        if (!extraOn[spec.id] || mountedRef.current[spec.id]) continue;

        if (spec.kind === "tiles") {
          const layer = L.tileLayer(spec.url, {
            attribution: spec.attribution || undefined,
            opacity: spec.opacity ?? 0.75,
            maxZoom: spec.maxZoom ?? MAPCFG.tiles.maxZoom,
          });
          if (cancelled) return;
          mountedRef.current[spec.id] = layer;
          layer.addTo(group);
          continue;
        }

        try {
          const data = await loadGeoJson(spec.url);
          if (cancelled || !extraOn[spec.id] || mountedRef.current[spec.id]) return;
          const color = spec.color ?? "#b3261e";
          const layer = L.geoJSON(data, {
            attribution: spec.attribution || undefined,
            style: () => ({ color, weight: 1.5, opacity: 0.9, fillColor: color, fillOpacity: 0.25 }),
            // Los puntos se dibujan como círculos, no como marcadores.
            //
            // Por defecto `L.geoJSON` convierte cada Point en un `L.Marker`, que pide el
            // icono PNG que Leaflet trae — la imagen que todo empaquetador rompe, y que
            // aquí se veía como una tanda de 404 y ningún punto en pantalla. Un círculo
            // además no compite con los pines de ayuda, que son los que importan.
            pointToLayer: (_feature, latlng) =>
              L.circleMarker(latlng, {
                radius: 5,
                color,
                weight: 1.5,
                opacity: 0.9,
                fillColor: color,
                fillOpacity: 0.35,
              }),
            // Nunca intercepta un clic destinado a un pin que esté debajo.
            interactive: false,
          });
          mountedRef.current[spec.id] = layer;
          layer.addTo(group);
        } catch (err) {
          console.error(`[capa ${spec.id}] no se pudo cargar:`, err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, extra, extraOn]);

  // ── markers ─────────────────────────────────────────────────────────────
  //
  // ── ONE CLUSTER GROUP PER POINT TYPE ────────────────────────────────────
  //
  // The clustering used to be a hand-rolled grid recomputed on every `zoomend`, which
  // meant rebuilding every marker's DOM node each time the wheel moved. At the scale this
  // is heading for — AcopioVE runs seven hundred points — that stutters on a phone, which
  // is the device this application exists for.
  //
  // It is now `leaflet.markercluster`, which keeps only what is on screen in the DOM and
  // inserts in chunks. What is NOT inherited from that plugin is its usual look: one group
  // per type, so a cluster's colour is still the point type and never has to average two
  // answers to two different questions into one badge. That was already the intent here —
  // `clusterPinHtml` fans the type badges apart precisely so several can share a spot — it
  // just had to be implemented by hand to get it.
  const draw = useCallback(async () => {
    const map = mapRef.current;
    const groups = clustersRef.current;
    if (!map || !groups) return;
    const L = (await import("leaflet")).default;

    // Labels only once the pins have room; below that they overlap into noise.
    const withLabels = map.getZoom() >= LABEL_ZOOM;
    labelsRef.current = withLabels;
    markersRef.current = {};

    const pending: Record<string, import("leaflet").Marker[]> = {};

    for (const center of centers) {
      // `centers` is the physical list, but the type still allows null and the map must
      // never place a marker at (null, null).
      if (!hasCoords(center)) continue;
      const marker = L.marker([center.lat, center.lng], {
        icon: L.divIcon(pinIcon(center, center.id === selectedRef.current)),
        title: center.name,
        alt: center.name,
        riseOnHover: true,
      });
      marker.on("click", () => selectRef.current(center.id));
      if (withLabels) {
        marker.bindTooltip(center.name, {
          permanent: true,
          direction: "right",
          className: "mklabel",
          offset: [8, 0],
        });
      }
      markersRef.current[center.id] = marker;
      (pending[center.type] ??= []).push(marker);
    }

    // Cleared and refilled per type, in bulk: `addLayers` on an array is what makes the
    // plugin worth having over adding markers one at a time.
    for (const [type, group] of Object.entries(groups)) {
      group.clearLayers();
      const batch = pending[type];
      if (batch?.length) group.addLayers(batch);
    }
  }, [centers]);

  useEffect(() => {
    if (!ready) return;
    void draw();
  }, [ready, draw]);

  // ── coverage rings ──────────────────────────────────────────────────────
  //
  // One ring per served region, on that region's centroid; a national initiative gets
  // one on the country's centre. Always drawn (subject to the region and search filters
  // the parent already applied) — someone looking at Chocó should see who helps there
  // without knowing the panel has a second tab.
  const drawDigital = useCallback(async () => {
    const group = digitalRef.current;
    if (!mapRef.current || !group) return;
    const L = (await import("leaflet")).default;
    if (!digitalRef.current) return;

    digitalMarkersRef.current = {};
    const batch: import("leaflet").Marker[] = [];
    for (const center of digital) {
      const pins = coveragePins(center, site.country.regions, site.country.geo.center);
      const list: import("leaflet").Marker[] = [];
      for (const pin of pins) {
        const marker = L.marker([pin.lat, pin.lng], {
          icon: L.divIcon(coverageIcon(center, center.id === selectedRef.current)),
          title: center.name,
          alt: center.name,
          riseOnHover: true,
        });
        marker.on("click", () => selectRef.current(center.id));
        // On hover only: several rings share one centroid, and permanent labels there
        // would stack into noise at every zoom.
        marker.bindTooltip(center.name, { direction: "top", className: "mklabel", offset: [0, -10] });
        list.push(marker);
        batch.push(marker);
      }
      digitalMarkersRef.current[center.id] = list;
    }
    group.clearLayers();
    if (batch.length) group.addLayers(batch);
  }, [digital, site.country.regions, site.country.geo.center]);

  useEffect(() => {
    if (!ready) return;
    void drawDigital();
  }, [ready, drawDigital]);

  // Redrawn only when the label threshold is actually CROSSED, not on every zoom step.
  // The plugin owns the clustering now, so zooming no longer needs to rebuild anything —
  // except the permanent tooltips, which exist above one zoom level and not below it.
  useEffect(() => {
    if (!ready) return;
    const map = mapRef.current;
    if (!map) return;
    const onZoom = () => {
      if (map.getZoom() >= LABEL_ZOOM !== labelsRef.current) void draw();
      // De lejos el relleno es lo que hace ver la zona de un vistazo; de cerca ya estás
      // dentro de ella y lo único que hace es teñir la calle que viniste a leer.
      map.getContainer().classList.toggle("map-near", map.getZoom() >= ZONE_NEAR_ZOOM);
    };
    onZoom();
    map.on("zoomend", onZoom);
    return () => {
      map.off("zoomend", onZoom);
    };
  }, [ready, draw]);

  // ── the point being placed in the staff form ────────────────────────────
  //
  // Draggable, and it is the cheapest correct way to fine-tune a location: no geocoder
  // resolves "the school behind the church" but anyone can drag a pin fifty metres onto
  // the right roof. The marker is created once and then MOVED, so a drag is never
  // interrupted by the re-render its own `dragend` causes.
  useEffect(() => {
    if (!ready) return;
    const map = mapRef.current;
    if (!map) return;
    let cancelled = false;

    if (!draftPin) {
      draftRef.current?.remove();
      draftRef.current = null;
      return;
    }

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !mapRef.current) return;

      if (!draftRef.current) {
        draftRef.current = L.marker([draftPin.lat, draftPin.lng], {
          draggable: true,
          autoPan: true,
          keyboard: false,
          zIndexOffset: 1000,
          icon: L.divIcon({
            className: "mkwrap",
            html: `<span class="mkdraft"></span>`,
            iconSize: [0, 0],
          }),
        }).addTo(map);
        draftRef.current.on("dragend", (e) => {
          const { lat, lng } = (e.target as import("leaflet").Marker).getLatLng();
          draftMoveRef.current({ lat, lng });
        });
        map.flyTo([draftPin.lat, draftPin.lng], Math.max(map.getZoom(), 15), { duration: 0.5 });
        return;
      }

      // Typed into the form rather than dragged: move the pin to match, but leave the
      // viewport alone while a drag is in flight or the pin would slide out from under
      // the cursor.
      const at = draftRef.current.getLatLng();
      if (Math.abs(at.lat - draftPin.lat) > 1e-7 || Math.abs(at.lng - draftPin.lng) > 1e-7) {
        draftRef.current.setLatLng([draftPin.lat, draftPin.lng]);
        if (!map.getBounds().contains([draftPin.lat, draftPin.lng])) {
          map.panTo([draftPin.lat, draftPin.lng], { animate: true });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, draftPin]);

  // ── el encuadre sigue a la zona abierta ─────────────────────────────────
  //
  // `flyToBounds` y no `flyTo` al centro: lo que hay que ver es la zona ENTERA con sus
  // puntos, y su tamaño lo decide quien la dibujó. Depende de la clave y no de `focus`: al
  // refrescarse los puntos no se le quita el mapa de las manos a quien lo está moviendo.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !focus || focus.bounds.length === 0) return;
    let cancelled = false;

    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !mapRef.current) return;
      // Descontando lo que tapan el panel (escritorio) o la barra de arriba (teléfono).
      const wide = window.innerWidth >= 900;
      map.flyToBounds(L.latLngBounds(focus.bounds), {
        paddingTopLeft: wide ? [490, 140] : [24, 230],
        paddingBottomRight: wide ? [100, 40] : [60, 250],
        maxZoom: 13,
        duration: 0.7,
      });
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sólo al abrir otra cosa
  }, [ready, focus?.key]);

  // ── viewport follows the region filter ──────────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    if (!region) {
      // Al abrir una zona se limpia el filtro: el encuadre ya es el suyo, no el del país.
      if (focus) return;
      map.flyTo(site.country.geo.center, site.country.geo.zoom, { duration: 0.6 });
      return;
    }
    const r = helpers.regionByCode(region);
    if (r) map.flyTo([r.lat, r.lng], r.zoom ?? site.country.geo.regionZoom, { duration: 0.6 });
  }, [region, ready]);

  // ── centre on the selected point ────────────────────────────────────────
  // Repinta SOLO el pin que se deselecciona y el que se selecciona.
  //
  // Antes esto era una dependencia de `draw`, así que cada clic reconstruía los setecientos
  // marcadores para cambiarle el color a uno. Con el índice por id son dos llamadas a
  // `setIcon`, y el mapa no parpadea.
  useEffect(() => {
    if (!ready) return;
    const previous = selectedRef.current;
    selectedRef.current = selectedId;
    if (previous === selectedId) return;

    void (async () => {
      const L = (await import("leaflet")).default;
      const repaint = (id: string | null, on: boolean) => {
        if (!id) return;
        const marker = markersRef.current[id];
        const center = centers.find((c) => c.id === id);
        if (marker && center) marker.setIcon(L.divIcon(pinIcon(center, on)));
        // A digital initiative has one ring per region; all of them light up together.
        const rings = digitalMarkersRef.current[id];
        const initiative = digital.find((c) => c.id === id);
        if (rings && initiative) {
          for (const ring of rings) ring.setIcon(L.divIcon(coverageIcon(initiative, on)));
        }
      };
      repaint(previous, false);
      repaint(selectedId, true);
    })();
  }, [ready, selectedId, centers, digital]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !selectedId) return;
    // Con la ruta abierta el encuadre es de la ruta: este salto (que también corre cuando
    // la lista de puntos se refresca) la dejaba medio fuera de la pantalla.
    if (currentGuide()?.target.id === selectedId) return;
    const c = centers.find((x) => x.id === selectedId);
    if (c && hasCoords(c)) {
      map.flyTo([c.lat, c.lng], Math.max(map.getZoom(), 15), { duration: 0.5 });
      return;
    }
    // A digital initiative: fly to the ring of the region being filtered, else its
    // first one, at that region's own zoom — never to street level on a centroid.
    const d = digital.find((x) => x.id === selectedId);
    if (!d) return;
    const pins = coveragePins(d, site.country.regions, site.country.geo.center);
    const pin = pins.find((p) => p.code === region) ?? pins[0];
    if (!pin) return;
    const zoom = pin.code
      ? helpers.regionByCode(pin.code)?.zoom ?? site.country.geo.regionZoom
      : site.country.geo.zoom;
    map.flyTo([pin.lat, pin.lng], zoom, { duration: 0.5 });
  }, [selectedId, centers, digital, region, ready]);

  // ── cómo llegar ─────────────────────────────────────────────────────────
  // La ruta del modo elegido, o la recta si no hubo ruta, y la persona encima. Se encuadra
  // UNA vez por destino y modo: después la persona mueve el mapa a su gusto y una nueva
  // lectura del GPS no se lo arrebata.
  const guide = useGuide();
  useEffect(() => {
    const map = mapRef.current;
    const layer = guideRef.current;
    if (!map || !layer || !ready) return;
    let cancelled = false;
    void (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled) return;
      layer.clearLayers();
      if (!guide) {
        guideFitRef.current = null;
        return;
      }
      const to: [number, number] = [guide.target.lat, guide.target.lng];
      const fix = guide.fix;
      if (!fix) return;
      const me: [number, number] = [fix.lat, fix.lng];
      const leg = guide.route?.[guide.mode] ?? null;
      const line = leg ? leg.line : guide.routeStatus === "failed" ? [me, to] : null;
      // El azul de la información, de la marca: ningún color se escribe a mano.
      const blue = getComputedStyle(document.documentElement).getPropertyValue("--adm").trim() || "#2f74d0";
      if (line) {
        // Un trazo claro debajo y el color encima: se lee sobre cualquier fondo del mapa.
        L.polyline(line, { color: "#fff", weight: 9, opacity: 0.9, interactive: false }).addTo(layer);
        L.polyline(line, {
          color: blue,
          weight: 5,
          opacity: 0.95,
          dashArray: leg ? undefined : "2 10",
          lineCap: "round",
          interactive: false,
        }).addTo(layer);
      }
      if (fix.accuracy > 30) {
        L.circle(me, {
          radius: fix.accuracy,
          color: blue,
          weight: 1,
          opacity: 0.3,
          fillOpacity: 0.08,
          interactive: false,
        }).addTo(layer);
      }
      L.marker(me, {
        icon: L.divIcon({ className: "mkwrap", html: `<span class="me"></span>`, iconSize: [0, 0] }),
        interactive: false,
        keyboard: false,
      }).addTo(layer);
      // El punto del botón «mi ubicación» se queda quieto mientras éste se mueve: sobra.
      meRef.current?.remove();
      meRef.current = null;

      const key = `${guide.target.id}|${guide.mode}|${leg ? "r" : guide.routeStatus}`;
      if (guideFitRef.current === key || (!leg && guide.routeStatus !== "failed")) return;
      guideFitRef.current = key;
      const wide = window.matchMedia("(min-width: 900px)").matches;
      map.fitBounds(L.latLngBounds([...(line ?? [me, to]), me, to]), {
        // Lo que tapa el mapa: la tarjeta de la ruta abajo en el teléfono y el panel a la
        // izquierda en escritorio.
        paddingTopLeft: wide ? [500, 140] : [40, 170],
        paddingBottomRight: wide ? [60, 280] : [40, 260],
        maxZoom: 17,
        animate: true,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [guide, ready]);

  // ── my location ─────────────────────────────────────────────────────────
  // A denied or unavailable fix has to SAY so. Silently dropping back to the idle state
  // reads as a dead button, and the usual cause — permission denied, or an insecure
  // origin, where the callback never fires at all — is something only the user can fix.
  const locate = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    if (!navigator.geolocation) {
      setLocateError(true);
      return;
    }
    setLocateError(false);
    setLocating(true);
    const L = (await import("leaflet")).default;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        const here: [number, number] = [pos.coords.latitude, pos.coords.longitude];
        // La misma posición le sirve a la pestaña «Cerca». Sin esto había dos dueños del
        // dato: tocar este botón y luego abrir «Cerca» pedía el permiso dos veces.
        rememberFix(here[0], here[1]);
        meRef.current?.remove();
        meRef.current = L.marker(here, {
          icon: L.divIcon({ className: "mkwrap", html: `<span class="me"></span>`, iconSize: [0, 0] }),
          interactive: false,
        }).addTo(map);
        map.flyTo(here, 14, { duration: 0.6 });
      },
      () => {
        setLocating(false);
        setLocateError(true);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }, []);

  return (
    <>
      <div ref={containerRef} className="map" role="application" aria-label="Mapa" />

      {MAPCFG.userLocation ? (
        <div className="locatectl">
          <button
            type="button"
            className={`locatebtn${locating ? " locatebtn-on" : ""}`}
            onClick={() => void locate()}
            disabled={locating}
            aria-label={locating ? t("map.locating") : t("map.myLocation")}
            title={locating ? t("map.locating") : t("map.myLocation")}
          >
            <Icon.target />
          </button>
          {locateError ? (
            <p className="locate-err" role="status">
              {t("map.locationDenied")}
              <button
                type="button"
                className="locate-errx"
                aria-label={t("common.close")}
                onClick={() => setLocateError(false)}
              >
                ✕
              </button>
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Desktop only (see globals.css): phones pinch-zoom with fingers. */}
      <div className="zoomctl">
        <button
          type="button"
          className="zbtn"
          onClick={() => mapRef.current?.zoomIn()}
          aria-label={t("map.zoomIn")}
        >
          <Icon.plus />
        </button>
        <button
          type="button"
          className="zbtn"
          onClick={() => mapRef.current?.zoomOut()}
          aria-label={t("map.zoomOut")}
        >
          <Icon.minus />
        </button>
      </div>
    </>
  );
}

function heart(color: string): string {
  return (
    `<svg viewBox="0 0 24 24" width="11" height="11" fill="${color}" aria-hidden="true">` +
    `<path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 4.6-7 9-7 9Z"/></svg>`
  );
}

