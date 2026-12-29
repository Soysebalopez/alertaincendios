-- Cambiar CRON_SECRET sin que ningún job reciba un 401 en el medio.
--
-- Antes: `cron_auth` publicado (acepta CRON_SECRET_NEXT) y todos los jobs por
-- encabezado (scripts/sql/cron-auth-encabezado.sql). La parte 3 frena si falta
-- lo segundo.
--
-- El valor nuevo lo genera la base y nunca se escribe en una consulta: el SQL
-- Editor guarda lo que se corre. No pegarlo en chats, PRs ni commits.
-- Correr una parte por vez.


-- ─── PARTE 1 · Generar la clave nueva ───────────────────────────────────────
-- Falla si quedó una rotación a medias (ya existe cron_secret_next).

insert into public._clara_config (key, value, updated_at)
values ('cron_secret_next',
        replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), now());

-- Después, en Vercel (proyecto alertaforestal → Settings → Environment Variables):
--   1. Copiar el valor de `cron_secret_next` desde el Table Editor (_clara_config).
--   2. Crear CRON_SECRET_NEXT con ese valor, en Production.
--   3. Hacer Redeploy de producción y esperar a que quede Ready.
-- Desde ahí Vercel acepta las dos claves y los jobs siguen con la vieja.


-- ─── PARTE 2 · Probar la clave nueva ────────────────────────────────────────

select net.http_get(
  'https://alertaincendios.vercel.app/api/monitor/fires-freshness',
  headers := jsonb_build_object('Authorization', 'Bearer ' ||
    (select value from public._clara_config where key = 'cron_secret_next')),
  timeout_milliseconds := 30000
) as pedido;

-- Unos segundos después, con el número que devolvió. Tiene que dar 200. Con
-- 401 no seguir: falta el redeploy o el valor quedó mal copiado.
-- select status_code, error_msg from net._http_response where id = <PEDIDO>;


-- ─── PARTE 3 · Pasar los jobs a la clave nueva ──────────────────────────────

do $rotar$
declare
  nueva text;
  pendientes text;
begin
  -- Todo tiene que leer la clave de clara_cron_secret() y mandarla por
  -- encabezado. Un job con la clave escrita, o que la lea de otro lado, se
  -- quedaría con la vieja y dejaría de correr.
  select string_agg(nombre, ', ') into pendientes
  from (
    select 'job ' || coalesce(jobname, jobid::text) as nombre, command as codigo from cron.job
    union all
    select 'función ' || p.oid::regprocedure::text, p.prosrc
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
  ) todo
  where codigo ~ '[?&]secret=|current_setting\(''app\.cron_secret'''
     or position(clara_cron_secret() in codigo) > 0;
  if pendientes is not null then
    raise exception 'Falta pasar al encabezado: %. Correr antes cron-auth-encabezado.sql', pendientes;
  end if;

  select value into nueva from public._clara_config where key = 'cron_secret_next';
  if nueva is null then
    raise exception 'Falta cron_secret_next: correr antes la parte 1';
  end if;

  update public._clara_config set value = nueva, updated_at = now() where key = 'cron_secret';

  if clara_cron_secret() is distinct from nueva then
    raise exception 'clara_cron_secret() no lee _clara_config.cron_secret: se deshace todo';
  end if;
end
$rotar$;

-- 15 minutos después no tiene que haber ningún 401:
-- select status_code, count(*), max(created) from net._http_response
-- where created > now() - interval '15 minutes' group by 1 order by 1;


-- ─── PARTE 4 · Dar de baja la clave vieja ───────────────────────────────────
-- 1. Si el crontab de la Mac sigue corriendo scripts/sync-fires.sh
--    (`crontab -l`), poner la clave nueva en scripts/sync-fires.env.
-- 2. En Vercel: editar CRON_SECRET y pegar el mismo valor, borrar
--    CRON_SECRET_NEXT y hacer Redeploy. Cuando queda Ready, la vieja no sirve más.
-- 3. Recién entonces, borrar la copia:

-- delete from public._clara_config where key = 'cron_secret_next';

-- 4. Si alguna vez se configuró app.cron_secret (whi-545), sacarlo. Esta
--    consulta dice si existe, sin mostrar el valor:

select count(*) > 0 as existe_app_cron_secret
from pg_db_role_setting, unnest(setconfig) as c
where c like 'app.cron_secret=%';

-- alter database postgres reset app.cron_secret;
