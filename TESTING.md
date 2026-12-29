# Cómo testear lo hecho hoy (2026-05-11)

Esta guía cubre todo lo que se desplegó hoy:
- WHI-545 Pipeline GOES-19 (production)
- WHI-546 v1 filtros + v2 persistencia temporal
- WHI-547 Alertas preliminares GOES + confirmación FIRMS
- Landing: data sources actualizados + métrica "Preliminares 24h"
- RLS habilitado en 8 tablas
- WHI-581 (manual — pendiente acción del owner)

## 0. Verificación rápida visual (2 min)

```
1. Abrí https://alertaforestal.org
2. Scrollá a "Cómo funciona" → paso 02 menciona GOES-19 + FIRMS
3. Scrollá a "Fuentes de datos" → aparece NOAA GOES-19 con icon de satélite
4. Tira de métricas → "Preliminares 24h" en la cuarta tarjeta
5. Footer → columna Datos incluye link a NOAA GOES-19
```

Si las 5 cosas se ven, el deploy de WHI-547 está vivo.

## 1. Pipeline GOES productivo (WHI-545)

### 1.1 — Disparar manualmente el cron

Vía Supabase SQL Editor (el secret lo lee `clara_cron_secret()`, no hace falta copiarlo). Usar
`alertaincendios.vercel.app`: el dominio propio redirige y pg_net no sigue redirecciones.

```sql
SELECT net.http_get(
  'https://alertaincendios.vercel.app/api/goes-sync',
  headers := jsonb_build_object('Authorization', 'Bearer ' || clara_cron_secret()),
  timeout_milliseconds := 60000
) AS request_id;
```

Devuelve un `request_id`. Esperá ~10 segundos y consultá:

```sql
SELECT id, status_code, LEFT(content::text, 600) AS body, created
FROM net._http_response
WHERE id = <request_id_devuelto>;
```

**Lo que esperás ver:**
```json
{
  "ok": true,
  "error": null,
  "scan_start": "2026-05-11T13:30:21.8Z",
  "s3_key": "ABI-L2-FDCF/2026/131/13/OR_ABI-L2-FDCF-M6_G19_*.nc",
  "detections_kept": 0,   // o N si hay fuegos en ARG
  "inserted": 0,          // mismo N
  "persistent": 0,        // cuántos tienen seen_in_scans >= 2
  "timing_seconds": {"download": 0.07, "process": 2.1, "total": 2.39}
}
```

### 1.2 — Ver el job pg_cron programado

```sql
SELECT jobid, jobname, schedule, command FROM cron.job
WHERE jobname IN ('goes-sync', 'goes-alerts')
ORDER BY jobname;
```

Esperás:
- `goes-sync` schedule `5,15,25,35,45,55 * * * *`
- `goes-alerts` schedule `7,17,27,37,47,57 * * * *`

### 1.3 — Ver últimas corridas y resultado HTTP

```sql
SELECT j.jobname, r.start_time, r.status, LEFT(r.return_message, 200) AS msg
FROM cron.job j
JOIN cron.job_run_details r ON r.jobid = j.jobid
WHERE j.jobname IN ('goes-sync', 'goes-alerts')
ORDER BY r.start_time DESC
LIMIT 20;
```

## 2. Filtros v1 + v2 (WHI-546)

### 2.1 — Re-correr el spike local con filtros sobre data histórica

```bash
cd scripts/goes-spike
source venv/bin/activate
python evaluate.py
```

Salida esperada (puede variar levemente por nuevos scans):
```
scan_time (UTC)         global  arg_raw →  mask  poly  urban  dedup   kept%
2026-05-11 13:30:21        104        2 →     1     1      1      1     50%
2025-11-15 18:50:20        920       13 →     5     2      1      1      8%
...
```

CSV de focos sobrevivientes en `out/evaluation_<timestamp>_survivors.csv`.

### 2.2 — Verificar v2 columna persistence

```sql
SELECT
  count(*) AS total,
  count(*) FILTER (WHERE seen_in_scans >= 2) AS persistent,
  max(seen_in_scans) AS max_scans
FROM goes_preliminary
WHERE detected_at >= now() - interval '24 hours';
```

En temporada baja (mayo) el conteo va a ser 0. Cuando arranque temporada (oct-mar)
el campo `seen_in_scans` se va a llenar para focos reales.

## 3. Alertas preliminares + confirmación (WHI-547)

### 3.1 — Trigger manual del endpoint

```sql
SELECT net.http_get(
  'https://alertaincendios.vercel.app/api/goes-alerts',
  headers := jsonb_build_object('Authorization', 'Bearer ' || clara_cron_secret()),
  timeout_milliseconds := 60000
);
```

Respuesta esperada (sin focos en goes_preliminary):
```json
{"processed": 0, "alerts": 0, "reason": "no_recent_detections"}
```

### 3.2 — Simular un foco para testear la lógica end-to-end (avanzado)

Si querés ver una alerta preliminar real en Telegram **antes** que la temporada
empiece, podés inyectar un foco de prueba:

```sql
-- Inyectar foco a 50 km de un subscriber existente (ajustá lat/lng al tuyo)
INSERT INTO goes_preliminary (lat, lng, mask, mask_label, frp_mw, scan_start, high_confidence, detected_at, seen_in_scans)
VALUES (
  -38.5, -70.0,   -- cambia a algo ~50km de tu ubicación de subscriber
  30, 'tf_fire_good_quality',
  25.0,
  now(),
  true,
  now(),
  2
);
```

Luego disparar `/api/goes-alerts` (paso 3.1). Deberías recibir la alerta
preliminar en Telegram. Borrá la fila después:

```sql
DELETE FROM goes_preliminary WHERE mask_label LIKE '%fire_good_quality%'
  AND detected_at > now() - interval '1 hour'
  AND frp_mw = 25.0;
```

### 3.3 — Inspeccionar tabla de alertas enviadas

```sql
SELECT ga.id, ga.chat_id, ga.preliminary_sent_at, ga.confirmed_sent_at, ga.firms_fire_key,
       gp.lat, gp.lng, gp.mask_label
FROM goes_alerted ga
JOIN goes_preliminary gp ON gp.id = ga.goes_id
ORDER BY ga.preliminary_sent_at DESC
LIMIT 20;
```

Si `confirmed_sent_at` es NULL → preliminar sin confirmar todavía. Si tiene
fecha + `firms_fire_key` → FIRMS validó la detección preliminar y se mandó
el mensaje "CONFIRMADO".

## 4. RLS (security)

### 4.1 — Verificar que RLS quedó habilitado

```sql
SELECT relname AS table_name, relrowsecurity AS rls_enabled
FROM pg_class
WHERE relname IN (
  'subscribers', 'ai_alerted_fires', 'fires_cache', '_fires_sync_state',
  'fires_daily_history', 'lightning_alerted', 'goes_preliminary', 'goes_alerted'
)
ORDER BY relname;
```

Las 8 tablas deben dar `rls_enabled = true`.

### 4.2 — Verificar que nada se rompió

- Visitá https://alertaforestal.org → si las "Incendios 24h" muestran
  números, los reads desde el service role funcionan.
- Mandá `/estado` al bot → si responde con focos, los queries del bot funcionan.
- Trigger manual de `/api/goes-sync` (paso 1.1) → si inserta, los writes
  funcionan.

Si algo se rompe, hay que agregar policies. Probablemente no haga falta
porque toda la app usa service_role.

## 5. Bot Telegram nuevo (WHI-581) — MANUAL, no automatizado

Pasos detallados en `scripts/WHI-581-bot-rotation.md`. Resumen:

1. Actualizar `TELEGRAM_BOT_TOKEN` en Vercel env vars (Production + Preview + Dev)
2. Redeploy production
3. `curl -F "url=https://alertaforestal.org/api/bot/telegram" https://api.telegram.org/bot<NEW_TOKEN>/setWebhook`
4. Mandar `/start` al bot nuevo → si responde, listo
5. Revocar el bot viejo en @BotFather (`/mybots` → bot viejo → Revoke)

## 6. Spike local — desde cero (opcional, validación independiente)

Si querés correr el spike Python desde tu mac:

```bash
cd scripts/goes-spike
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
python spike.py                        # último frame
python spike.py --at 2025-11-15T18:00  # frame de peak season
python evaluate.py                     # filtros sobre 4 scans
```

Output en `out/`. Tiempos esperados:
- `spike.py`: ~3s (descarga + parse)
- `evaluate.py`: ~12s (4 scans secuenciales)

## 7. FWI fire-danger engine

### 7.1 — Disparar manualmente el cron

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" https://alertaincendios.vercel.app/api/fire-danger-sync | python3 -m json.tool
```

**Forma esperada de la respuesta:**
```json
{
  "ok": true,
  "date": "2026-06-18",
  "zones": [
    {"zone": "tdf-norte-estepa", "seeded": true, "days": 16, "today_class": "moderado"},
    {"zone": "tdf-sur-bosque",   "seeded": true, "days": 16, "today_class": "bajo"}
  ]
}
```

- `seeded: true` → la zona no tenía estado previo y se corrió el spin-up con ~30 días históricos.
- `seeded: false` → se leyó el estado llevado de `fire_danger_state` (comportamiento normal en llamadas posteriores).
- Una segunda llamada el mismo día **no** debe duplicar filas en `fire_danger` (UNIQUE por `zone_id, computed_at, target_date`) y debe devolver `seeded: false`.

### 7.2 — Tests unitarios locales (21 tests)

El paquete `fire_danger/` incluye suite de pytest. Requiere el venv local (PEP 668):

```bash
./.venv/bin/python -m pytest -q
```

Salida esperada: 21 tests passed.

### 7.3 — Verificar persistencia en Supabase (read-only)

Filas de forecast por zona (~16 por cada una):
```sql
SELECT zone_id, count(*) FROM public.fire_danger GROUP BY 1;
```

Estado llevado (una fila por zona, fecha de hoy):
```sql
SELECT zone_id, date, ffmc, dmc, dc FROM public.fire_danger_state;
```

## 8. MAP_KEY inválida — guard + alerta + /rotarkey

Simula el incidente recurrente de key FIRMS invalidada (spec
`docs/superpowers/specs/2026-07-21-firms-mapkey-detection-rotation-design.md`)
sin tocar la key real.

### 8.1 — Alerta del monitor

En Supabase SQL Editor:

```sql
INSERT INTO _clara_config (key, value, updated_at)
VALUES ('firms_sync_error', now()::text || ' | Invalid MAP_KEY. (test)', now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

Disparar el monitor (o esperar ≤15 min al pg_cron):

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://alertaincendios.vercel.app/api/monitor/fires-freshness
# → {"key":"alert_key_invalid","notified":true,...}
```

Debe llegar el Telegram "🔑 MAP_KEY de FIRMS inválida" al admin. Una segunda
corrida devuelve `"key":"none"` (anti-spam). Limpiar el flag:

```sql
DELETE FROM _clara_config WHERE key = 'firms_sync_error';
```

La corrida siguiente manda el "✅ operativa" (recovery) y borra
`firms_key_alerted_at`.

### 8.2 — /rotarkey

Desde el chat admin del bot:

- `/rotarkey` (sin argumento) → mensaje de uso.
- `/rotarkey basura123` → "❌ NASA rechazó esa key" con `Invalid MAP_KEY.`.
- `/rotarkey <key actual válida>` → "✅ Key validada contra NASA y rotada." (rotación
  no-op), borra el mensaje con la key (si `deleteMessage` tuvo éxito) y borra
  `firms_sync_error`. La confirmación "✅ MAP_KEY de FIRMS operativa" **no** la manda
  `/rotarkey` — llega del monitor tras el próximo sync exitoso, solo si había una alerta
  previa (`firms_key_alerted_at` presente).
- Desde un chat NO admin → "Comando no reconocido".

Verificar que `bot_commands_log` registró `/rotarkey` SIN el argumento:

```sql
SELECT command, args FROM bot_commands_log
WHERE command = '/rotarkey' ORDER BY created_at DESC LIMIT 3;
-- args debe ser NULL en todas
```

### 8.3 — Guard SQL (destructivo suave — opcional)

Con el guard aplicado, un body no-CSV no pisa el cache. Verificable solo en un
incidente real; mientras tanto alcanza con la verificación post-aplicación del
archivo `scripts/sql/whi-firms-body-guard.sql`.

## Tabla resumen — qué SQL pegar para qué pregunta

| Pregunta | SQL |
|---|---|
| ¿Anda el pipeline GOES? | `SELECT * FROM net._http_response WHERE created > now() - interval '1 hour' ORDER BY created DESC LIMIT 5;` |
| ¿Hay focos en Argentina? | `SELECT count(*), max(detected_at) FROM goes_preliminary WHERE detected_at > now() - interval '24 hours';` |
| ¿Cuántos preliminares se persistieron? | `SELECT count(*) FROM goes_preliminary WHERE seen_in_scans >= 2;` |
| ¿A quién alertamos hoy? | `SELECT chat_id, count(*) FROM goes_alerted WHERE preliminary_sent_at > now() - interval '24 hours' GROUP BY chat_id;` |
| ¿Cuántos cron jobs hay? | `SELECT jobname, schedule FROM cron.job ORDER BY jobname;` |
| ¿RLS está bien? | `SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('goes_preliminary', 'goes_alerted', 'subscribers');` |
