import type { Region } from "@/config/types";
import { ringCenter, splitByZones, type AffectedZone, type Severity } from "@/domain/area";
import { hasCoords } from "@/domain/center";
import { activeEvents, type EmergencyEvent } from "@/domain/emergencyEvents";
import { nearestRegion } from "@/domain/nearby";
import type { Center } from "@/domain/types";

/** Lo que alguien abrió en el mapa: una zona afectada, o una emergencia con todas las suyas. */
export interface Focus {
  key: string;
  label: string;
  note?: string;
  severity?: Severity;
  zones: AffectedZone[];
  /** Los estados de los que se leen las señales. Vacío = todo el país. */
  regions: string[];
}

/** Los puntos conectados con lo que está abierto. */
export interface Connected {
  inside: Center[];
  near: Center[];
}

/**
 * ¿Es de esta emergencia esa zona? Una zona no guarda a cuál pertenece, así que se deduce del
 * estado más próximo a su centro.
 * shortcut: se equivoca con dos emergencias en el mismo estado; guardar el id en la zona si pasa.
 */
function belongs(zone: AffectedZone, event: EmergencyEvent, regions: Region[]): boolean {
  if (event.regions.length === 0) return true;
  const [lat, lng] = ringCenter(zone.ring);
  const code = nearestRegion(regions, { lat, lng })?.code;
  return code !== undefined && event.regions.includes(code);
}

export function focusEvent(event: EmergencyEvent, zones: AffectedZone[], regions: Region[]): Focus {
  return {
    key: `event:${event.id}`,
    label: event.name,
    note: event.message,
    zones: zones.filter((z) => belongs(z, event, regions)),
    regions: event.regions,
  };
}

export function focusZone(zone: AffectedZone, events: EmergencyEvent[], regions: Region[]): Focus {
  const event = activeEvents(events).find((e) => belongs(zone, e, regions));
  const [lat, lng] = ringCenter(zone.ring);
  const own = nearestRegion(regions, { lat, lng });
  return {
    key: `zone:${zone.id}`,
    label: zone.label,
    note: zone.note,
    severity: zone.severity,
    zones: [zone],
    // Un incendio que cruza dos estados se cuenta en los dos, no sólo en el del centro.
    regions: event ? event.regions : own ? [own.code] : [],
  };
}

export function focusRegion(region: Region, events: EmergencyEvent[]): Focus {
  const here = activeEvents(events).filter((e) => e.regions.includes(region.code));
  return {
    key: `region:${region.code}`,
    label: region.name,
    note: here.map((e) => e.message || e.name).join(" ") || undefined,
    zones: [],
    regions: [region.code],
  };
}

export function connect(focus: Focus, centers: Center[]): Connected {
  if (focus.zones.length > 0) return splitByZones(focus.zones, centers.filter(hasCoords));
  // Sin zona dibujada, lo más fino que se sabe es el estado.
  return {
    inside: centers.filter((c) => focus.regions.length === 0 || focus.regions.includes(c.region ?? "")),
    near: [],
  };
}
