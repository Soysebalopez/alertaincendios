/**
 * Capa "campo y pastizal" (Seba, 2026-09-28).
 *
 * El bot avisa de focos en las 7 zonas de bosque (`alert-pairs.ts`), y eso NO
 * cambia. Esta capa suma, aparte, los incendios de pastizal, campo, arbustal y
 * quemas agrícolas FUERA de esas zonas, en toda Argentina, incluidas las
 * ciudades, sin fuentes industriales.
 *
 * Los números los eligió Seba sobre lo medido con el archivo FIRMS 2023–2024
 * (79 ciudades, un aviso por incendio):
 *
 *   radio 100 km, todo       → ciudad típica 135 avisos/año, peor 2.097
 *   radio  20 km, todo       → 8,5 / año, peor 360 (Concepción, Tucumán)
 *   radio  20 km, FRP > 10   → 1,5 / año, peor 72   ← ELEGIDO el 28/9
 *
 * 🔴 SUBIDO A 15 MW EL 2026-10-01, CON LOS TRES SATÉLITES (decisión de Seba).
 * Ese día se empezó a pedir NOAA-20 y NOAA-21 además de Suomi-NPP, y el mismo
 * umbral pasó a dar más del doble de avisos: cada satélite es una oportunidad
 * más de ver el fuego en un momento fuerte. Medido (scripts/medir-avisos-campo.ts
 * reproduce la tabla de arriba con Suomi-NPP solo: 1,3 / 74):
 *
 *   2023–2024, Suomi-NPP + NOAA-20, FRP > 10   → 2,5 / año, peor 143
 *   ago–sep 2026, 78 ciudades, avisos en 60 días (NOAA-21 no tiene archivo):
 *     un satélite FRP > 10 → 142 · tres FRP > 10 → 332 (×2,3)
 *     tres FRP > 15 → 201 (×1,4)   ← ELEGIDO · tres FRP > 20 → 126 (×0,9)
 *
 * 20 MW devolvía el volumen del 28/9 pero dejaba de avisar incendios medianos
 * que antes llegaban; 15 MW es el punto medio. Si se cambian los satélites o
 * el radio, este número hay que volver a medirlo.
 *
 * 🔴 DESDE EL 2026-12-28, A ≤ 12 KM ALCANZA CON 7 MW (decisión de Seba). Lo de
 * arriba no cambia: esto se SUMA. El 27/12 se incendió un pastizal junto al
 * autódromo de Bahía Blanca, a 9,4 km del centro, y no se avisó: NOAA-21 lo
 * midió en 7,75 MW. Cerca de casa importa también un fuego más débil. Medido
 * del 1/8 al 27/12/2026 con los archivos públicos de NOAA (NOAA-20 y NOAA-21),
 * 78 ciudades, un aviso por incendio (total / Bahía / peor, Caucete):
 *
 *   sólo FRP > 15 a 20 km            → 212 /  2 / 24
 *   además FRP > 7 a 12 km           → 372 /  4 / 35   ← ELEGIDO
 *   además FRP > 5 a 12 km           → 483 /  8 / 43
 *   además FRP > 3 a 12 km           → 644 / 13 / 55 (La Banda)
 *
 * El FRP que publica NASA FIRMS (el que usa producción) puede diferir un poco
 * del de NOAA, y el caso del autódromo pasa por poco.
 *
 * Un aviso que llega siempre deja de leerse, y en una alerta de incendio eso es
 * lo peor que puede pasar. Por eso el radio es chico y el piso de potencia baja
 * sólo muy cerca: casi toda la quema chica de rastrojo y basura queda afuera.
 *
 * Viene PRENDIDA para todos (`subscribers.campo_enabled`, default true) y cada
 * uno la puede apagar con /campo o desde el menú de preferencias.
 */
import { haversineKm } from "@/lib/geo";
import { isStaticHeatSource } from "@/lib/static-heat-sources";
import {
  INCIDENT_HOURS,
  INCIDENT_KM,
  posicionDeClave as posicionConPrefijo,
  yaAvisadoMismoIncendio as mismoIncendio,
} from "@/lib/fire-incident";

/** Distancia máxima al suscriptor. */
export const CAMPO_RADIUS_KM = 20;
/** Potencia mínima (MW): "fuego intenso". 15 desde el 1/10 (tres satélites; ver arriba). */
export const CAMPO_MIN_FRP_MW = 15;
/** Hasta esta distancia alcanza con un fuego más débil (28/12; ver arriba). */
export const CAMPO_NEAR_RADIUS_KM = 12;
/** Potencia mínima (MW) a ≤ `CAMPO_NEAR_RADIUS_KM`. */
export const CAMPO_NEAR_MIN_FRP_MW = 7;
/**
 * Un incendio = detecciones a ≤ 2 km en ≤ 24 h. Con esta unión se midieron los
 * volúmenes de arriba; avisar por detección los triplicaba. Desde el 1/10 el
 * criterio vive en `fire-incident.ts`, compartido con la capa de bosque.
 */
export const CAMPO_INCIDENT_KM = INCIDENT_KM;
export const CAMPO_INCIDENT_HOURS = INCIDENT_HOURS;

/** Prefijo de sus filas en `ai_alerted_fires`: no se mezclan con las de bosque. */
export const CAMPO_KEY_PREFIX = "c:";

export interface CampoFire {
  latitude: number;
  longitude: number;
  frp: number;
  acqDate: string;
  forestZone?: string;
}

export interface CampoSubscriber {
  chat_id: number;
  lat: number;
  lng: number;
  campo_enabled?: boolean | null;
}

/**
 * ¿Este foco puede ser de la capa de campo? Fuera de bosque, no industrial y
 * por encima del piso más bajo. No alcanza para avisar: la potencia que se pide
 * depende de la distancia a cada persona (`alcanzaParaAvisar`).
 */
export function esFocoDeCampo(fire: CampoFire): boolean {
  if (fire.forestZone) return false; // lo avisa la capa de bosque, como siempre
  if (!(fire.frp > CAMPO_NEAR_MIN_FRP_MW)) return false;
  return !isStaticHeatSource(fire.latitude, fire.longitude);
}

/** ¿Un fuego de esta potencia, a esta distancia, vale un aviso? */
export function alcanzaParaAvisar(frp: number, distKm: number): boolean {
  if (distKm <= CAMPO_NEAR_RADIUS_KM) return frp > CAMPO_NEAR_MIN_FRP_MW;
  return distKm <= CAMPO_RADIUS_KM && frp > CAMPO_MIN_FRP_MW;
}

/**
 * Los pares (foco, suscriptor) que valen un aviso. Filtros baratos primero,
 * como en `alert-pairs.ts`: nada acá toca la base.
 */
export function selectCampoPairs<F extends CampoFire, S extends CampoSubscriber>(
  fires: F[],
  subscribers: S[]
): { fire: F; sub: S; distKm: number }[] {
  const out: { fire: F; sub: S; distKm: number }[] = [];
  const focos = fires.filter(esFocoDeCampo);
  for (const fire of focos) {
    for (const sub of subscribers) {
      if (sub.campo_enabled === false) continue;
      const distKm = haversineKm(sub.lat, sub.lng, fire.latitude, fire.longitude);
      if (alcanzaParaAvisar(fire.frp, distKm)) out.push({ fire, sub, distKm });
    }
  }
  return out;
}

/** Clave de dedup de un foco de campo (misma forma que la de bosque, con prefijo). */
export function campoFireKey(fire: CampoFire): string {
  return `${CAMPO_KEY_PREFIX}${fire.latitude.toFixed(3)}_${fire.longitude.toFixed(3)}_${fire.acqDate}`;
}

/** Lee lat/lng de una clave de campo; null si no es una. */
export function posicionDeClave(key: string): { lat: number; lng: number } | null {
  return posicionConPrefijo(key, CAMPO_KEY_PREFIX);
}

/**
 * ¿Ya le avisamos a esta persona de ESTE incendio? Sí, si en las últimas 24 h
 * recibió un aviso de campo por un foco a ≤ 2 km. Así las varias detecciones de
 * un mismo incendio llegan como un solo aviso.
 *
 * `recientes` son sus claves de campo de las últimas 24 h (de `ai_alerted_fires`).
 */
export function yaAvisadoMismoIncendio(fire: CampoFire, recientes: string[]): boolean {
  return mismoIncendio(fire, recientes, CAMPO_KEY_PREFIX);
}
