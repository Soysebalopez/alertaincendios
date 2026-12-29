import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getSupabase } from "@/lib/supabase";
import { fetchFires, FirePoint } from "@/lib/firms";
import { fetchWind, degreesToCardinal } from "@/lib/wind";
import { alertMapLinks } from "@/lib/alert-links";
import { alertFrontEtaMinutes, formatFrontEta } from "@/lib/fire-spread";
import { bearingDegrees, haversineKm, smokeEtaMinutes, smokeHeadsTowardUser } from "@/lib/geo";
import { sendMessage, escapeHtml } from "@/lib/telegram";
import { buildFeedbackKeyboard } from "@/lib/feedback-keyboard";
import { forestZoneName } from "@/lib/forest-zones";
import { isCronAuthorized } from "@/lib/cron-auth";
import { fetchAllRows } from "@/lib/paginate";
import { markBlockedIfNeeded } from "@/lib/subscriber-blocks";
import { selectAlertPairs } from "@/lib/alert-pairs";
import { log } from "@/lib/logger";
import { satelliteLabel } from "@/lib/viirs-sources";
import {
  selectCampoPairs,
  campoFireKey,
  yaAvisadoMismoIncendio,
  CAMPO_KEY_PREFIX,
  CAMPO_INCIDENT_HOURS,
} from "@/lib/campo-alerts";
import {
  INCIDENT_HOURS,
  yaAvisadoMismoIncendio as yaAvisadoMismoIncendioDeBosque,
} from "@/lib/fire-incident";

/**
 * GET /api/alerts
 *
 * Cron endpoint — called by pg_cron or manually with `Authorization: Bearer`
 * 1. Reads cached fires from Supabase
 * 2. For each fire, evaluates all subscribers (dispersion model)
 * 3. Sends Telegram alerts to affected subscribers
 * 4. Deduplicates via ai_alerted_fires table
 */
export async function GET(request: Request) {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const allFires = await fetchFires();
    // Exclude industrial flaring (type 2) and offshore (type 3) from alerts
    const fires = allFires.filter((f) => (f.type ?? 0) === 0 || f.type === 1);
    if (fires.length === 0) {
      return NextResponse.json({ processed: 0, alerts: 0, filtered: allFires.length - fires.length });
    }

    const db = getSupabase();

    // Get all subscribers. Paginated — a plain select caps silently at 1000
    // rows (PostgREST max-rows), which would drop every subscriber past 1000.
    type Subscriber = {
      chat_id: number;
      lat: number;
      lng: number;
      city_name: string;
      campo_enabled: boolean | null;
    };
    const subscribers = await fetchAllRows<Subscriber>(
      db,
      "subscribers",
      "chat_id, lat, lng, city_name, campo_enabled",
      (q) => q.is("blocked_at", null).order("chat_id")
    );

    if (!subscribers || subscribers.length === 0) {
      return NextResponse.json({ processed: fires.length, alerts: 0, reason: "no subscribers" });
    }

    // WHI — wind is a property of the fire, not the subscriber. Cache it per
    // fireKey so we fetch Open-Meteo once per fire instead of once per
    // (fire × subscriber) pair (N×M → N external calls per cron run).
    const windCache = new Map<string, Awaited<ReturnType<typeof fetchWind>>>();

    let alertsSent = 0;
    let confirmations = 0;

    // 🔴 LOS FILTROS BARATOS VAN ANTES DE TOCAR LA BASE. Ver `lib/alert-pairs`
    // para el incidente del 2026-09-04: la consulta de dedup se hacía antes de
    // mirar la distancia, y el cron se cortaba a los 60 s haciendo 564
    // consultas para no mandar ni una alerta. `selectAlertPairs` entrega sólo
    // los pares que valen la pena, así que el bucle de abajo ya no puede
    // consultar por un foco que está a mil kilómetros.
    // WHI-758: `skippedNonForestCivilian` = pares (foco, civil) descartados
    // porque el foco no cae en zona forestal. Útil para ver el efecto del filtro.
    const { pairs, skippedNonForestCivilian } = selectAlertPairs(fires, subscribers);

    // Un aviso por INCIDENTE (ver `lib/fire-incident.ts`): desde el 1/10 llegan
    // los tres satélites con VIIRS, y cada uno ve el mismo incendio en otro
    // lugar de su grilla. Las claves de bosque de las últimas 24 h de cada
    // persona se leen una vez y se actualizan al avisar, así que dos
    // detecciones del mismo incendio en la misma corrida también cuentan como uno.
    const forestDesde = new Date(Date.now() - INCIDENT_HOURS * 3600e3).toISOString();
    const forestRecientesPorChat = new Map<number, string[]>();
    let skippedSameIncident = 0;

    for (const { fire, sub, distKm } of pairs) {
      const fireKey = buildFireKey(fire);
      const zoneName = forestZoneName(fire.forestZone);

      let recientes = forestRecientesPorChat.get(sub.chat_id);
      if (recientes === undefined) {
        const { data, error } = await db
          .from("ai_alerted_fires")
          .select("fire_key")
          .eq("chat_id", sub.chat_id)
          .not("fire_key", "like", `${CAMPO_KEY_PREFIX}%`)
          .gte("alerted_at", forestDesde);
        if (error) {
          // Sin el historial no se distingue un incendio nuevo de uno ya
          // avisado: se saltea a esta persona en esta corrida (la próxima, en
          // 15 min, lo reintenta) antes que arriesgar avisos repetidos.
          log.error({ event: "alerts.history_failed", chatId: sub.chat_id, err: error.message });
          continue;
        }
        recientes = (data ?? []).map((r: { fire_key: string }) => r.fire_key);
        forestRecientesPorChat.set(sub.chat_id, recientes);
      }
      // Cubre también el caso de la clave exacta: un foco ya avisado está a
      // 0 km de sí mismo. La garantía contra dos corridas simultáneas sigue
      // siendo el INSERT de abajo.
      if (yaAvisadoMismoIncendioDeBosque(fire, recientes, "")) {
        skippedSameIncident++;
        continue;
      }

      // Get wind at fire location (cached per fire — see windCache above)
      let wind = windCache.get(fireKey);
      if (!wind) {
        wind = await fetchWind(fire.latitude, fire.longitude);
        windCache.set(fireKey, wind);
      }
      const smoke = smokeHeadsTowardUser(sub.lat, sub.lng, fire.latitude, fire.longitude, wind.windDirection);
      const eta = smokeEtaMinutes(distKm, wind.windSpeed, smoke.headsToward);
      // WHI-907 part 5 — worst-case fire front ETA. Grassland only, so no
      // alert gets it while alerts stay forest-only (see alert-pairs.ts).
      const frontEta = alertFrontEtaMinutes({
        headsToward: smoke.headsToward,
        distKm,
        wind,
        forestZone: fire.forestZone,
        at: new Date(),
      });

      const level = classifyAlert(distKm, smoke.headsToward);
      if (level === "none") continue;

      // H-08 — INSERT como lock primario. Si otra invocación del cron ganó
      // la race, el conflict no devuelve row y skipeamos. Esto convierte
      // ai_alerted_fires en el lock distribuido — antes era SELECT + INSERT
      // separados con ventana de race.
      const { data: claimed, error: claimErr } = await db
        .from("ai_alerted_fires")
        .insert({
          fire_key: fireKey,
          chat_id: sub.chat_id,
          alerted_at: new Date().toISOString(),
        })
        .select("fire_key")
        .single();

      if (claimErr) {
        // PostgREST devuelve 23505 (unique_violation) cuando ON CONFLICT
        // dispara con la PK (fire_key, chat_id). Esa es exactamente la
        // señal "otro cron run ya está mandando esto" — skip sin error.
        // Cualquier otro error sí es problema real.
        if (claimErr.code !== "23505") {
          log.error({
            event: "alerts.claim_failed",
            fireKey,
            chatId: sub.chat_id,
            code: claimErr.code,
            err: claimErr.message,
          });
        }
        continue;
      }
      if (!claimed) continue;
      recientes.push(fireKey);

      // WHI-547 — does this FIRMS fire confirm a recent GOES preliminary
      // alert we already sent to this subscriber?
      const match = await findPendingPreliminary(db, sub.chat_id, fire);

      const message = match
        ? await formatConfirmedFromPreliminary(fire, sub, distKm, eta, frontEta, level, match.preliminary_sent_at, zoneName)
        : await formatAlert(fire, sub, distKm, eta, frontEta, level, zoneName);

      // Si Telegram falla, la row de dedup ya quedó registrada. Loguear con
      // contexto suficiente (chat_id, fire_key) para reenvío manual desde
      // /dashboard si fuera necesario. Alternativa rechazada: revertir el
      // INSERT — abre una ventana de race nueva entre el delete y otro cron.
      // Feedback comunitario: teclado de validación. alert_id = "f:"+fireKey.
      const sendResult = await sendMessage(sub.chat_id, message, {
        reply_markup: buildFeedbackKeyboard("f:" + fireKey),
      });
      if (!sendResult.ok) {
        // Telegram rejected the send (403 block, 400 bad HTML, 429, timeout).
        // Do NOT count it as sent. The dedup row stays (documented tradeoff).
        if (await markBlockedIfNeeded(db, sub.chat_id, sendResult)) {
          // El usuario bloqueó el bot: esperado, no es un bug. Se marca inactivo
          // (el próximo ciclo lo saltea) y se loguea como warn (no va a Sentry).
          log.warn({ event: "alerts.subscriber_blocked", chatId: sub.chat_id });
        } else {
          log.error({
            event: "alerts.send_failed",
            fireKey,
            chatId: sub.chat_id,
            status: sendResult.status,
            err: sendResult.description,
          });
        }
        continue;
      }
      log.info({
        event: "alerts.sent",
        fireKey,
        chatId: sub.chat_id,
        distKm: Math.round(distKm),
        level,
        isConfirmation: match != null,
      });

      if (match) {
        await db
          .from("goes_alerted")
          .update({ confirmed_sent_at: new Date().toISOString(), firms_fire_key: fireKey })
          .eq("id", match.id);
        confirmations++;
      }

      alertsSent++;
    }

    // Capa "campo y pastizal" (28/9): aparte y DESPUÉS de la de bosque, que
    // no cambia. Ver lib/campo-alerts.ts.
    const campo = await sendCampoAlerts(db, fires, subscribers, windCache);

    // Invalidar el segment cache de Next 16 para / y /mapa: estas páginas
    // están en ISR (revalidate: 60 y 300). Sin esta llamada, una visita
    // fresca entre revalidaciones sigue viendo el conteo viejo aunque
    // fires_cache ya tenga datos nuevos. /api/alerts corre cada 15 min,
    // así que el lag máximo entre cron y página queda en ~el revalidate
    // del segment.
    revalidatePath("/");
    revalidatePath("/mapa");

    return NextResponse.json({
      processed: fires.length,
      subscribers: subscribers.length,
      alerts: alertsSent,
      confirmations,
      // WHI-758: cuántos pares (foco × civilian) se ahorraron por el filtro
      // forestal. Si es mucho más alto que `alerts`, el filtro está cortando
      // ruido como esperamos.
      skippedNonForestCivilian,
      skippedSameIncident,
      campoAlerts: campo.sent,
      campoSkippedSameIncident: campo.skippedSameIncident,
      revalidated: ["/", "/mapa"],
    });
  } catch (error) {
    log.error({
      event: "alerts.cron_failed",
      err: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: "Alert processing failed" }, { status: 500 });
  }
}

// Clave de un foco: lat/lng redondeados a 3 decimales (~111 m) + fecha, SIN
// acqTime. Sólo junta las detecciones del MISMO píxel en el día; el mismo
// incendio visto en otro píxel u otro satélite tiene otra clave. Lo que hace
// "un incendio = un aviso" es `yaAvisadoMismoIncendio` (≤ 2 km, ≤ 24 h) en el
// bucle de arriba. El formato importa: `posicionDeClave` lo lee de vuelta.
function buildFireKey(fire: FirePoint): string {
  return `${fire.latitude.toFixed(3)}_${fire.longitude.toFixed(3)}_${fire.acqDate}`;
}

function classifyAlert(
  distKm: number,
  smokeTowardUser: boolean
): "danger" | "warning" | "info" | "none" {
  if (distKm < 20 && smokeTowardUser) return "danger";
  if (distKm < 50 && smokeTowardUser) return "warning";
  if (distKm < 50) return "info";
  return "none";
}

function frpLabel(frp: number): string {
  if (frp < 1) return "Muy baja (posible flaring industrial)";
  if (frp < 5) return "Baja (quema agricola o foco menor)";
  if (frp < 20) return "Moderada (incendio activo)";
  if (frp < 50) return "Alta (incendio forestal significativo)";
  return "Muy alta (incendio de gran magnitud)";
}

function frpBars(frp: number): string {
  const level =
    frp < 1 ? 1 : frp < 5 ? 2 : frp < 20 ? 3 : frp < 50 ? 4 : 5;
  return "🟧".repeat(level) + "⬛".repeat(5 - level);
}

// Minutes elapsed since FIRMS detection (acqDate is YYYY-MM-DD, acqTime is HHMM UTC).
function minutesSinceDetection(acqDate: string, acqTime: string): number {
  if (!acqDate || !acqTime) return 0;
  const padded = acqTime.padStart(4, "0");
  const hh = padded.slice(0, 2);
  const mm = padded.slice(2, 4);
  const ts = Date.parse(`${acqDate}T${hh}:${mm}:00Z`);
  if (Number.isNaN(ts)) return 0;
  return Math.max(0, Math.round((Date.now() - ts) / 60000));
}

async function formatAlert(
  fire: FirePoint,
  sub: { lat: number; lng: number; city_name: string },
  distKm: number,
  etaMinutes: number,
  frontEtaMinutes: number | null,
  level: "danger" | "warning" | "info",
  zoneName: string | null
): Promise<string> {
  const dist = Math.round(distKm * 10) / 10;
  const emoji = level === "danger" ? "🚨" : level === "warning" ? "⚠️" : "ℹ️";
  const cardinal = degreesToCardinal(
    bearingDegrees(sub.lat, sub.lng, fire.latitude, fire.longitude)
  );
  const ageMin = minutesSinceDetection(fire.acqDate, fire.acqTime);
  const windToward = etaMinutes > 0;

  const interpretation = await interpretFire(
    fire,
    sub.city_name,
    dist,
    etaMinutes,
    level
  );

  // WHI-585 — header with immediate value so Telegram notification preview is actionable
  const headerLine = headerFor(level, dist, etaMinutes, windToward);
  let msg = `${emoji} <b>${headerLine}</b>\n\n`;
  msg += `📍 A <b>${dist} km</b> de ${escapeHtml(sub.city_name)}\n`;
  msg += `🧭 Dirección: ${cardinal}\n`;
  msg += `💨 Viento: ${windToward ? "<b>hacia tu posición</b>" : "fuera de tu posición"}`;
  if (windToward) msg += ` (ETA humo ~${etaMinutes} min)`;
  msg += `\n`;
  const frontText = formatFrontEta(frontEtaMinutes);
  if (frontText) {
    msg += `🔥 Si el viento se mantiene, el fuego podría llegar en <b>${frontText}</b> (estimación de peor caso)\n`;
  }
  msg += `${frpBars(fire.frp)} ${fire.frp} MW — ${frpLabel(fire.frp).split(" (")[0]}\n`;
  msg += `🛰️ Fuente: NASA FIRMS · satélite ${satelliteLabel(fire.satellite)}\n`;
  msg += `⏱️ Detectado hace ${ageMin} min\n`;
  if (zoneName) msg += `🌲 Zona: ${escapeHtml(zoneName)}\n`;

  if (interpretation) {
    msg += `\n<i>${escapeHtml(interpretation)}</i>\n`;
  }

  msg += `\n${alertMapLinks(fire.latitude, fire.longitude)}`;
  msg += `\n\n—\nClara · AlertaForestal.org`;
  msg += `\n<i>Datos: NASA FIRMS VIIRS · Open-Meteo</i>`;

  return msg;
}

// WHI-585 — build the alert header line. Telegram's notification preview
// shows the first line only, so we surface the actionable bit (distance,
// smoke ETA) instead of a generic "ALERTA".
function headerFor(
  level: "danger" | "warning" | "info",
  dist: number,
  etaMinutes: number,
  windToward: boolean
): string {
  if (level === "danger" && windToward) {
    return `Foco a ${dist}km — humo en ~${etaMinutes} min`;
  }
  if (level === "danger") {
    return `Foco activo a ${dist}km — viento favorable`;
  }
  if (level === "warning") {
    return `Foco a ${dist}km — atención`;
  }
  return `Foco detectado a ${dist}km`;
}

async function interpretFire(
  fire: FirePoint,
  cityName: string,
  distKm: number,
  etaMinutes: number,
  level: "danger" | "warning" | "info"
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return "";

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages: [
          {
            role: "system",
            content:
              "Sos Clara, el bot de AlertaForestal.org. Interpretá este foco de calor en 2-3 oraciones breves para un ciudadano argentino. Considerá la potencia (FRP), distancia, y si el viento lo afecta. Si el FRP es bajo (<5 MW) en zona petrolera de Neuquen/Mendoza, mencioná que puede ser flaring. Si es alto, sé directa sobre el riesgo. No uses markdown ni emojis. IMPORTANTE — cuando te refieras a vos misma: usá siempre 'Clara' o 'AlertaForestal'. PROHIBIDO usar pronombres ('ella', 'el') o sinonimos ('el sistema', 'la plataforma', 'el servicio', 'la herramienta', 'el bot', 'la app'). Si la frase queda repetitiva, reescribila con sujeto elidido (ej: 'Detecta...' en vez de 'Ella detecta...').",
          },
          {
            role: "user",
            content: `Foco: ${fire.frp} MW, ${distKm} km de ${cityName}, confianza ${fire.confidence}, coordenadas ${fire.latitude},${fire.longitude}. Nivel: ${level}. ${etaMinutes > 0 ? `ETA humo: ${etaMinutes} min.` : "Viento no dirige humo hacia la zona."}`,
          },
        ],
        max_tokens: 150,
        temperature: 0.3,
      }),
    });

    if (!res.ok) return "";
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || "";
  } catch {
    return "";
  }
}

// WHI-547 — confirmation matching: did this FIRMS fire validate a recent
// preliminary GOES alert we already sent to the same subscriber?
type PendingPreliminary = {
  id: number;
  preliminary_sent_at: string;
};

async function findPendingPreliminary(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  chatId: number,
  fire: FirePoint
): Promise<PendingPreliminary | null> {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const { data: rows } = await db
    .from("goes_alerted")
    .select(
      "id, preliminary_sent_at, goes_preliminary!inner(lat, lng)"
    )
    .eq("chat_id", chatId)
    .is("confirmed_sent_at", null)
    .gte("preliminary_sent_at", twoHoursAgo);

  if (!rows || rows.length === 0) return null;

  for (const r of rows) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const gp = (r as any).goes_preliminary;
    if (!gp) continue;
    const d = haversineKm(gp.lat, gp.lng, fire.latitude, fire.longitude);
    if (d <= 5) return { id: r.id, preliminary_sent_at: r.preliminary_sent_at };
  }
  return null;
}

async function formatConfirmedFromPreliminary(
  fire: FirePoint,
  sub: { lat: number; lng: number; city_name: string },
  distKm: number,
  etaMinutes: number,
  frontEtaMinutes: number | null,
  level: "danger" | "warning" | "info",
  preliminarySentAt: string,
  zoneName: string | null
): Promise<string> {
  const dist = Math.round(distKm * 10) / 10;
  const cardinal = degreesToCardinal(
    bearingDegrees(sub.lat, sub.lng, fire.latitude, fire.longitude)
  );
  const ageMin = minutesSinceDetection(fire.acqDate, fire.acqTime);
  const sinceMin = Math.max(0, Math.round((Date.now() - Date.parse(preliminarySentAt)) / 60000));
  const windToward = etaMinutes > 0;

  // WHI-585 — header with immediate value
  const headerLine = windToward
    ? `Foco confirmado a ${dist}km — humo en ~${etaMinutes} min`
    : `Foco confirmado a ${dist}km de ${escapeHtml(sub.city_name)}`;
  let msg = `✅ <b>${headerLine}</b>\n\n`;
  msg += `📍 A <b>${dist} km</b> de ${escapeHtml(sub.city_name)}\n`;
  msg += `🧭 Dirección: ${cardinal}\n`;
  msg += `💨 Viento: ${windToward ? "<b>hacia tu posición</b>" : "fuera de tu posición"}`;
  if (windToward) msg += ` (ETA humo ~${etaMinutes} min)`;
  msg += `\n`;
  const frontText = formatFrontEta(frontEtaMinutes);
  if (frontText) {
    msg += `🔥 Si el viento se mantiene, el fuego podría llegar en <b>${frontText}</b> (estimación de peor caso)\n`;
  }
  msg += `${frpBars(fire.frp)} ${fire.frp} MW — ${frpLabel(fire.frp).split(" (")[0]}\n`;
  msg += `🛰️ Validado por NASA FIRMS (VIIRS 375m, satélite ${satelliteLabel(fire.satellite)})\n`;
  msg += `⏱️ Alerta preliminar hace ${sinceMin} min, confirmada ahora\n`;
  if (zoneName) msg += `🌲 Zona: ${escapeHtml(zoneName)}\n`;
  msg += `\n<i>El foco preliminar GOES que te avisamos antes acaba de ser ` +
    `confirmado por la pasada de VIIRS. La detección era real, no falsa alarma. ` +
    (level === "danger"
      ? `Riesgo alto por proximidad y viento — tomá precauciones.`
      : level === "warning"
        ? `Mantenete atento al avance del foco.`
        : `No hay riesgo inmediato pero seguimos monitoreando.`) +
    `</i>\n`;
  msg += `\n${alertMapLinks(fire.latitude, fire.longitude)}`;
  msg += `\n\n—\nClara · AlertaForestal.org · GOES-19 + NASA FIRMS`;

  return msg;
}

/**
 * Capa "campo y pastizal" (Seba, 28/9): pastizal, campo, arbustal y quemas
 * FUERA de las zonas de bosque, a ≤ 20 km, sólo fuegos intensos (a ≤ 12 km,
 * desde el 28/12, también más débiles), sin industrias. Un aviso por INCIDENTE:
 * si esta persona ya recibió uno de campo a ≤ 2 km en las últimas 24 h, éste es
 * el mismo incendio y no se repite.
 *
 * Mismo lock que la de bosque (INSERT en `ai_alerted_fires`), con claves
 * prefijadas "c:" para no chocar con las suyas.
 */
async function sendCampoAlerts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  fires: FirePoint[],
  subscribers: { chat_id: number; lat: number; lng: number; city_name: string; campo_enabled: boolean | null }[],
  windCache: Map<string, Awaited<ReturnType<typeof fetchWind>>>
): Promise<{ sent: number; skippedSameIncident: number }> {
  let sent = 0;
  let skippedSameIncident = 0;
  const pairs = selectCampoPairs(fires, subscribers);
  if (pairs.length === 0) return { sent, skippedSameIncident };

  // Sus claves de campo de las últimas 24 h, leídas una vez por persona y
  // actualizadas al mandar: dos detecciones del mismo incendio en la misma
  // corrida también cuentan como uno.
  const desde = new Date(Date.now() - CAMPO_INCIDENT_HOURS * 3600e3).toISOString();
  const recientesPorChat = new Map<number, string[]>();

  for (const { fire, sub, distKm } of pairs) {
    const fireKey = campoFireKey(fire);
    let recientes: string[] | undefined = recientesPorChat.get(sub.chat_id);
    if (recientes === undefined) {
      const { data, error } = await db
        .from("ai_alerted_fires")
        .select("fire_key")
        .eq("chat_id", sub.chat_id)
        .like("fire_key", `${CAMPO_KEY_PREFIX}%`)
        .gte("alerted_at", desde);
      if (error) {
        // Without the history we cannot tell a new fire from a repeat: skip
        // this person this run rather than risk a burst of duplicates.
        log.error({ event: "campo.history_failed", chatId: sub.chat_id, err: error.message });
        continue;
      }
      const leidas: string[] = (data ?? []).map((r: { fire_key: string }) => r.fire_key);
      recientesPorChat.set(sub.chat_id, leidas);
      recientes = leidas;
    }
    if (yaAvisadoMismoIncendio(fire, recientes)) {
      skippedSameIncident++;
      continue;
    }

    const { data: claimed, error: claimErr } = await db
      .from("ai_alerted_fires")
      .insert({ fire_key: fireKey, chat_id: sub.chat_id, alerted_at: new Date().toISOString() })
      .select("fire_key")
      .single();
    if (claimErr || !claimed) {
      if (claimErr && claimErr.code !== "23505") {
        log.error({ event: "campo.claim_failed", fireKey, chatId: sub.chat_id, code: claimErr.code, err: claimErr.message });
      }
      continue;
    }
    recientes.push(fireKey);

    let wind = windCache.get(fireKey);
    if (!wind) {
      wind = await fetchWind(fire.latitude, fire.longitude);
      windCache.set(fireKey, wind);
    }
    const smoke = smokeHeadsTowardUser(sub.lat, sub.lng, fire.latitude, fire.longitude, wind.windDirection);
    const eta = smokeEtaMinutes(distKm, wind.windSpeed, smoke.headsToward);
    const frontEta = alertFrontEtaMinutes({
      headsToward: smoke.headsToward,
      distKm,
      wind,
      forestZone: fire.forestZone,
      at: new Date(),
    });

    const sendResult = await sendMessage(sub.chat_id, formatCampoAlert(fire, sub, distKm, eta, frontEta), {
      reply_markup: buildFeedbackKeyboard("f:" + fireKey),
    });
    if (!sendResult.ok) {
      log.error({ event: "campo.send_failed", fireKey, chatId: sub.chat_id, status: sendResult.status, err: sendResult.description });
      continue;
    }
    log.info({ event: "campo.sent", fireKey, chatId: sub.chat_id, distKm: Math.round(distKm) });
    sent++;
  }
  return { sent, skippedSameIncident };
}

/**
 * El aviso de campo. Dice lo que es — un incendio de campo o pastizal, no de
 * bosque — para que no se lea como una emergencia forestal, y cómo apagarlo.
 */
function formatCampoAlert(
  fire: FirePoint,
  sub: { lat: number; lng: number; city_name: string },
  distKm: number,
  etaMinutes: number,
  frontEtaMinutes: number | null
): string {
  const dist = Math.round(distKm * 10) / 10;
  const cardinal = degreesToCardinal(bearingDegrees(sub.lat, sub.lng, fire.latitude, fire.longitude));
  const ageMin = minutesSinceDetection(fire.acqDate, fire.acqTime);
  const windToward = etaMinutes > 0;

  let msg = `🌾 <b>Incendio de campo a ${dist} km${windToward ? ` — humo en ~${etaMinutes} min` : ""}</b>\n\n`;
  msg += `📍 A <b>${dist} km</b> de ${escapeHtml(sub.city_name)}\n`;
  msg += `🧭 Dirección: ${cardinal}\n`;
  msg += `💨 Viento: ${windToward ? "<b>hacia tu posición</b>" : "fuera de tu posición"}`;
  if (windToward) msg += ` (ETA humo ~${etaMinutes} min)`;
  msg += `\n`;
  const frontText = formatFrontEta(frontEtaMinutes);
  if (frontText) {
    msg += `🔥 Si el viento se mantiene, el fuego podría llegar en <b>${frontText}</b> (estimación de peor caso)\n`;
  }
  msg += `${frpBars(fire.frp)} ${fire.frp} MW — ${frpLabel(fire.frp).split(" (")[0]}\n`;
  msg += `🛰️ Fuente: NASA FIRMS · satélite ${satelliteLabel(fire.satellite)} · detectado hace ${ageMin} min\n`;
  msg += `\n<i>Fuera de las zonas de bosque: puede ser pastizal, campo, arbustal o una quema agrícola que se extendió. Si ves humo o fuego cerca, llamá al 100 (bomberos).</i>\n`;
  msg += `\n${alertMapLinks(fire.latitude, fire.longitude)}`;
  msg += `\n\n—\nClara · AlertaForestal.org`;
  msg += `\n<i>Para dejar de recibir avisos de campo y pastizal: /campo</i>`;
  return msg;
}
