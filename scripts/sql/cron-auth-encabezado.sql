-- Pasar los jobs de pg_cron de `?secret=` a `Authorization: Bearer`.
--
-- Correr en el SQL Editor de Supabase (proyecto qmzuwnilehldvobjsbcs), una
-- parte por vez y en orden. Los endpoints aceptan las dos formas, así que se
-- puede correr antes o después de publicar `cron_auth`, y ningún job se corta.
--
-- El valor del secret no aparece en ningún resultado: lo lee
-- clara_cron_secret() del lado de la base y las partes 1 y 4 lo tapan.
--
-- Para cambiar el secret después: scripts/sql/cron-secret-rotacion.sql


-- ─── PARTE 1 · Mirar (sólo lectura) ─────────────────────────────────────────
-- Todos los jobs y las funciones que mandan el secret por la dirección. La
-- parte 3 decide con lo que hay acá, no con lo que dice el repo.

select 'job' as tipo, jobname as nombre, schedule, active, username,
       replace(regexp_replace(command, 'secret=[^''&\s]+', 'secret=<TAPADO>', 'g'),
               clara_cron_secret(), '<TAPADO>') as comando
from cron.job
union all
select 'funcion', p.oid::regprocedure::text, null, null, pg_get_userbyid(p.proowner),
       replace(regexp_replace(p.prosrc, 'secret=[^''&\s]+', 'secret=<TAPADO>', 'g'),
               clara_cron_secret(), '<TAPADO>')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prosrc ~ '[?&]secret=|current_setting\(''app\.cron_secret''' and n.nspname not in ('pg_catalog', 'information_schema')
order by 1 desc, 2;


-- ─── PARTE 2 · Probar el encabezado con un pedido ───────────────────────────
-- Usa el monitor de frescura: sólo mira el caché y avisa al admin si está
-- viejo. Correr las dos consultas por separado, con unos segundos en el medio.

select net.http_get(
  'https://alertaincendios.vercel.app/api/monitor/fires-freshness',
  headers := jsonb_build_object('Authorization', 'Bearer ' || clara_cron_secret()),
  timeout_milliseconds := 30000
) as pedido;

-- Tiene que dar 200 con el número que devolvió la anterior. Si da 401, no
-- seguir: el secret de la base y el de Vercel no coinciden.
-- select status_code, error_msg from net._http_response where id = <PEDIDO>;


-- ─── PARTE 3 · Pasar todo al encabezado ─────────────────────────────────────
-- Un solo bloque: si algo no tiene la forma esperada, falla y no cambia NADA.
-- Conserva nombre, horario, dirección y timeout de cada job; sólo mueve el
-- secret. Correrlo dos veces no hace daño.

do $migrar$
declare
  r record;
  nuevo text;
  antes jsonb;
  despues jsonb;
  foto constant text :=
    'select jsonb_agg(jsonb_build_array(jobid, jobname, schedule, active, database, username) order by jobid) from cron.job';
begin
  execute foto into antes;

  -- Funciones que arman la dirección con el secret (v_url || '?secret=' || v_secret)
  -- o que todavía lo leen del ajuste viejo app.cron_secret (whi-545) y no de
  -- clara_cron_secret(): ésas quedarían con la clave anterior al rotar.
  for r in
    select p.oid, p.oid::regprocedure::text as nombre
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosrc ~ '[?&]secret=|current_setting\(''app\.cron_secret''' and p.prokind = 'f'
      and n.nspname not in ('pg_catalog', 'information_schema')
  loop
    nuevo := regexp_replace(
      pg_get_functiondef(r.oid),
      '\s*\|\|\s*''\?secret=''\s*\|\|\s*((?:\w+\.)?\w+(?:\(\))?)',
      E',\n    headers := jsonb_build_object(''Authorization'', ''Bearer '' || \\1)', 'g');
    nuevo := regexp_replace(nuevo,
      'current_setting\(''app\.cron_secret''\s*(?:,\s*true\s*)?\)', 'clara_cron_secret()', 'gi');
    if nuevo ~ '[?&]secret=|current_setting\(''app\.cron_secret''' then
      raise exception 'La función % arma la dirección de otra forma: hay que pasarla a mano', r.nombre;
    end if;
    execute nuevo;
    raise notice 'función % lista', r.nombre;
  end loop;

  -- Jobs con la dirección escrita, con el secret de clara_cron_secret() o literal.
  for r in select * from cron.job where command ~ '[?&]secret=' order by jobid loop
    if r.jobname is null or r.username <> current_user or r.database <> current_database() then
      raise exception 'El job % (%) no tiene nombre o es de otro usuario o base: hay que pasarlo a mano',
        r.jobid, coalesce(r.jobname, 'sin nombre');
    end if;

    nuevo := regexp_replace(
      r.command,
      '\?secret=(?:''\s*\|\|\s*(?:public\.)?clara_cron_secret\(\)|[^''&\s]+'')',
      E''',\n      headers := jsonb_build_object(''Authorization'', ''Bearer '' || clara_cron_secret())', 'g');
    nuevo := regexp_replace(nuevo, ';\s*$', '');

    if nuevo ~ '[?&]secret=' or nuevo ~ ';' or nuevo !~* '^\s*select\s+net\.http_get\(' then
      raise exception 'El job % tiene otra forma: hay que pasarlo a mano', r.jobname;
    end if;

    -- EXPLAIN revisa que el comando nuevo sea válido sin hacer el pedido.
    execute 'explain ' || nuevo;
    perform cron.schedule(r.jobname, r.schedule, nuevo);
    raise notice 'job % listo', r.jobname;
  end loop;

  execute foto into despues;
  if antes is distinct from despues then
    raise exception 'Cambió algo más que el comando de los jobs: se deshace todo';
  end if;
end
$migrar$;


-- ─── PARTE 4 · Comprobar ────────────────────────────────────────────────────
-- Volver a correr la PARTE 1: ningún comando tiene que decir `secret=`.
--
-- Las respuestas, 15 minutos después: no tiene que haber ningún 401. (La tabla
-- guarda unas horas y también tiene los pedidos a la NASA.)

select status_code, count(*) as respuestas, max(created) as ultima
from net._http_response
where created > now() - interval '15 minutes'
group by 1 order by 1;
