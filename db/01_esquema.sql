-- ===========================================================================
-- HelpMaps · EL ESQUEMA. Esto es lo que hace falta para levantar un despliegue.
-- ===========================================================================
--
-- Córrelo entero, de una vez, en el editor SQL de un proyecto Supabase nuevo. Después
-- `02_emergencia.sql` (qué país es este despliegue) y `03_verificacion.sql` (comprobar
-- que no hay nada expuesto). Con esos tres archivos la base queda lista.
--
-- Idempotente de principio a fin: correrlo dos veces no rompe nada ni duplica nada.
-- Es agnóstico de país — acá no hay una sola coordenada, ni un color, ni una palabra en
-- español que dependa de dónde se despliegue. Eso vive en `02_emergencia.sql`.
--
-- ---------------------------------------------------------------------------
-- POR QUÉ ESTE ARCHIVO Y NO `db/schema.sql`
--
-- `schema.sql` es un volcado de contexto y lo dice en su primera línea: "no está pensado
-- para ejecutarse". Tiene las 15 tablas y NADA más — cero políticas, cero RLS, cero
-- funciones, cero triggers, cero índices.
--
-- En este proyecto eso no es una omisión menor. El navegador habla con Supabase
-- DIRECTAMENTE con la anon key, que es pública por diseño, así que RLS no es una capa más
-- de defensa: es TODA la defensa. Una base levantada desde `schema.sql` tendría las 15
-- tablas legibles y escribibles por cualquiera — `submissions`, `volunteer_requests`,
-- `audit_log`, `staff_users`, `profiles`, `favourites` —, o sea los nombres, correos y
-- teléfonos de quien pidió ayuda o se ofreció a darla.
--
-- Lo que este archivo añade sobre aquél: 45 políticas, 13 funciones, 14 triggers, los
-- índices y `enable row level security` en las 15 tablas.
--
-- ---------------------------------------------------------------------------
-- CÓMO SE CONSTRUYÓ, Y POR QUÉ SE PUEDE CONFIAR EN ÉL
--
-- Es la concatenación EN ORDEN de las diez migraciones que se fueron aplicando
-- (001…010), no una reescritura a mano. Correrlo equivale exactamente a correrlas una
-- tras otra, que es lo que se hizo contra la base real.
--
-- Y está verificado contra producción, no contra la lectura de nadie: se introspeccionó
-- la base viva (`pg_policies`, `pg_proc`, `pg_trigger`, `pg_indexes`) y se comparó objeto
-- por objeto. 13 funciones y 14 triggers, idénticos. 45 políticas finales, idénticas.
-- Cero desviaciones.
--
-- ⚠️ HAY REDEFINICIONES A PROPÓSITO, y por eso el orden no se puede alterar:
--
--   `is_admin()`   se define en 002 y 008 la REESCRIBE para que un superadmin cuente
--                  también como admin.
--   `audit_row()`  se define en 004 y 006 la REESCRIBE para que el registro sepa a qué
--                  emergencia pertenece cada cambio.
--   17 políticas   creadas en 001…005 sin alcance, y 008 las suelta y las recrea
--                  acotadas por emergencia. Por eso hay 62 sentencias `create policy`
--                  y sólo 45 políticas al final: gana la última, como en producción.
--   Las lecturas   `016_politicas`, al final del todo, junta en UNA política por tabla,
--   y los `for all` rol y verbo las que las secciones de arriba fueron sumando. Para
--                  saber quién ve qué hoy en esas tablas, se mira allí.
--
-- Mover una sección hacia arriba deja la definición VIEJA como buena. No lanza ningún
-- error: simplemente deja la base con menos protección de la que cree tener.
-- ===========================================================================




-- ###########################################################################
-- ### 001_core
-- ###########################################################################

-- HelpMaps · esquema base (1 de 4) — corre esto PRIMERO en el proyecto Supabase de este país.
--
-- Idempotente: se puede volver a correr sin romper nada.
--
-- Decisión de diseño que importa al clonar: `locations.region` es TEXT, no un enum.
-- La versión anterior usaba un enum de Postgres por país y agregar una región exigía
-- `ALTER TYPE` antes de poder insertar una sola fila — un bloqueo en plena emergencia.
-- Aquí las regiones válidas viven en `src/country/presets/<pais>.ts` y el panel de staff
-- solo ofrece esas. El costo aceptado: un INSERT hecho a mano por SQL puede escribir una
-- región que la app no conoce; esa fila aparece en el mapa pero no en el filtro por
-- región. La consulta al final de este archivo las encuentra.

-- ---------------------------------------------------------------------------
-- updated_at: se toca solo cuando la fila REALMENTE cambió.
-- Un pipeline que reescribe todas las filas cada 5 minutos, si no, deja "actualizado
-- hace 1 minuto" en puntos que nadie confirmó hace semanas — y esa fecha es justo lo
-- que una familia usa para decidir si el lugar sigue abierto.
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE'
     and to_jsonb(new) - 'updated_at' is not distinct from to_jsonb(old) - 'updated_at' then
    return old;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- locations — el objetivo de todos los joins: pines, filtros, rutas de detalle.
-- ---------------------------------------------------------------------------
create table if not exists public.locations (
  id            text primary key,
  name          text not null,
  type          text not null check (type in
                  ('shelter','donation_centre','comedor','iniciativa','hospital','morgue')),
  -- Código de región. Debe coincidir con un `Region.code` del CountryConfig activo.
  region        text,
  municipality  text,
  lat           double precision not null,
  lng           double precision not null,
  address       text,
  phone         text,
  whatsapp      text,
  aliases       text[] not null default '{}',
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists locations_active_idx on public.locations (active) where active;
create index if not exists locations_region_idx on public.locations (region);
create index if not exists locations_type_idx on public.locations (type);

drop trigger if exists trg_locations_touch on public.locations;
create trigger trg_locations_touch before update on public.locations
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- center_info — 1:1 con locations: qué RECIBE y qué NECESITA este punto ahora.
--
-- Tabla aparte a propósito: las necesidades cambian a diario, la ubicación casi nunca,
-- y las edita gente distinta con expectativas distintas.
--
-- `status` NULL significa DESCONOCIDO y así debe mostrarse. Nada, en ninguna capa,
-- puede asumir 'abierto' por defecto: decir que un punto cerrado está abierto es el
-- único error de este campo que manda a una familia a una puerta cerrada.
-- ---------------------------------------------------------------------------
create table if not exists public.center_info (
  location_id       text primary key references public.locations(id) on delete cascade,
  status            text check (status in ('abierto','lleno','cerrado')),
  receives          text[] not null default '{}',
  needs             text,
  help              text[] not null default '{}'
                      check (help <@ array['voluntariado','especie','oficios','difusion','economico']::text[]),
  category          text,
  description       text,
  schedule          text,
  contact_name      text,
  social_url        text,
  is_animal         boolean not null default false,
  last_confirmed_at timestamptz,
  source            text,
  external_id       text unique,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists center_info_status_idx on public.center_info (status);

drop trigger if exists trg_center_info_touch on public.center_info;
create trigger trg_center_info_touch before update on public.center_info
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- app_settings — una sola fila. Mantenimiento y aviso global.
--
-- Cuando el equipo baja los datos para reverificarlos, el mapa queda vacío a propósito
-- y sin aviso se lee como "no hay nadie" — alarmante para quien busca ayuda. La app
-- sigue usable: esto es un aviso, nunca un bloqueo.
-- ---------------------------------------------------------------------------
create table if not exists public.app_settings (
  id          boolean primary key default true check (id),
  maintenance boolean not null default false,
  notice      text,
  updated_at  timestamptz not null default now()
);

insert into public.app_settings (id) values (true) on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- RLS — lectura pública, escritura solo de staff (se define en 002_staff.sql).
--
-- Con la app escribiendo directo a estas tablas usando la anon key, RLS es lo ÚNICO
-- que protege los datos. No asumas que está bien: corre db/03_verificacion.sql.
-- ---------------------------------------------------------------------------
alter table public.locations   enable row level security;
alter table public.center_info enable row level security;
alter table public.app_settings enable row level security;

drop policy if exists locations_public_read on public.locations;
create policy locations_public_read on public.locations
  for select to anon, authenticated using (true);

drop policy if exists center_info_public_read on public.center_info;
create policy center_info_public_read on public.center_info
  for select to anon, authenticated using (true);

drop policy if exists app_settings_public_read on public.app_settings;
create policy app_settings_public_read on public.app_settings
  for select to anon, authenticated using (true);

-- ---------------------------------------------------------------------------
-- Verificación: filas cuya región la app no conoce (typos de un INSERT manual).
-- Compara este resultado con `regions` en el preset del país.
--   select region, count(*) from public.locations group by 1 order by 2 desc;
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 002_staff
-- ###########################################################################

-- HelpMaps · roles y escritura (2 de 4) — corre esto DESPUÉS de 001_core.sql.
--
-- Modelo de confianza (heredado de la operación real en Venezuela):
--   • Los voluntarios son gente verificada y publican EN VIVO, sin cola de revisión.
--     Esperar una autorización cuesta horas que en una emergencia no existen.
--   • Lo que los frena no es una revisión previa sino que el acceso es REVOCABLE al
--     instante y todo queda en el audit log.
--   • BORRAR sigue siendo solo de admin: borrar un centro arrastra su información y un
--     pin equivocado manda gente al lugar equivocado.
--
-- Idempotente.

create table if not exists public.staff_users (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  role       text not null check (role in ('admin','volunteer')),
  email      text,
  created_at timestamptz not null default now()
);

alter table public.staff_users enable row level security;

-- Las funciones que deciden quién es quién viven en `private`, un esquema que la API NO
-- publica. En `public` serían, además de lo que usan las políticas, un endpoint
-- `/rest/v1/rpc/is_staff` que nadie pidió — el linter de Supabase lo marca, con razón.
-- `usage` y nada más: cada función se abre una a una (ver `015_endurecimiento`).
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

-- security definer: estas funciones se llaman DESDE las políticas RLS, así que no
-- pueden depender de que quien consulta pueda leer la tabla.
create or replace function private.is_staff()
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (select 1 from public.staff_users where user_id = auth.uid());
$$;

create or replace function private.is_admin()
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.staff_users where user_id = auth.uid() and role = 'admin'
  );
$$;

-- Cada quien ve su propia fila (la app la usa para saber si mostrar el panel).
-- Los admins ven todo el equipo.
drop policy if exists staff_users_self_read on public.staff_users;
create policy staff_users_self_read on public.staff_users
  for select to authenticated using (user_id = (select auth.uid()) or private.is_admin());

drop policy if exists staff_users_admin_write on public.staff_users;
create policy staff_users_admin_write on public.staff_users
  for all to authenticated using (private.is_admin()) with check (private.is_admin());

-- --------------------------------------------------------------------------
-- Escritura sobre el mapa: staff inserta y edita; solo admin borra.
-- --------------------------------------------------------------------------
drop policy if exists locations_staff_insert on public.locations;
create policy locations_staff_insert on public.locations
  for insert to authenticated with check (private.is_staff());

drop policy if exists locations_staff_update on public.locations;
create policy locations_staff_update on public.locations
  for update to authenticated using (private.is_staff()) with check (private.is_staff());

drop policy if exists locations_admin_delete on public.locations;
create policy locations_admin_delete on public.locations
  for delete to authenticated using (private.is_admin());

drop policy if exists center_info_staff_insert on public.center_info;
create policy center_info_staff_insert on public.center_info
  for insert to authenticated with check (private.is_staff());

drop policy if exists center_info_staff_update on public.center_info;
create policy center_info_staff_update on public.center_info
  for update to authenticated using (private.is_staff()) with check (private.is_staff());

drop policy if exists center_info_admin_delete on public.center_info;
create policy center_info_admin_delete on public.center_info
  for delete to authenticated using (private.is_admin());

-- El aviso de mantenimiento lo cambia solo un admin: apagar el mapa para todo el país
-- no es una acción de voluntario.
drop policy if exists app_settings_admin_update on public.app_settings;
create policy app_settings_admin_update on public.app_settings
  for update to authenticated using (private.is_admin()) with check (private.is_admin());

-- --------------------------------------------------------------------------
-- Primer admin: no hay forma de crearlo desde la app (haría falta ser admin para eso).
-- Crea el usuario en Authentication → Users y luego corre, con su UUID:
--
--   insert into public.staff_users (user_id, role, email)
--   values ('00000000-0000-0000-0000-000000000000', 'admin', 'tu@correo.net')
--   on conflict (user_id) do update set role = 'admin';
-- --------------------------------------------------------------------------


-- ###########################################################################
-- ### 003_submissions
-- ###########################################################################

-- HelpMaps · aportes del público (3 de 4) — corre esto DESPUÉS de 002_staff.sql.
--
-- Dos colas, el mismo principio: cualquiera puede INSERTAR una fila 'pending' y NADIE
-- del público puede leerlas de vuelta. Quien sugiere un punto o pide sumarse deja su
-- contacto ahí; que otro visitante pudiera listarlo convertiría el formulario en un
-- directorio de teléfonos de gente que está ayudando.
--
-- Idempotente.

-- --------------------------------------------------------------------------
-- submissions — "registra tu iniciativa" / "falta este punto en el mapa".
-- No escribe el mapa: es una sugerencia que un humano revisa y publica a mano.
-- --------------------------------------------------------------------------
create table if not exists public.submissions (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null default 'center'
                check (kind in ('center','initiative','need','other')),
  message     text not null,
  name        text,
  contact     text,
  payload     jsonb,
  status      text not null default 'pending'
                check (status in ('pending','approved','rejected')),
  created_at  timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null
);

create index if not exists submissions_pending_idx
  on public.submissions (created_at desc) where status = 'pending';

alter table public.submissions enable row level security;

-- El público solo puede CREAR, y solo en estado 'pending'.
-- `to anon, authenticated` a propósito: un voluntario con sesión abierta que usa el
-- formulario público es `authenticated`, no `anon`, y sin esto le fallaría el envío.
drop policy if exists submissions_public_insert on public.submissions;
create policy submissions_public_insert on public.submissions
  for insert to anon, authenticated with check (status = 'pending');

drop policy if exists submissions_staff_read on public.submissions;
create policy submissions_staff_read on public.submissions
  for select to authenticated using (private.is_staff());

drop policy if exists submissions_staff_update on public.submissions;
create policy submissions_staff_update on public.submissions
  for update to authenticated using (private.is_staff()) with check (private.is_staff());

drop policy if exists submissions_admin_delete on public.submissions;
create policy submissions_admin_delete on public.submissions
  for delete to authenticated using (private.is_admin());

-- Blindaje: ni un INSERT público con `status` manipulado ni un UPDATE que resucite
-- una fila ya revisada. La política de arriba cubre el INSERT; esto cubre el resto.
create or replace function public.guard_submission_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.status is distinct from 'pending' then
    new.status := 'pending';
  end if;
  if tg_op = 'UPDATE' then
    if not private.is_staff() then
      raise exception 'only staff may review submissions';
    end if;
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_submissions_guard on public.submissions;
create trigger trg_submissions_guard before insert or update on public.submissions
  for each row execute function public.guard_submission_status();

-- --------------------------------------------------------------------------
-- volunteer_requests — "quiero sumarme al equipo".
--
-- Da acceso a publicar en vivo sobre el mapa, así que lo aprueba un admin a mano.
-- Igual que arriba: insertar sí, leer no.
-- --------------------------------------------------------------------------
create table if not exists public.volunteer_requests (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  email       text not null,
  phone       text,
  profile     text,
  motivation  text,
  region      text,
  status      text not null default 'pending'
                check (status in ('pending','approved','rejected')),
  created_at  timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null
);

create index if not exists volunteer_requests_pending_idx
  on public.volunteer_requests (created_at desc) where status = 'pending';

alter table public.volunteer_requests enable row level security;

drop policy if exists volunteer_requests_public_insert on public.volunteer_requests;
create policy volunteer_requests_public_insert on public.volunteer_requests
  for insert to anon, authenticated with check (status = 'pending');

drop policy if exists volunteer_requests_admin_read on public.volunteer_requests;
create policy volunteer_requests_admin_read on public.volunteer_requests
  for select to authenticated using (private.is_admin());

drop policy if exists volunteer_requests_admin_update on public.volunteer_requests;
create policy volunteer_requests_admin_update on public.volunteer_requests
  for update to authenticated using (private.is_admin()) with check (private.is_admin());

drop policy if exists volunteer_requests_admin_delete on public.volunteer_requests;
create policy volunteer_requests_admin_delete on public.volunteer_requests
  for delete to authenticated using (private.is_admin());

create or replace function public.guard_volunteer_request_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.status is distinct from 'pending' then
    new.status := 'pending';
  end if;
  if tg_op = 'UPDATE' then
    if not private.is_admin() then
      raise exception 'only admins may review volunteer requests';
    end if;
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_volunteer_requests_guard on public.volunteer_requests;
create trigger trg_volunteer_requests_guard before insert or update on public.volunteer_requests
  for each row execute function public.guard_volunteer_request_status();


-- ###########################################################################
-- ### 004_audit_log
-- ###########################################################################

-- HelpMaps · bitácora (4 de 4) — corre esto DESPUÉS de 003_submissions.sql.
--
-- El audit log vive en la BASE, no en la app, y por una razón concreta: los voluntarios
-- publican en vivo con la anon key desde el navegador. Si el registro dependiera del
-- código cliente, cualquier ruta que olvide llamarlo (o cualquiera que hable con
-- PostgREST directamente) quedaría sin rastro. Un trigger no se puede saltar.
--
-- Append-only: NO hay política de insert/update/delete para nadie. La única forma de
-- escribir aquí es el trigger `security definer`.
--
-- Idempotente.

create table if not exists public.audit_log (
  id          bigserial primary key,
  action      text not null,
  entity      text not null,
  entity_id   text,
  summary     text,
  actor_id    uuid,
  actor_email text,
  actor_role  text,
  created_at  timestamptz not null default now()
);

create index if not exists audit_log_created_idx on public.audit_log (created_at desc);

alter table public.audit_log enable row level security;

drop policy if exists audit_log_staff_read on public.audit_log;
create policy audit_log_staff_read on public.audit_log
  for select to authenticated using (private.is_staff());

create or replace function public.audit_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action  text;
  v_entity  text := tg_table_name;
  v_id      text;
  v_summary text;
  v_email   text;
  v_role    text;
begin
  -- Un pipeline que reescribe todo cada pocos minutos genera un UPDATE por fila aunque
  -- nada haya cambiado. Sin esta guarda la bitácora crece decenas de miles de filas al
  -- día y entierra la actividad real (pasó en producción, junio 2026).
  if tg_op = 'UPDATE'
     and to_jsonb(new) - 'updated_at' - 'created_at'
         is not distinct from to_jsonb(old) - 'updated_at' - 'created_at' then
    return null;
  end if;

  v_action := lower(tg_table_name) || '_' || lower(tg_op);

  select su.role, su.email into v_role, v_email
  from public.staff_users su where su.user_id = auth.uid();

  if tg_op = 'DELETE' then
    v_id := coalesce(old.id::text, null);
  else
    v_id := coalesce(new.id::text, null);
  end if;

  -- Resumen legible por tabla. `to_jsonb` evita depender de columnas que no existen.
  if tg_table_name = 'locations' then
    v_summary := coalesce((to_jsonb(coalesce(new, old)) ->> 'name'), '');
  elsif tg_table_name = 'center_info' then
    v_id := coalesce(to_jsonb(coalesce(new, old)) ->> 'location_id', v_id);
    v_summary := left(coalesce(to_jsonb(coalesce(new, old)) ->> 'needs', ''), 120);
  elsif tg_table_name = 'submissions' then
    v_summary := left(coalesce(to_jsonb(coalesce(new, old)) ->> 'message', ''), 120);
  elsif tg_table_name = 'volunteer_requests' then
    v_summary := coalesce(to_jsonb(coalesce(new, old)) ->> 'name', '');
  elsif tg_table_name = 'donations' then
    v_summary := coalesce(to_jsonb(coalesce(new, old)) ->> 'name', '');
  end if;

  insert into public.audit_log (action, entity, entity_id, summary, actor_id, actor_email, actor_role)
  values (v_action, v_entity, v_id, v_summary, auth.uid(), v_email, v_role);

  return null;
exception when others then
  -- SEGURIDAD: registrar nunca puede tumbar la escritura real. Que se pierda una línea
  -- de bitácora es aceptable; que falle el alta de un refugio, no.
  return null;
end;
$$;

drop trigger if exists trg_audit_locations on public.locations;
create trigger trg_audit_locations after insert or update or delete on public.locations
  for each row execute function public.audit_row();

drop trigger if exists trg_audit_center_info on public.center_info;
create trigger trg_audit_center_info after insert or update or delete on public.center_info
  for each row execute function public.audit_row();

drop trigger if exists trg_audit_submissions on public.submissions;
create trigger trg_audit_submissions after insert or update on public.submissions
  for each row execute function public.audit_row();

drop trigger if exists trg_audit_volunteer_requests on public.volunteer_requests;
create trigger trg_audit_volunteer_requests after insert or update on public.volunteer_requests
  for each row execute function public.audit_row();


-- ###########################################################################
-- ### 005_donations
-- ###########################################################################

-- HelpMaps · directorio de donaciones (5 de 5) — corre esto DESPUÉS de 004_audit_log.sql.
--
-- La vía económica, que el mapa por sí solo no cubre: organizaciones e iniciativas a las
-- que alguien puede aportar dinero o especie, con los datos para hacerlo (transferencia,
-- pago móvil, enlace de donación) y su red social para verificarlas.
--
-- Va en su propia tabla y NO en `locations` a propósito: una organización que recibe
-- aportes no es un lugar al que se va, y ponerla en el mapa mandaría gente a la puerta de
-- una oficina en vez de a un punto de ayuda.
--
-- Mismo modelo de acceso que los puntos: lee cualquiera, escribe el equipo, borra solo un
-- admin. Sin semillas: qué organizaciones aparecen es una decisión de cada país y
-- publicar una lista de otro país sería peor que no publicar ninguna.
--
-- Idempotente.

create table if not exists public.donations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  -- Una línea. Qué hace, no su historia.
  description text,
  -- Red social o web: es lo que permite a quien va a donar comprobar que existe.
  social_url  text,
  -- Enlace de donación → el botón "Donar".
  donate_url  text,
  -- Datos para recibir aportes en texto libre (cuenta, pago móvil, Zelle…). Texto y no
  -- columnas porque cambia por país y por organización, y se muestra con un botón de
  -- copiar: quien dona lo pega tal cual en su banco.
  donate_info text,
  sort        int not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists donations_active_idx on public.donations (sort, name) where active;

alter table public.donations enable row level security;

-- Lectura pública: solo las activas. Desactivar es la forma de retirar una organización
-- sin perder su historia.
drop policy if exists donations_public_read on public.donations;
create policy donations_public_read on public.donations
  for select to anon, authenticated using (active);

-- El equipo ve todas, incluidas las desactivadas, para poder reactivarlas.
drop policy if exists donations_staff_read on public.donations;
create policy donations_staff_read on public.donations
  for select to authenticated using (private.is_staff());

drop policy if exists donations_staff_insert on public.donations;
create policy donations_staff_insert on public.donations
  for insert to authenticated with check (private.is_staff());

drop policy if exists donations_staff_update on public.donations;
create policy donations_staff_update on public.donations
  for update to authenticated using (private.is_staff()) with check (private.is_staff());

-- Borrar sigue siendo de admin, como en el mapa.
drop policy if exists donations_admin_delete on public.donations;
create policy donations_admin_delete on public.donations
  for delete to authenticated using (private.is_admin());

-- Bitácora: publicar a nombre de quién se reciben donaciones es exactamente el tipo de
-- cambio que hay que poder auditar después. `audit_row()` viene de 004.
-- ⚠️ Si ya corriste 004 antes de que existiera este archivo, vuelve a correrlo: allí se
-- añadió el nombre de la organización al resumen que se ve en «Novedades». Es idempotente.
drop trigger if exists trg_audit_donations on public.donations;
create trigger trg_audit_donations after insert or update or delete on public.donations
  for each row execute function public.audit_row();


-- ###########################################################################
-- ### 006_audit_scope
-- ###########################################################################

-- HelpMaps · alcance de la bitácora por rol — corre esto DESPUÉS de 005_donations.sql.
--
-- PROBLEMA QUE ARREGLA
--
-- `audit_log_staff_read` (004) decía `using (private.is_staff())`: cualquiera con acceso
-- al panel leía TODA la bitácora. Un voluntario veía las filas de `volunteer_requests`
-- —quién más pidió entrar al equipo, cuándo, y qué admin lo revisó— que son datos de
-- OTRAS personas y de la operación interna, no del mapa.
--
-- No era solo cosmético: la bitácora se lee con la sesión del propio usuario contra
-- PostgREST, así que esconder la pestaña en la interfaz no habría cerrado nada. Quien
-- supiera pedirlo lo pedía igual. La regla tiene que estar aquí.
--
-- REGLA
--
--   admin      → todo. Es su trabajo: revisar accesos, sugerencias y errores.
--   voluntario → solo lo que cambió EN EL MAPA (`locations`, `center_info`), que es lo
--                que necesita para no pisar el trabajo de otro ni repetirlo.
--
-- `donations` queda fuera del alcance del voluntario a propósito: es el directorio de
-- organizaciones aliadas, no un punto de ayuda al que se manda gente. Si un despliegue
-- decide que sus voluntarios también lo mantienen, añádelo a la lista de abajo.
--
-- Idempotente.

-- Las entidades que un voluntario puede ver en la bitácora. Función, no literal repetido
-- en la política, para que cambiar el alcance sea una línea y no una reescritura.
create or replace function public.audit_entity_visible_to_staff(p_entity text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_entity in ('locations', 'center_info');
$$;

drop policy if exists audit_log_staff_read on public.audit_log;
create policy audit_log_staff_read on public.audit_log
  for select to authenticated
  using (
    private.is_admin()
    or (private.is_staff() and public.audit_entity_visible_to_staff(entity))
  );

-- La bitácora sigue siendo append-only: no hay política de insert/update/delete para
-- nadie, y la única escritura posible es el trigger `security definer` de 004.


-- ###########################################################################
-- ### 007_emergencies
-- ###########################################################################

-- HelpMaps · emergencias (7 de 8) — corre esto DESPUÉS de 006_audit_scope.sql.
--
-- Idempotente: se puede volver a correr sin romper nada.
--
-- ---------------------------------------------------------------------------
-- Por qué existe esta tabla
--
-- Hoy el país se resuelve en tiempo de build: `NEXT_PUBLIC_COUNTRY` elige un preset de
-- `config/presets/`, el kit se ensambla y `SITE` queda congelado dentro del bundle. Es
-- correcto para lo que resuelve, pero deja tres cosas fuera de alcance:
--
--   • levantar un país nuevo exige crear proyecto, base, variables y subdominio a mano;
--   • no hay ningún lugar desde donde ver más de una emergencia a la vez;
--   • un mismo país no puede tener dos emergencias distintas (un terremoto este año y
--     una inundación el próximo) sin sobrescribir el preset y perder la anterior.
--
-- Esta tabla es EL MISMO objeto `CountryConfig` que ya define `src/config/types.ts`,
-- guardado como fila y resuelto por host en cada request. No hay traducción de por
-- medio: un preset existente se convierte en una fila campo por campo.
--
-- ---------------------------------------------------------------------------
-- Compatibilidad hacia atrás — esto es lo que hace que la migración sea segura
--
-- Con la tabla VACÍA, la aplicación cae al preset compilado exactamente como hoy. Un
-- despliegue con `NEXT_PUBLIC_COUNTRY=co` y cero filas aquí se comporta igual que antes
-- de esta migración, línea por línea. La tabla solo empieza a mandar cuando alguien
-- inserta la primera fila.
-- ---------------------------------------------------------------------------

create table if not exists public.emergencies (
  id            uuid primary key default gen_random_uuid(),

  -- Identidad. `slug` es el id corto (namespace de caché, nombre de preset equivalente);
  -- `host` es cómo se resuelve esta fila en cada request. Sin host, la fila existe pero
  -- no la sirve ningún dominio: así se prepara una emergencia antes de anunciarla.
  slug          text not null unique,
  host          text unique,

  country_code  text not null,                       -- ISO 3166-1 alpha-2, mayúsculas
  -- Dos nombres distintos y los dos hacen falta: `country_name` es el país que rellena
  -- `CountryConfig.name` ("Venezuela", el que aparece en la marca y los metadatos), y
  -- `name` es el evento ("Terremoto de Venezuela 2026"), que es lo que administra el
  -- panel y lo que distingue dos emergencias del mismo país.
  country_name  text not null,
  name          text not null,

  -- Qué clase de evento es. No es decorativo: decide qué capas de amenaza tienen
  -- sentido ofrecer y qué vocabulario usa la interfaz.
  hazard_type   text not null default 'earthquake'
                  check (hazard_type in
                    ('earthquake','flood','storm','fire','landslide','conflict','other')),

  -- draft    — existe, se puede preparar, no la sirve ningún host todavía.
  -- active   — en vivo.
  -- archived — pasó. Se sigue pudiendo consultar, no se sigue editando.
  status        text not null default 'draft'
                  check (status in ('draft','active','archived')),

  -- ── El kit de configuración, con la forma que ya definen los tipos ──────────
  -- Cada uno de estos jsonb corresponde a un campo de `CountryConfig`. La validación
  -- de forma sigue viviendo en `src/config/validate.ts`, que ahora corre también sobre
  -- lo que sale de aquí: una fila mal armada falla igual que un preset mal armado.
  region_noun   jsonb not null default '{"one":"región","many":"regiones"}'::jsonb,
  geo           jsonb not null,                      -- center, zoom, regionZoom, bounds, geocodeCountry
  regions       jsonb not null default '[]'::jsonb,  -- [{ code, name, lat, lng, zoom }]
  legal         jsonb not null,                      -- controller, privacyEmail, dataLaw, jurisdiction
  brand         jsonb not null default '{}'::jsonb,  -- BrandOverrides
  features      jsonb not null default '{}'::jsonb,  -- Partial<FeatureConfig>
  language      jsonb not null default '{}'::jsonb,  -- LanguageOverrides
  hazard        jsonb not null default '{}'::jsonb,  -- HazardConfig (sísmica USGS)

  -- Capas extra de ESTA emergencia: [{ id, label, kind, url, attribution, defaultOn }].
  -- Las capas que aporta AcopioVE (daño satelital SAR, edificios dañados en 3D, lluvia,
  -- clima, alertas) son específicas de un evento concreto, no de un país: el snapshot de
  -- edificios de Catia La Mar no significa nada en una inundación en otro sitio. Por eso
  -- se declaran por emergencia en vez de compilarse como componentes fijos.
  layers        jsonb not null default '[]'::jsonb,

  -- ── Estado operativo de la emergencia ──────────────────────────────────────
  -- `app_settings` sigue siendo el interruptor de TODA la instalación y no se toca.
  -- Esto es lo mismo pero de UNA emergencia: cuando el equipo de un país baja sus datos
  -- para reverificarlos, su mapa queda vacío a propósito y necesita decirlo, sin apagar
  -- los mapas de los demás países.
  maintenance   boolean not null default false,
  notice        text,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Para una tabla creada antes de que existiera `country_name`: la añade sin tocar el
-- resto. `create table if not exists` no altera una tabla que ya está.
alter table public.emergencies add column if not exists country_name text;
update public.emergencies set country_name = name where country_name is null;
alter table public.emergencies alter column country_name set not null;

-- El host es la consulta caliente: se resuelve en cada request antes de servir nada.
-- La unicidad ya crea el índice; este parcial cubre el listado del hub.
create index if not exists emergencies_status_idx on public.emergencies (status)
  where status <> 'draft';

drop trigger if exists trg_emergencies_touch on public.emergencies;
create trigger trg_emergencies_touch before update on public.emergencies
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- RLS
--
-- Lectura pública de lo que no es borrador: es la configuración del sitio (nombre,
-- colores, regiones, encuadre) más el aviso legal, todo lo cual ya viaja hoy dentro del
-- bundle que descarga cualquiera. Los borradores no se publican: preparar una emergencia
-- no debería anunciarla.
--
-- Las políticas de ESCRITURA se definen en 008_tenancy.sql, porque dependen de
-- `is_superadmin()`, que se crea allí. Entre una migración y la otra la tabla queda con
-- RLS activo y sin política de escritura, es decir: nadie escribe. Ese es el lado
-- correcto en el que quedarse a medio camino.
-- ---------------------------------------------------------------------------
alter table public.emergencies enable row level security;

drop policy if exists emergencies_public_read on public.emergencies;
create policy emergencies_public_read on public.emergencies
  for select to anon, authenticated using (status <> 'draft');

drop policy if exists emergencies_staff_read on public.emergencies;
create policy emergencies_staff_read on public.emergencies
  for select to authenticated using (private.is_staff());

-- ---------------------------------------------------------------------------
-- Verificación: emergencias activas sin host asignado (no las sirve nadie).
--   select slug, name, status, host from public.emergencies order by status, slug;
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 008_tenancy
-- ###########################################################################

-- HelpMaps · alcance por emergencia (8 de 8) — corre esto DESPUÉS de 007_emergencies.sql.
--
-- Idempotente.
--
-- ---------------------------------------------------------------------------
-- Qué hace este archivo
--
-- Cuelga las tablas existentes de una emergencia y define quién puede escribir en cuál.
-- Es aditivo: no renombra ni borra ninguna columna, y todas las columnas nuevas admiten
-- NULL con un significado explícito (ver más abajo).
--
-- ---------------------------------------------------------------------------
-- La regla que sostiene todo: NULL significa "el despliegue de un solo país"
--
-- Una fila con `emergency_id` nulo pertenece a la emergencia implícita del despliegue,
-- que es la única situación posible hoy en cualquier instalación existente. Las
-- políticas tratan ese caso como el de siempre, así que una base ya en producción sigue
-- funcionando igual sin backfill y sin ventana de mantenimiento.
--
-- Cuando se adopta el modelo multi-emergencia se crea la fila en `emergencies` y se
-- rellenan las existentes de una vez (hay un ejemplo comentado al final del archivo).
--
-- ---------------------------------------------------------------------------
-- Por qué el alcance vive en RLS y no en la aplicación
--
-- La alternativa era llevar el identificador de la emergencia en cada consulta de la
-- app. Con el modelo de confianza de este proyecto —voluntarios verificados que
-- publican EN VIVO, sin cola de revisión delante— un filtro que alguien olvida no es una
-- fila mal contada: es un voluntario de un país editando los puntos de otro. En la base
-- no se puede olvidar.
-- ---------------------------------------------------------------------------


-- ===========================================================================
-- 1) Roles
-- ===========================================================================

-- `superadmin` se suma a los dos roles existentes. Administra la RED: da de alta
-- emergencias y nombra a quienes las administran. No reemplaza a `admin`, que sigue
-- siendo quien manda dentro de una emergencia concreta.
alter table public.staff_users drop constraint if exists staff_users_role_check;
alter table public.staff_users add constraint staff_users_role_check
  check (role in ('superadmin','admin','volunteer'));

-- Membresía: en qué emergencias trabaja cada persona.
--
-- Deliberadamente SIN columna de rol. El rol dice qué puede hacer alguien y vive en
-- `staff_users`; la membresía dice dónde puede hacerlo y vive aquí. Guardar el rol dos
-- veces es garantizar que algún día digan cosas distintas.
create table if not exists public.staff_emergencies (
  user_id      uuid not null references auth.users(id) on delete cascade,
  emergency_id uuid not null references public.emergencies(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, emergency_id)
);

create index if not exists staff_emergencies_emergency_idx
  on public.staff_emergencies (emergency_id);

alter table public.staff_emergencies enable row level security;


-- ===========================================================================
-- 2) Funciones de alcance
--
-- `security definer` por la misma razón que `is_staff()`: se llaman DESDE las políticas,
-- así que no pueden depender de que quien consulta pueda leer estas tablas.
-- ===========================================================================

create or replace function private.is_superadmin()
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.staff_users
    where user_id = auth.uid() and role = 'superadmin'
  );
$$;

-- `is_admin()` se redefine para que un superadmin también cuente como admin. Todas las
-- políticas que ya existen y dicen `is_admin()` siguen escritas igual y ahora incluyen
-- al rol de arriba, que es lo que se espera de un rol de arriba. Para una instalación
-- sin superadmins el comportamiento es idéntico al anterior.
create or replace function private.is_admin()
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.staff_users
    where user_id = auth.uid() and role in ('admin','superadmin')
  );
$$;

-- ¿Esta persona alcanza esta emergencia?
--
-- El `eid is null` de la primera línea es la compatibilidad hacia atrás en una
-- expresión: en una base que todavía no adoptó el modelo, todas las filas tienen null y
-- esta función devuelve lo mismo que antes de existir.
create or replace function private.belongs_to(eid uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  select eid is null
      or private.is_superadmin()
      or exists (
        select 1 from public.staff_emergencies
        where user_id = auth.uid() and emergency_id = eid
      );
$$;

-- Escribir: ser staff Y alcanzar esa emergencia.
create or replace function private.can_edit(eid uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  select private.is_staff() and private.belongs_to(eid);
$$;

-- Borrar: sigue siendo solo de admin, ahora además acotado. Borrar un centro arrastra su
-- información y un pin equivocado manda gente al lugar equivocado.
create or replace function private.can_delete(eid uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  select private.is_admin() and private.belongs_to(eid);
$$;


-- ===========================================================================
-- 3) Columnas de alcance
-- ===========================================================================

alter table public.locations
  add column if not exists emergency_id uuid references public.emergencies(id) on delete restrict;

alter table public.submissions
  add column if not exists emergency_id uuid references public.emergencies(id) on delete cascade;

alter table public.volunteer_requests
  add column if not exists emergency_id uuid references public.emergencies(id) on delete cascade;

alter table public.donations
  add column if not exists emergency_id uuid references public.emergencies(id) on delete cascade;

alter table public.audit_log
  add column if not exists emergency_id uuid;

create index if not exists locations_emergency_idx on public.locations (emergency_id);
create index if not exists submissions_emergency_idx on public.submissions (emergency_id);
create index if not exists donations_emergency_idx on public.donations (emergency_id);
create index if not exists audit_log_emergency_idx on public.audit_log (emergency_id);

-- `on delete restrict` en locations es a propósito: borrar una emergencia no puede
-- llevarse por delante los puntos publicados. Se archiva, no se borra.


-- ===========================================================================
-- 4) La diáspora
--
-- AcopioVE opera 712 puntos en 24 países: la red que recoge ayuda en Bilbao, Lisboa,
-- Tulsa o Guadalajara lo hace PARA la emergencia venezolana. En un modelo donde la
-- emergencia tiene límites geográficos, esos puntos caen fuera del encuadre y no tienen
-- código de región válido — y desaparecerían en la importación.
--
-- NULL significa "en el país de la emergencia", que es el caso normal. Un valor
-- distinto al del evento marca un punto de la diáspora: se muestra como capa aparte y se
-- cuenta aparte, porque no es un lugar al que mandar a alguien que está en la zona.
-- ===========================================================================

alter table public.locations
  add column if not exists country_code text;

create index if not exists locations_country_idx on public.locations (country_code)
  where country_code is not null;


-- ===========================================================================
-- 5) Teléfonos de emergencia
--
-- AcopioVE mantiene 78 y hoy no tienen dónde ir en este esquema.
--
-- Tabla aparte y NO un tipo de punto, por el mismo argumento con el que `donations`
-- quedó fuera de `locations`: no es un lugar al que nadie deba viajar, y ponerlo en el
-- mapa manda a alguien a una puerta cuando lo que necesitaba era marcar un número.
-- ===========================================================================

create table if not exists public.emergency_phones (
  id            uuid primary key default gen_random_uuid(),
  emergency_id  uuid references public.emergencies(id) on delete cascade,
  name          text not null,
  number        text not null,
  description   text,
  -- Ámbito geográfico del número: nacional si ambos son nulos.
  region        text,
  municipality  text,
  sort          integer not null default 0,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists emergency_phones_emergency_idx
  on public.emergency_phones (emergency_id) where active;

drop trigger if exists trg_emergency_phones_touch on public.emergency_phones;
create trigger trg_emergency_phones_touch before update on public.emergency_phones
  for each row execute function public.touch_updated_at();

alter table public.emergency_phones enable row level security;

drop policy if exists emergency_phones_public_read on public.emergency_phones;
create policy emergency_phones_public_read on public.emergency_phones
  for select to anon, authenticated using (active);

drop policy if exists emergency_phones_staff_write on public.emergency_phones;
create policy emergency_phones_staff_write on public.emergency_phones
  for all to authenticated
  using (private.can_edit(emergency_id))
  with check (private.can_edit(emergency_id));


-- ===========================================================================
-- 6) Políticas acotadas
--
-- Se reescriben las de escritura para que además comprueben el alcance. Las de lectura
-- pública NO se tocan: el mapa existe para que cualquiera lea los puntos, y eso no
-- cambia porque ahora haya más de una emergencia en la misma base.
-- ===========================================================================

-- locations
drop policy if exists locations_staff_insert on public.locations;
create policy locations_staff_insert on public.locations
  for insert to authenticated with check (private.can_edit(emergency_id));

drop policy if exists locations_staff_update on public.locations;
create policy locations_staff_update on public.locations
  for update to authenticated
  using (private.can_edit(emergency_id))
  with check (private.can_edit(emergency_id));

drop policy if exists locations_admin_delete on public.locations;
create policy locations_admin_delete on public.locations
  for delete to authenticated using (private.can_delete(emergency_id));

-- center_info — cuelga de locations, así que su alcance es el de su punto.
drop policy if exists center_info_staff_insert on public.center_info;
create policy center_info_staff_insert on public.center_info
  for insert to authenticated with check (
    private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
  );

drop policy if exists center_info_staff_update on public.center_info;
create policy center_info_staff_update on public.center_info
  for update to authenticated using (
    private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
  ) with check (
    private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
  );

drop policy if exists center_info_admin_delete on public.center_info;
create policy center_info_admin_delete on public.center_info
  for delete to authenticated using (
    private.can_delete((select l.emergency_id from public.locations l where l.id = location_id))
  );

-- submissions — el insert público sigue abierto y sin leer nunca de vuelta.
drop policy if exists submissions_staff_read on public.submissions;
create policy submissions_staff_read on public.submissions
  for select to authenticated using (private.can_edit(emergency_id));

drop policy if exists submissions_staff_update on public.submissions;
create policy submissions_staff_update on public.submissions
  for update to authenticated
  using (private.can_edit(emergency_id))
  with check (private.can_edit(emergency_id));

drop policy if exists submissions_admin_delete on public.submissions;
create policy submissions_admin_delete on public.submissions
  for delete to authenticated using (private.can_delete(emergency_id));

-- volunteer_requests — solo admin, ahora además acotado.
drop policy if exists volunteer_requests_admin_read on public.volunteer_requests;
create policy volunteer_requests_admin_read on public.volunteer_requests
  for select to authenticated using (private.can_delete(emergency_id));

drop policy if exists volunteer_requests_admin_update on public.volunteer_requests;
create policy volunteer_requests_admin_update on public.volunteer_requests
  for update to authenticated
  using (private.can_delete(emergency_id))
  with check (private.can_delete(emergency_id));

drop policy if exists volunteer_requests_admin_delete on public.volunteer_requests;
create policy volunteer_requests_admin_delete on public.volunteer_requests
  for delete to authenticated using (private.can_delete(emergency_id));

-- donations
drop policy if exists donations_staff_insert on public.donations;
create policy donations_staff_insert on public.donations
  for insert to authenticated with check (private.can_edit(emergency_id));

drop policy if exists donations_staff_update on public.donations;
create policy donations_staff_update on public.donations
  for update to authenticated
  using (private.can_edit(emergency_id))
  with check (private.can_edit(emergency_id));

drop policy if exists donations_admin_delete on public.donations;
create policy donations_admin_delete on public.donations
  for delete to authenticated using (private.can_delete(emergency_id));

-- audit_log — sigue siendo append-only y sin política de escritura para nadie.
--
-- Esta política CONSERVA la regla que introdujo 006_audit_scope.sql (un voluntario solo
-- ve lo que cambió en el mapa, nunca las solicitudes de voluntariado de otras personas)
-- y le suma el alcance por emergencia. Las dos condiciones se cruzan con AND: primero
-- hay que alcanzar la emergencia, y después seguir cumpliendo la regla por entidad.
--
-- Escribirla solo con el alcance habría devuelto a los voluntarios la lectura de
-- `volunteer_requests` dentro de su propia emergencia, que es exactamente lo que 006
-- vino a cerrar.
drop policy if exists audit_log_staff_read on public.audit_log;
create policy audit_log_staff_read on public.audit_log
  for select to authenticated
  using (
    private.belongs_to(emergency_id)
    and (
      private.is_admin()
      or (private.is_staff() and public.audit_entity_visible_to_staff(entity))
    )
  );

-- staff_emergencies — cada quien ve sus membresías; solo un superadmin las cambia.
drop policy if exists staff_emergencies_self_read on public.staff_emergencies;
create policy staff_emergencies_self_read on public.staff_emergencies
  for select to authenticated
  using (user_id = (select auth.uid()) or private.is_superadmin());

drop policy if exists staff_emergencies_super_write on public.staff_emergencies;
create policy staff_emergencies_super_write on public.staff_emergencies
  for all to authenticated
  using (private.is_superadmin()) with check (private.is_superadmin());

-- emergencies — la escritura que 007 dejó pendiente a propósito.
drop policy if exists emergencies_super_write on public.emergencies;
create policy emergencies_super_write on public.emergencies
  for all to authenticated
  using (private.is_superadmin()) with check (private.is_superadmin());

-- Un admin puede cambiar el aviso y el modo mantenimiento de SU emergencia, igual que
-- hoy lo hace sobre `app_settings`. No puede cambiar nada más de la fila: el encuadre,
-- las regiones y el marco legal son de la red.
drop policy if exists emergencies_admin_notice on public.emergencies;
create policy emergencies_admin_notice on public.emergencies
  for update to authenticated
  using (private.is_admin() and private.belongs_to(id))
  with check (private.is_admin() and private.belongs_to(id));


-- ===========================================================================
-- 7) La bitácora registra a qué emergencia pertenece cada cambio
--
-- Misma función de 004, con dos líneas más. Se mantiene `security definer`, el corte de
-- los UPDATE que no cambian nada, y el `exception when others` que garantiza que fallar
-- al registrar nunca tumbe la escritura real.
-- ===========================================================================

create or replace function public.audit_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action  text;
  v_entity  text := tg_table_name;
  v_id      text;
  v_summary text;
  v_email   text;
  v_role    text;
  v_emerg   uuid;
  v_row     jsonb;
begin
  if tg_op = 'UPDATE'
     and to_jsonb(new) - 'updated_at' - 'created_at'
         is not distinct from to_jsonb(old) - 'updated_at' - 'created_at' then
    return null;
  end if;

  v_row := to_jsonb(coalesce(new, old));
  v_action := lower(tg_table_name) || '_' || lower(tg_op);

  select su.role, su.email into v_role, v_email
  from public.staff_users su where su.user_id = auth.uid();

  if tg_op = 'DELETE' then
    v_id := coalesce(old.id::text, null);
  else
    v_id := coalesce(new.id::text, null);
  end if;

  if tg_table_name = 'locations' then
    v_summary := coalesce(v_row ->> 'name', '');
  elsif tg_table_name = 'center_info' then
    v_id := coalesce(v_row ->> 'location_id', v_id);
    v_summary := left(coalesce(v_row ->> 'needs', ''), 120);
  elsif tg_table_name = 'submissions' then
    v_summary := left(coalesce(v_row ->> 'message', ''), 120);
  elsif tg_table_name = 'volunteer_requests' then
    v_summary := coalesce(v_row ->> 'name', '');
  elsif tg_table_name = 'donations' then
    v_summary := coalesce(v_row ->> 'name', '');
  end if;

  -- La emergencia sale de la propia fila; `center_info` la hereda de su punto.
  if tg_table_name = 'center_info' then
    select l.emergency_id into v_emerg
    from public.locations l where l.id = (v_row ->> 'location_id');
  else
    v_emerg := nullif(v_row ->> 'emergency_id', '')::uuid;
  end if;

  insert into public.audit_log
    (action, entity, entity_id, summary, actor_id, actor_email, actor_role, emergency_id)
  values
    (v_action, v_entity, v_id, v_summary, auth.uid(), v_email, v_role, v_emerg);

  return null;
exception when others then
  return null;
end;
$$;

drop trigger if exists trg_audit_donations on public.donations;
create trigger trg_audit_donations after insert or update or delete on public.donations
  for each row execute function public.audit_row();


-- ===========================================================================
-- 8) Adoptar el modelo en una base que ya está en producción
--
-- No hace falta para que esta migración sea segura: sin hacer nada, todas las filas
-- quedan con `emergency_id` nulo y el despliegue sigue comportándose como antes.
--
-- Cuando se quiera adoptar, es esto (con el id real de la fila creada en `emergencies`):
--
--   update public.locations          set emergency_id = '<uuid>' where emergency_id is null;
--   update public.submissions        set emergency_id = '<uuid>' where emergency_id is null;
--   update public.volunteer_requests set emergency_id = '<uuid>' where emergency_id is null;
--   update public.donations          set emergency_id = '<uuid>' where emergency_id is null;
--
-- Y después, para que no vuelvan a entrar filas huérfanas:
--
--   alter table public.locations alter column emergency_id set not null;
--
-- Corré `db/03_verificacion.sql` al terminar.
-- ===========================================================================


-- ###########################################################################
-- ### 009_news
-- ###########################################################################

-- HelpMaps · boletín de prensa (9 de 9) — corre esto DESPUÉS de 008_tenancy.sql.
--
-- Idempotente.
--
-- ---------------------------------------------------------------------------
-- Qué resuelve
--
-- AcopioVE publica un boletín: agrega titulares de una docena de medios, descarta lo que
-- no habla de la emergencia y sintetiza el resto. Es lo primero que abre mucha gente que
-- no está buscando un refugio sino entendiendo qué está pasando.
--
-- Al traerlo hay que cambiarle dos cosas, y las dos por el mismo motivo — que ahí estaba
-- escrito para un país concreto:
--
--   • Los MEDIOS eran una lista fija en el código. Ahora los declara cada emergencia:
--     los diarios que cubren una inundación en otro país no son los mismos.
--   • El FILTRO DE RELEVANCIA cruzaba dos listas de palabras, una de emergencia
--     ("sismo", "réplica", "epicentro") y otra de lugares venezolanos. También se declaran
--     por emergencia: sin eso, un despliegue nuevo filtra por los estados de Venezuela.
--
-- Y una tercera, que es de infraestructura: la caché vivía en DISCO. Eso funciona en un
-- servidor de larga vida y no funciona en el despliegue de HelpMaps, donde el disco es
-- efímero y cada instancia tendría su propio boletín. Va a la base.
-- ---------------------------------------------------------------------------

-- Configuración del boletín, por emergencia.
--
--   {
--     "feeds":    [{ "id": "efectococuyo", "name": "Efecto Cocuyo", "url": "https://..." }],
--     "keywords": { "emergency": ["sismo", "réplica"], "place": ["caracas", "la guaira"] },
--     "refreshHours": 4
--   }
--
-- Vacío significa apagado: sin medios declarados no hay boletín, y la portada no muestra
-- una sección vacía donde debería haber noticias.
alter table public.emergencies add column if not exists news jsonb not null default '{}'::jsonb;


-- ---------------------------------------------------------------------------
-- Zonas afectadas, por emergencia.
--
--   [{ "id": "zulia-norte", "label": "Norte de Zulia", "severity": 2,
--      "ring": [[10.1,-71.9], …], "note": "Sin agua desde el martes" }]
--
-- Dónde pegó esto, dibujado por el equipo desde el mapa. Para un terremoto suele sobrar
-- —los contornos de intensidad de USGS son una medición y ganan siempre—; para una
-- inundación o un incendio es lo único que contesta hasta dónde llegó.
--
-- El anillo va en [lat, lng] (el orden de Leaflet, no el de GeoJSON) y ABIERTO: el último
-- vértice no repite el primero. `[]` es el caso normal y se comporta como antes de existir
-- la columna.
--
-- Va acá además de en `db/14_area.sql` por la misma razón que `news`: este archivo es
-- idempotente y es lo que corre una base nueva. El 14 existe para la que ya está viva.
alter table public.emergencies add column if not exists area jsonb not null default '[]'::jsonb;

-- Las emergencias en curso, varias a la vez. Ver `db/25_emergencias_simultaneas.sql`.
alter table public.emergencies add column if not exists events jsonb not null default '[]'::jsonb;


-- ---------------------------------------------------------------------------
-- Boletines generados.
--
-- Histórico, no una sola fila que se pisa. Dos razones: la portada ofrece navegar los
-- anteriores —lo que pasó ayer sigue importando cuando llevás tres días sin señal— y
-- porque un boletín es lo que una IA dijo en un momento dado sobre una emergencia real:
-- si alguna vez hay que revisar qué se publicó y cuándo, tiene que estar.
-- ---------------------------------------------------------------------------
create table if not exists public.news_bulletins (
  id            uuid primary key default gen_random_uuid(),
  emergency_id  uuid not null references public.emergencies(id) on delete cascade,
  generated_at  timestamptz not null default now(),
  summary       text not null,
  -- Qué medios entraron en ESTA corrida: si uno se cayó, el boletín no lo dice solo.
  sources       jsonb not null default '[]'::jsonb,
  -- El modelo que lo escribió. Un cambio de modelo cambia el tono y conviene poder verlo.
  model         text,
  created_at    timestamptz not null default now()
);

create index if not exists news_bulletins_emergency_idx
  on public.news_bulletins (emergency_id, generated_at desc);

alter table public.news_bulletins enable row level security;

-- ---------------------------------------------------------------------------
-- RLS
--
-- Lectura pública: el boletín es contenido publicado, igual que el mapa.
--
-- Escritura: NINGUNA política, para nadie. Generar un boletín cuesta dinero —es una
-- llamada a un modelo de pago— y no puede dispararla un navegador. La única escritura
-- posible es la ruta de generación, con la clave de servicio y detrás de un secreto de
-- cron, igual que en AcopioVE. Sin política, la anon key no puede insertar ni aunque
-- alguien encuentre el endpoint.
-- ---------------------------------------------------------------------------
drop policy if exists news_bulletins_public_read on public.news_bulletins;
create policy news_bulletins_public_read on public.news_bulletins
  for select to anon, authenticated using (true);

-- ---------------------------------------------------------------------------
-- Verificación: último boletín de cada emergencia.
--   select e.slug, b.generated_at, left(b.summary, 80)
--   from public.emergencies e
--   left join lateral (
--     select * from public.news_bulletins n
--     where n.emergency_id = e.id order by n.generated_at desc limit 1
--   ) b on true;
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 010_accounts
-- ###########################################################################

-- HelpMaps · cuentas de persona (10 de 10) — corre esto DESPUÉS de 009_news.sql.
--
-- Idempotente.
--
-- ---------------------------------------------------------------------------
-- Qué cambia y por qué
--
-- Hasta acá una cuenta existía sólo si un admin la creaba: el equipo, y nadie más. Eso
-- mantenía la base sin un solo dato de alguien de fuera del equipo, que es la forma más
-- barata de proteger a la gente — lo que no se guarda no se filtra.
--
-- A partir de acá cualquiera puede tener cuenta. Es un aumento real de la superficie de
-- datos personales, en un mapa de emergencia venezolano cuyo aviso legal cita la LOPNNA,
-- así que el esquema tiene que ganarse cada columna que agrega. Las reglas que sigue:
--
--   • El CORREO no se copia acá. Vive donde ya vivía, en `auth.users`, al que sólo se
--     llega con el service role y detrás de `requireAdmin()`. Ninguna política de este
--     archivo lo expone, y por eso un voluntario mirando el panel ve "Ana M." y no la
--     dirección de Ana. Esa es la línea de privacidad real: no es admin contra público,
--     es admin contra TODO EL RESTO, voluntarios incluidos.
--
--   • Lo que sí se guarda acá es lo mínimo para distinguir a una persona de otra en una
--     cola de revisión: un nombre para mostrar.
--
--   • Lo que revela por dónde se mueve alguien —qué refugios guardó— no lo ve NADIE más
--     que su dueño. Ni los admins. Operar el mapa no necesita ese dato, y una lista de
--     refugios guardados es un mapa de los movimientos de una persona.
-- ---------------------------------------------------------------------------


-- ===========================================================================
-- 1) profiles — quién es cada cuenta, sin decir su correo
-- ===========================================================================

create table if not exists public.profiles (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  -- Lo ÚNICO que otra persona del equipo llega a ver. No se valida como nombre real a
  -- propósito: quien prefiera un apodo tiene que poder usarlo, y en este país esa
  -- preferencia puede no ser un capricho.
  display_name text not null check (length(trim(display_name)) between 2 and 40),
  -- Opcional, y sólo hasta el nivel de estado: sirve para que un admin sepa a qué zona
  -- corresponde una postulación sin pedirle a nadie una dirección.
  region       text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists profiles_self_read on public.profiles;
create policy profiles_self_read on public.profiles
  for select to authenticated using (user_id = (select auth.uid()));

drop policy if exists profiles_self_insert on public.profiles;
create policy profiles_self_insert on public.profiles
  for insert to authenticated with check (user_id = (select auth.uid()));

drop policy if exists profiles_self_update on public.profiles;
create policy profiles_self_update on public.profiles
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- El equipo ve el NOMBRE de quien postuló o reportó algo, para poder hablar de una
-- persona concreta en la cola. Nada más: el correo no está en esta tabla.
drop policy if exists profiles_staff_read on public.profiles;
create policy profiles_staff_read on public.profiles
  for select to authenticated using (private.is_staff());

-- Sin política de DELETE para nadie: una cuenta se borra en `auth.users` y el
-- `on delete cascade` se lleva esta fila. Borrar el perfil dejando la cuenta produce una
-- persona sin nombre en las colas, que es peor que no poder borrarlo.


-- ===========================================================================
-- 2) favourites — los puntos que alguien guardó
--
-- Privado de verdad: la política es `user_id = auth.uid()` y NO tiene excepción para
-- admins. Es la única tabla del proyecto de la que un superadmin no puede leer nada, y es
-- deliberado: saber qué refugios guardó una persona es saber dónde piensa ir o dónde
-- estuvo, y ninguna tarea de operar el mapa necesita ese dato.
-- ===========================================================================

create table if not exists public.favourites (
  user_id     uuid not null references auth.users(id) on delete cascade,
  -- `text`, no `uuid`: `locations.id` es text desde `001_core.sql` porque conserva el
  -- identificador con el que cada punto llegó de su fuente (AcopioVE, RefugioVE, las
  -- hojas de las brigadas). Un uuid acá revienta la clave foránea al crearla.
  location_id text not null references public.locations(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, location_id)
);

create index if not exists favourites_user_idx on public.favourites (user_id, created_at desc);

alter table public.favourites enable row level security;

drop policy if exists favourites_own on public.favourites;
create policy favourites_own on public.favourites
  for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));


-- ===========================================================================
-- 3) Atar lo que ya existe a una cuenta, SIN romper el camino anónimo
--
-- Las dos columnas son NULL-ables y ese null es la función, no un descuido: significa
-- "lo mandó alguien sin cuenta", que sigue siendo un camino de primera clase. En una
-- emergencia, con un minuto y una barra de señal, exigir registro para avisar de un
-- refugio pierde el aviso.
-- ===========================================================================

alter table public.submissions
  add column if not exists created_by uuid references auth.users(id) on delete set null;

alter table public.volunteer_requests
  add column if not exists user_id uuid references auth.users(id) on delete set null;

create index if not exists submissions_mine_idx
  on public.submissions (created_by, created_at desc) where created_by is not null;

-- Una cuenta, una postulación viva. Sin esto, alguien impaciente manda cinco y un admin
-- revisa cinco veces a la misma persona. El índice es parcial sobre 'pending' a
-- propósito: deja volver a postularse después de un rechazo, que es lo que corresponde
-- —rechazado hoy no es rechazado para siempre— y no estorba al camino anónimo, donde
-- `user_id` es null y un índice único ignora los nulos.
create unique index if not exists volunteer_requests_one_pending_per_user
  on public.volunteer_requests (user_id) where user_id is not null and status = 'pending';

-- Quien mandó algo puede ver QUÉ pasó con lo suyo. Es la razón principal por la que
-- alguien se haría una cuenta acá: hoy una sugerencia anónima cae en un pozo sin fondo.
-- Sólo las propias, y sólo leer.
drop policy if exists submissions_own_read on public.submissions;
create policy submissions_own_read on public.submissions
  for select to authenticated using (created_by = (select auth.uid()));

drop policy if exists volunteer_requests_own_read on public.volunteer_requests;
create policy volunteer_requests_own_read on public.volunteer_requests
  for select to authenticated using (user_id = (select auth.uid()));


-- ===========================================================================
-- 4) point_reports — "esto sigue abierto", dicho por alguien que no es del equipo
--
-- POR QUÉ NO ESCRIBE DIRECTO SOBRE `center_info`
--
-- La tentación es obvia: hay cientos de centros sin confirmar hace más de un mes, y dejar
-- que cualquiera con cuenta toque `last_confirmed_at` los pondría al día en una tarde.
--
-- Y es exactamente el fallo contra el que este repo avisa en cada archivo. El modelo de
-- confianza de `002_staff.sql` dice que un voluntario es gente VERIFICADA, y que lo que
-- la frena no es una revisión previa sino que su acceso es revocable al instante. Una
-- cuenta con un correo confirmado no es gente verificada: es un correo. Si eso puede
-- marcar "abierto" un refugio cerrado, el mapa manda a una familia a una puerta que no
-- existe — y con el sello de recién confirmado encima, que es justo lo que hace que le
-- crean.
--
-- Así que un reporte es una SEÑAL, no una escritura. Llega al panel, y un admin que ve
-- "3 personas dicen que sigue abierto" confirma de un clic. El trabajo del admin baja
-- muchísimo; el permiso de escritura no se mueve de donde estaba.
-- ===========================================================================

create table if not exists public.point_reports (
  id          uuid primary key default gen_random_uuid(),
  -- `text` por lo mismo que en `favourites`: ver la nota de arriba.
  location_id text not null references public.locations(id) on delete cascade,
  -- A qué emergencia pertenece. Se copia del punto con el trigger de abajo en vez de
  -- pedirla a quien reporta: el navegador no tiene por qué saberla, y si la mandara
  -- podría mentir y colar un reporte en la cola de otra emergencia.
  emergency_id uuid references public.emergencies(id) on delete cascade,
  -- Quién lo dijo. NOT NULL: un reporte anónimo no se puede sopesar ni volver a
  -- preguntar, y una cola de reportes anónimos es una cola de ruido.
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('sigue_abierto','ya_cerro','dato_incorrecto')),
  note        text check (note is null or length(note) <= 500),
  status      text not null default 'pending'
                check (status in ('pending','applied','dismissed')),
  created_at  timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null
);

create index if not exists point_reports_pending_idx
  on public.point_reports (location_id, created_at desc) where status = 'pending';

-- Un reporte por persona y punto mientras siga pendiente: sin esto, cinco toques del
-- mismo dedo se ven en el panel como cinco personas de acuerdo.
create unique index if not exists point_reports_one_pending_per_user
  on public.point_reports (user_id, location_id) where status = 'pending';

alter table public.point_reports enable row level security;

-- Crear: cualquiera con sesión, sólo en su propio nombre y en estado 'pending'.
drop policy if exists point_reports_insert on public.point_reports;
create policy point_reports_insert on public.point_reports
  for insert to authenticated
  with check (user_id = (select auth.uid()) and status = 'pending');

-- Leer: lo propio siempre, o el del equipo QUE ALCANZA ESA EMERGENCIA.
--
-- `can_edit(emergency_id)` y no `is_staff()`: desde `008_tenancy.sql` el permiso de este
-- proyecto no es "sos del equipo" sino "sos del equipo Y esta emergencia es tuya". Con
-- `is_staff()` suelto, un voluntario de una emergencia leería la cola de otra en un
-- despliegue conjunto — que es exactamente lo que 008 se puso a arreglar.
drop policy if exists point_reports_read on public.point_reports;
create policy point_reports_read on public.point_reports
  for select to authenticated
  using (user_id = (select auth.uid()) or private.can_edit(emergency_id));

-- Resolver: el equipo de esa emergencia.
drop policy if exists point_reports_staff_update on public.point_reports;
create policy point_reports_staff_update on public.point_reports
  for update to authenticated
  using (private.can_edit(emergency_id)) with check (private.can_edit(emergency_id));

-- Mismo guardia que `volunteer_requests`: que nadie resuelva sus propios reportes
-- cambiando el `status` por su cuenta. La política de arriba ya lo impide para quien no
-- es del equipo; esto cubre el caso de un voluntario resolviendo el suyo.
create or replace function public.guard_point_report_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $guard$
begin
  if new.status is distinct from old.status then
    if not private.is_staff() then
      raise exception 'Sólo el equipo puede resolver un reporte.';
    end if;
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  end if;
  return new;
end
$guard$;

-- De dónde sale `emergency_id`: del PUNTO, no de quien reporta.
--
-- El navegador no tiene por qué conocerla, y si la mandara podría mentir — colar un
-- reporte en la cola de otra emergencia, o ponerla en null para escaparse del alcance de
-- `can_edit()`. Copiarla acá la vuelve un dato derivado y no una entrada.
create or replace function public.set_point_report_emergency()
returns trigger
language plpgsql
security definer
set search_path = public
as $scope$
begin
  select l.emergency_id into new.emergency_id
    from public.locations l where l.id = new.location_id;
  return new;
end
$scope$;

drop trigger if exists point_reports_scope_trg on public.point_reports;
create trigger point_reports_scope_trg before insert on public.point_reports
  for each row execute function public.set_point_report_emergency();

drop trigger if exists point_reports_guard_trg on public.point_reports;
create trigger point_reports_guard_trg before update on public.point_reports
  for each row execute function public.guard_point_report_status();


-- ===========================================================================
-- 5) Cuántos reportes sin resolver tiene cada punto
--
-- Vista y no consulta suelta: el panel la pide en cada carga, y es la que ordena la cola
-- por "dónde hay más gente diciendo lo mismo".
--
-- `security_invoker` para que la vista NO sea un agujero alrededor de la RLS de
-- `point_reports`: se evalúa con los permisos de quien consulta, así que alguien de fuera
-- del equipo no ve los reportes de los demás por esta puerta.
-- ===========================================================================

create or replace view public.point_report_counts
with (security_invoker = true) as
  select location_id,
         count(*) filter (where kind = 'sigue_abierto')   as sigue_abierto,
         count(*) filter (where kind = 'ya_cerro')        as ya_cerro,
         count(*) filter (where kind = 'dato_incorrecto') as dato_incorrecto,
         max(created_at)                                  as ultimo
    from public.point_reports
   where status = 'pending'
   group by location_id;


-- ===========================================================================
-- 6) `updated_at` al día en profiles
--
-- Reutiliza `public.touch_updated_at()` de `001_core.sql`. NO la redefine, y esa
-- contención es el punto: esa función no es un `new.updated_at := now()` ingenuo. Salta
-- el toque cuando la fila no cambió en nada más que la propia marca de tiempo,
-- precisamente para que un pipeline que reescribe todo cada cinco minutos no deje
-- "actualizado hace un minuto" en cientos de puntos que nadie confirmó hace semanas.
--
-- Un `create or replace` acá con la versión obvia de tres líneas se lleva puesto ese
-- comportamiento en `locations`, `center_info`, `emergencies` y `emergency_phones`, que
-- son las otras cuatro tablas que la usan — sin error, sin aviso, y estropeando justo la
-- fecha con la que una familia decide si vale la pena el viaje.
-- ===========================================================================

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();


-- ---------------------------------------------------------------------------
-- Verificación — y corré db/03_verificacion.sql después de esto.
--
--   select tablename, rowsecurity from pg_tables
--    where schemaname = 'public'
--      and tablename in ('profiles','favourites','point_reports');   -- las tres en true
--
--   select count(*) from public.profiles;
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 011_digitales
-- ###########################################################################
-- Iniciativas sin sede física. Copia literal de db/04_digitales.sql, que es el mismo
-- bloque para aplicar encima de una base que ya corrió este archivo antes de que
-- existiera la sección. Si cambias uno, cambia el otro.
--
-- Hasta aquí todo `locations` era un sitio al que ir: lat/lng obligatorios. Las
-- iniciativas `digital` no tienen local; declaran las regiones y municipios donde prestan
-- ayuda y la app las dibuja en el centroide de cada región como marcador de cobertura,
-- no como pin. Lista vacía = todo el país.
-- ===========================================================================

alter table public.locations drop constraint if exists locations_type_check;
alter table public.locations add constraint locations_type_check
  check (type in ('shelter','donation_centre','comedor','iniciativa','hospital','morgue','digital'));

-- Coordenadas opcionales SOLO para `digital`.
alter table public.locations alter column lat drop not null;
alter table public.locations alter column lng drop not null;
alter table public.locations drop constraint if exists locations_coords_required;
alter table public.locations add constraint locations_coords_required
  check (type = 'digital' or (lat is not null and lng is not null));

alter table public.locations
  add column if not exists coverage_regions text[] not null default '{}';
alter table public.locations
  add column if not exists coverage_municipalities text[] not null default '{}';

create index if not exists locations_coverage_regions_idx
  on public.locations using gin (coverage_regions) where type = 'digital';

alter table public.center_info add column if not exists website text;
alter table public.center_info add column if not exists instagram text;


-- ###########################################################################
-- ### 012_iniciativas
-- ###########################################################################
-- El perfil de una iniciativa deja de ser una ficha. Copia literal de
-- db/05_iniciativas.sql, que es el mismo bloque para aplicar encima de una base que ya
-- corrió este archivo antes de que existiera la sección. Si cambias uno, cambia el otro.
--
-- Campañas con meta concreta, agenda de actividades y entradas que cuentan lo ya hecho,
-- atadas a la campaña que lo pagó. El rol «centro» va en `center_managers` y NO en
-- `staff_users`: alcanza un punto, el suyo, y `is_staff()` sigue significando lo que
-- significaba.
--
-- La regla del dinero: la plataforma no cobra ni custodia. `raised_amount` es lo que la
-- iniciativa DICE que lleva; se guarda con quién y cuándo lo declaró, y la app está
-- obligada a mostrarlo como cifra declarada.
-- ===========================================================================

-- ===========================================================================
-- 1) center_managers — quién habla en nombre de un punto
-- ===========================================================================

create table if not exists public.center_managers (
  user_id     uuid not null references auth.users(id) on delete cascade,
  -- `text` y no `uuid`: `locations.id` es text desde 001_core porque conserva el
  -- identificador con el que cada punto llegó de su fuente.
  location_id text not null references public.locations(id) on delete cascade,
  -- Quién lo invitó. Se guarda porque un permiso sin responsable no se puede revisar
  -- después, y éste es el permiso que deja publicar a nombre de otro.
  invited_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (user_id, location_id)
);

create index if not exists center_managers_location_idx
  on public.center_managers (location_id);

alter table public.center_managers enable row level security;

-- ¿Esta persona gestiona este punto?
--
-- security definer por lo mismo que `is_staff()`: se llama desde políticas RLS, así que
-- no puede depender de que quien consulta pueda leer la tabla. Y en `private`, como ella,
-- para que no sea además un endpoint de la API (ver `002_staff` en 01_esquema.sql).
--
-- ⚠️ En una base cuyas funciones de alcance siguen en `public` —la de un 01 viejo—, corre
-- antes db/11_privado.sql: sin `private.can_edit` esto no se puede crear.
create schema if not exists private;

create or replace function private.manages_location(loc_id text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.center_managers
    where user_id = auth.uid() and location_id = loc_id
  );
$$;

-- El permiso de escritura de todo este archivo, en una función: o gestionas ese punto, o
-- eres del equipo que alcanza la emergencia a la que pertenece.
create or replace function private.can_manage_location(loc_id text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select private.manages_location(loc_id)
     or private.can_edit((select emergency_id from public.locations where id = loc_id));
$$;

-- Leer: lo propio, y el equipo de esa emergencia. No es público a quién se invitó —
-- decir en abierto quién dirige un refugio es dar un nombre que nadie pidió publicar.
drop policy if exists center_managers_read on public.center_managers;
create policy center_managers_read on public.center_managers
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or private.can_edit((select emergency_id from public.locations where id = location_id))
  );

-- Invitar y revocar: sólo el equipo de esa emergencia.
drop policy if exists center_managers_staff_write on public.center_managers;
create policy center_managers_staff_write on public.center_managers
  for all to authenticated
  using (private.can_edit((select emergency_id from public.locations where id = location_id)))
  with check (private.can_edit((select emergency_id from public.locations where id = location_id)));

-- Un gestor mantiene al día lo suyo: qué necesita hoy, el horario, si está abierto.
--
-- Sí puede tocar `center_info`, y no es una contradicción con `point_reports` (010): allí
-- lo que se frena es una cuenta con un correo confirmado, que no es nadie verificado. A
-- un gestor lo invitó el equipo a dedo y se le revoca igual de rápido. Quien mejor sabe
-- si su comedor abrió hoy es su comedor.
--
-- Lo que NO puede tocar es `locations`: nombre, tipo y coordenadas los mantiene el
-- equipo. Mover un pin manda gente al lugar equivocado, y ese error no lo arregla quien
-- lo comete.
drop policy if exists center_info_manager_update on public.center_info;
create policy center_info_manager_update on public.center_info
  for update to authenticated
  using (private.manages_location(location_id))
  with check (private.manages_location(location_id));

-- Y CREARLA, que es lo que faltaba y tenía el onboarding roto ENTERO.
--
-- `center_info` es 1:1 con `locations` pero no nace con el punto: el equipo da de alta la
-- fila en `locations` y la ficha se rellena después, en el onboarding. Por eso el
-- onboarding guarda con un upsert — y ahí está el detalle que costó encontrar: un upsert
-- es `insert … on conflict do update`, así que Postgres exige la política de INSERT
-- SIEMPRE, haya fila o no. Sin ella el primer «Seguir» devolvía 403 y NINGÚN gestor podía
-- terminar de darse de alta, ni siquiera sobre un punto que ya tenía su ficha hecha.
--
-- La frontera no se mueve: es la misma `manages_location` de la política de arriba, de
-- modo que un gestor sólo puede estrenar la ficha DE SU PUNTO.
drop policy if exists center_info_manager_insert on public.center_info;
create policy center_info_manager_insert on public.center_info
  for insert to authenticated
  with check (private.manages_location(location_id));


-- ===========================================================================
-- 2) campaigns — «120 colchonetas antes del viernes»
--
-- Recaudar «para el comedor» no mueve a nadie. La meta concreta es la función.
-- ===========================================================================

create table if not exists public.campaigns (
  id           uuid primary key default gen_random_uuid(),
  location_id  text not null references public.locations(id) on delete cascade,
  -- Copiado del punto por trigger, como en `point_reports`: el navegador no tiene por qué
  -- saberlo, y si lo mandara podría colar una campaña en otra emergencia.
  emergency_id uuid references public.emergencies(id) on delete cascade,

  title        text not null check (length(trim(title)) between 3 and 80),
  -- Para qué es. Obligatorio: una campaña sin destino declarado es la que no se puede
  -- rendir después.
  purpose      text not null check (length(trim(purpose)) between 10 and 600),

  -- La meta. `goal_unit` es texto libre porque la mitad de las campañas reales de este
  -- mapa no se miden en dinero: son colchonetas, kits de higiene, bombonas, almuerzos.
  -- Un enum aquí obligaría a un despliegue nuevo cada vez que a alguien le hace falta
  -- algo que no estaba en la lista.
  goal_amount  numeric(14,2) not null check (goal_amount > 0),
  goal_unit    text not null check (length(trim(goal_unit)) between 1 and 24),

  -- ⚠️ DECLARADO, NO VERIFICADO. Ver la nota del encabezado. La app está obligada a
  -- mostrarlo como lo que es.
  raised_amount     numeric(14,2) not null default 0 check (raised_amount >= 0),
  raised_declared_at timestamptz,
  raised_declared_by uuid references auth.users(id) on delete set null,

  starts_on    date not null default current_date,
  -- Sin fecha de cierre una campaña se queda abierta para siempre y el mapa se llena de
  -- metas que nadie va a cerrar. Opcional, pero la app la pide.
  ends_on      date,

  status       text not null default 'draft'
                 check (status in ('draft','active','reached','closed')),

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  constraint campaigns_dates_ordered check (ends_on is null or ends_on >= starts_on)
);

create index if not exists campaigns_location_idx
  on public.campaigns (location_id, starts_on desc);
create index if not exists campaigns_live_idx
  on public.campaigns (emergency_id, starts_on desc) where status in ('active','reached');

drop trigger if exists trg_campaigns_touch on public.campaigns;
create trigger trg_campaigns_touch before update on public.campaigns
  for each row execute function public.touch_updated_at();


-- ===========================================================================
-- 3) activities — lo que va a hacer en su comunidad
--
-- La otra mitad de por qué a una iniciativa le conviene estar aquí: no sólo pedir, sino
-- convocar. La gente de al lado puede ir, llevar algo o sumarse.
-- ===========================================================================

create table if not exists public.activities (
  id           uuid primary key default gen_random_uuid(),
  location_id  text not null references public.locations(id) on delete cascade,
  emergency_id uuid references public.emergencies(id) on delete cascade,

  title        text not null check (length(trim(title)) between 3 and 100),
  description  text check (description is null or length(description) <= 600),

  starts_at    timestamptz not null,
  ends_at      timestamptz,

  -- Dónde. Texto y no coordenadas a propósito: una jornada de la iniciativa suele ser en
  -- otro sitio que su sede —una plaza, una escuela— y ese sitio no es un punto del mapa
  -- ni debe convertirse en uno. Vacío = en la sede.
  place        text check (place is null or length(place) <= 160),

  -- Si hace falta gente. Es el enganche del voluntariado con lo que ya existe.
  needs_volunteers boolean not null default false,

  status       text not null default 'scheduled'
                 check (status in ('draft','scheduled','done','cancelled')),

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  constraint activities_times_ordered check (ends_at is null or ends_at >= starts_at)
);

-- El índice que sirve a la pantalla real: «qué hay a partir de ahora», por punto.
create index if not exists activities_upcoming_idx
  on public.activities (location_id, starts_at) where status = 'scheduled';

drop trigger if exists trg_activities_touch on public.activities;
create trigger trg_activities_touch before update on public.activities
  for each row execute function public.touch_updated_at();


-- ===========================================================================
-- 4) initiative_posts — lo que ya hizo
--
-- Es la trazabilidad y, a la vez, el primer ladrillo del feed de la fase siguiente. Por
-- eso no se llama `campaign_updates`: una entrada puede colgar de una campaña (y entonces
-- es la rendición de esa campaña) o ir suelta (y entonces es lo que la iniciativa cuenta).
--
-- `photo_url` y no un blob: las fotos van a un bucket de almacenamiento aparte. La
-- columna existe desde ya para que subir fotos no obligue a migrar la tabla después.
-- ===========================================================================

create table if not exists public.initiative_posts (
  id           uuid primary key default gen_random_uuid(),
  location_id  text not null references public.locations(id) on delete cascade,
  emergency_id uuid references public.emergencies(id) on delete cascade,

  -- Null = entrada suelta. Con campaña = «esto es lo que se hizo con lo que dieron».
  -- `on delete set null` y no cascade: si se borra la campaña, lo que se entregó SIGUE
  -- habiendo pasado. Borrar la prueba junto con la meta es justo lo que no debe poder
  -- hacerse en la tabla que existe para poder rendir cuentas.
  campaign_id  uuid references public.campaigns(id) on delete set null,

  kind         text not null default 'avance'
                 check (kind in ('avance','entrega','necesidad')),
  body         text not null check (length(trim(body)) between 3 and 1200),
  photo_url    text,

  status       text not null default 'published'
                 check (status in ('draft','published','hidden')),

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists initiative_posts_location_idx
  on public.initiative_posts (location_id, created_at desc) where status = 'published';
create index if not exists initiative_posts_campaign_idx
  on public.initiative_posts (campaign_id, created_at desc) where campaign_id is not null;

drop trigger if exists trg_initiative_posts_touch on public.initiative_posts;
create trigger trg_initiative_posts_touch before update on public.initiative_posts
  for each row execute function public.touch_updated_at();


-- ===========================================================================
-- 5) De dónde sale `emergency_id`: del PUNTO, no de quien escribe
-- ===========================================================================

create or replace function public.set_emergency_from_location()
returns trigger
language plpgsql
security definer
set search_path = public
as $set$
begin
  select l.emergency_id into new.emergency_id
    from public.locations l where l.id = new.location_id;
  return new;
end
$set$;

drop trigger if exists trg_campaigns_emergency on public.campaigns;
create trigger trg_campaigns_emergency before insert on public.campaigns
  for each row execute function public.set_emergency_from_location();

drop trigger if exists trg_activities_emergency on public.activities;
create trigger trg_activities_emergency before insert on public.activities
  for each row execute function public.set_emergency_from_location();

drop trigger if exists trg_initiative_posts_emergency on public.initiative_posts;
create trigger trg_initiative_posts_emergency before insert on public.initiative_posts
  for each row execute function public.set_emergency_from_location();


-- ===========================================================================
-- 6) Quién sella `raised_declared_at` / `raised_declared_by`
--
-- No se le pide a la app: una cifra de recaudación sin fecha se lee como si fuera de hoy,
-- y ésa es precisamente la lectura que no queremos regalar. La pone la base cuando el
-- número cambia, con quien lo cambió.
-- ===========================================================================

create or replace function public.stamp_raised_declaration()
returns trigger
language plpgsql
security definer
set search_path = public
as $stamp$
begin
  if new.raised_amount is distinct from old.raised_amount then
    new.raised_declared_at := now();
    new.raised_declared_by := auth.uid();
  end if;
  return new;
end
$stamp$;

drop trigger if exists trg_campaigns_raised on public.campaigns;
create trigger trg_campaigns_raised before update on public.campaigns
  for each row execute function public.stamp_raised_declaration();


-- ===========================================================================
-- 7) Quién ve qué
--
-- Lectura pública SOLO de lo publicado y SOLO de puntos activos. El `exists` sobre
-- `locations` no es adorno: sin él, desactivar un punto —que es como se retira del mapa
-- algo que dejó de existir— seguiría dejando sus campañas a la vista, pidiendo dinero
-- para un comedor que cerró.
-- ===========================================================================

alter table public.campaigns enable row level security;
alter table public.activities enable row level security;
alter table public.initiative_posts enable row level security;

drop policy if exists campaigns_public_read on public.campaigns;
create policy campaigns_public_read on public.campaigns
  for select to anon, authenticated
  using (
    status in ('active','reached','closed')
    and exists (select 1 from public.locations l where l.id = location_id and l.active)
  );

drop policy if exists activities_public_read on public.activities;
create policy activities_public_read on public.activities
  for select to anon, authenticated
  using (
    status in ('scheduled','done','cancelled')
    and exists (select 1 from public.locations l where l.id = location_id and l.active)
  );

drop policy if exists initiative_posts_public_read on public.initiative_posts;
create policy initiative_posts_public_read on public.initiative_posts
  for select to anon, authenticated
  using (
    status = 'published'
    and exists (select 1 from public.locations l where l.id = location_id and l.active)
  );

-- Quien puede gestionar ese punto lo ve TODO lo suyo, borradores incluidos, y escribe.
-- Una política por tabla y por verbo, en vez de un `for all`, porque `for all` con un
-- `using` que mira otra tabla se evalúa también en el INSERT y ahí `location_id` todavía
-- no está donde la política lo busca.

drop policy if exists campaigns_manager_read on public.campaigns;
create policy campaigns_manager_read on public.campaigns
  for select to authenticated using (private.can_manage_location(location_id));

drop policy if exists campaigns_manager_insert on public.campaigns;
create policy campaigns_manager_insert on public.campaigns
  for insert to authenticated with check (private.can_manage_location(location_id));

drop policy if exists campaigns_manager_update on public.campaigns;
create policy campaigns_manager_update on public.campaigns
  for update to authenticated
  using (private.can_manage_location(location_id))
  with check (private.can_manage_location(location_id));

drop policy if exists activities_manager_read on public.activities;
create policy activities_manager_read on public.activities
  for select to authenticated using (private.can_manage_location(location_id));

drop policy if exists activities_manager_insert on public.activities;
create policy activities_manager_insert on public.activities
  for insert to authenticated with check (private.can_manage_location(location_id));

drop policy if exists activities_manager_update on public.activities;
create policy activities_manager_update on public.activities
  for update to authenticated
  using (private.can_manage_location(location_id))
  with check (private.can_manage_location(location_id));

drop policy if exists initiative_posts_manager_read on public.initiative_posts;
create policy initiative_posts_manager_read on public.initiative_posts
  for select to authenticated using (private.can_manage_location(location_id));

drop policy if exists initiative_posts_manager_insert on public.initiative_posts;
create policy initiative_posts_manager_insert on public.initiative_posts
  for insert to authenticated with check (private.can_manage_location(location_id));

drop policy if exists initiative_posts_manager_update on public.initiative_posts;
create policy initiative_posts_manager_update on public.initiative_posts
  for update to authenticated
  using (private.can_manage_location(location_id))
  with check (private.can_manage_location(location_id));

-- Borrar: sólo un admin, y sólo campañas y actividades. `initiative_posts` NO tiene
-- política de DELETE para nadie — es la tabla de las pruebas de entrega, y una prueba que
-- su autor puede hacer desaparecer no prueba nada. Para retirar una entrada está
-- `status = 'hidden'`, que deja la fila donde estaba.
drop policy if exists campaigns_admin_delete on public.campaigns;
create policy campaigns_admin_delete on public.campaigns
  for delete to authenticated using (private.is_admin());

drop policy if exists activities_admin_delete on public.activities;
create policy activities_admin_delete on public.activities
  for delete to authenticated using (private.is_admin());


-- ===========================================================================
-- 8) Bitácora
--
-- Publicar una meta de recaudación a nombre de una iniciativa es exactamente el tipo de
-- cambio que hay que poder mirar después. `audit_row()` viene de 004.
-- ===========================================================================

drop trigger if exists trg_campaigns_audit on public.campaigns;
create trigger trg_campaigns_audit after insert or update or delete on public.campaigns
  for each row execute function public.audit_row();

drop trigger if exists trg_center_managers_audit on public.center_managers;
create trigger trg_center_managers_audit after insert or delete on public.center_managers
  for each row execute function public.audit_row();


-- ===========================================================================
-- 9) Datos de cobro propios y marca de onboarding
--
-- `donations` (005) es el directorio de ORGANIZACIONES que reciben aportes, y es otra
-- cosa: no está atada a un punto del mapa y la mantiene el equipo. Lo que hace falta aquí
-- es que un comedor concreto pueda recibir directamente, desde su propia ficha, con los
-- datos que él mismo puso. Van en `center_info` —que es donde vive lo que el punto dice
-- de sí mismo— y no en `locations`, que es dónde está y no cambia casi nunca.
--
-- Texto libre y no columnas por banco, por lo mismo que en `donations.donate_info`: los
-- rieles cambian por país y por organización (pago móvil, Zelle, transferencia, un
-- enlace), y la app lo muestra con un botón de copiar para pegarlo tal cual.
--
-- ⚠️ La plataforma NO se pone en medio: este dato es de la iniciativa y el dinero va
-- directo a ella. Ver la nota del encabezado.
-- ===========================================================================

alter table public.center_info add column if not exists donate_info text;
alter table public.center_info add column if not exists donate_url text;

-- Cuándo quedó completo el perfil, y por tanto el punto operativo como iniciativa.
--
-- Null no significa «mal punto»: los cientos de puntos que el equipo publicó a mano no
-- pasaron por ningún onboarding y funcionan igual. Significa «nadie de esta iniciativa ha
-- terminado de contar lo suyo», y es lo que decide si al gestor se le sigue enseñando el
-- onboarding al entrar.
alter table public.center_info add column if not exists onboarded_at timestamptz;


-- ===========================================================================
-- 10) center_invites — cómo entra un gestor
--
-- EL FLUJO, y el porqué de cada pieza:
--
--   equipo invita → la persona abre el enlace → canjea → ONBOARDING → operativa
--
-- El onboarding no es un trámite antes de lo bueno: es lo bueno. Alguien a quien acaban
-- de dar las llaves de su punto llega con la información en la cabeza —el horario, qué
-- hace falta, por dónde recibe— y ése es el único momento en que la va a escribir entera.
-- Una invitación que deja a alguien dentro con un perfil vacío gasta esa oportunidad.
--
-- Por eso `accept_center_invite` deja la fila en `center_managers` y NADA más: no marca
-- nada como completo. `center_info.onboarded_at` lo pone el último paso del onboarding.
-- ===========================================================================

create table if not exists public.center_invites (
  id          uuid primary key default gen_random_uuid(),
  location_id text not null references public.locations(id) on delete cascade,

  -- El secreto del enlace. `gen_random_bytes` y no `gen_random_uuid()`: un uuid v4 tiene
  -- 122 bits y se ve como un identificador que la gente pega en cualquier sitio; esto son
  -- 32 bytes que se leen como lo que son, una llave.
  token       text not null unique default encode(gen_random_bytes(32), 'hex'),

  -- A quién iba dirigida. Opcional, y cuando está puesto SE COMPRUEBA al canjear: un
  -- enlace reenviado por WhatsApp no puede convertir en gestor de un refugio a quien lo
  -- reciba de rebote. Sin correo, la invitación vale para quien tenga el enlace, que es
  -- lo que hace falta donde el correo no es el canal.
  email       text,

  invited_by  uuid references auth.users(id) on delete set null,
  -- Corta sola. Una invitación viva para siempre es una llave perdida que sigue abriendo.
  expires_at  timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  accepted_by uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now()
);

create index if not exists center_invites_pending_idx
  on public.center_invites (location_id, created_at desc) where accepted_at is null;

alter table public.center_invites enable row level security;

-- Sólo el equipo de esa emergencia ve y crea invitaciones. NADIE más: la tabla guarda el
-- token en claro, y una política de lectura generosa aquí es entregar las llaves.
--
-- Quien canjea no lee esta tabla — usa la función de abajo, que corre como definer.
drop policy if exists center_invites_staff_all on public.center_invites;
create policy center_invites_staff_all on public.center_invites
  for all to authenticated
  using (private.can_edit((select emergency_id from public.locations where id = location_id)))
  with check (private.can_edit((select emergency_id from public.locations where id = location_id)));

/**
 * Canjear una invitación.
 *
 * `security definer` porque quien la llama no puede —ni debe— leer `center_invites`. La
 * función es la única puerta, y por eso valida todo aquí dentro:
 *
 *   • que el token exista,
 *   • que no esté ya canjeada,
 *   • que no haya caducado,
 *   • y que, si la invitación nombraba un correo, sea el correo de quien llama.
 *
 * Devuelve el `location_id` para que la app sepa a qué punto llevar el onboarding.
 * Levanta excepción en vez de devolver null en el caso malo: un fallo silencioso aquí
 * deja a alguien mirando una pantalla que no explica por qué no pasó nada.
 */
create or replace function public.accept_center_invite(p_token text)
returns text
language plpgsql
security definer
set search_path = public
as $accept$
declare
  v_inv    public.center_invites%rowtype;
  v_email  text;
begin
  if auth.uid() is null then
    raise exception 'Hay que iniciar sesión para aceptar una invitación.';
  end if;

  select * into v_inv from public.center_invites where token = p_token;

  if not found then
    raise exception 'Esa invitación no existe.';
  end if;
  if v_inv.accepted_at is not null then
    raise exception 'Esa invitación ya se usó.';
  end if;
  if v_inv.expires_at < now() then
    raise exception 'Esa invitación caducó.';
  end if;

  -- El correo se compara en minúsculas y sin espacios: quien invita lo escribe a mano.
  if v_inv.email is not null then
    select lower(trim(email)) into v_email from auth.users where id = auth.uid();
    if v_email is distinct from lower(trim(v_inv.email)) then
      raise exception 'Esa invitación es para otra cuenta.';
    end if;
  end if;

  insert into public.center_managers (user_id, location_id, invited_by)
  values (auth.uid(), v_inv.location_id, v_inv.invited_by)
  on conflict (user_id, location_id) do nothing;

  update public.center_invites
     set accepted_at = now(), accepted_by = auth.uid()
   where id = v_inv.id;

  return v_inv.location_id;
end
$accept$;

-- `anon` no: aceptar exige sesión, y la primera línea de la función ya lo dice. Dárselo a
-- `anon` sólo cambiaría el mensaje de error por uno peor. Se le quita por nombre porque
-- Supabase se lo da por nombre, y eso no lo quita el revoke de PUBLIC.
revoke all on function public.accept_center_invite(text) from public, anon;
grant execute on function public.accept_center_invite(text) to authenticated;

-- Bitácora: repartir las llaves de un punto es lo que hay que poder mirar después.
drop trigger if exists trg_center_invites_audit on public.center_invites;
create trigger trg_center_invites_audit after insert or update on public.center_invites
  for each row execute function public.audit_row();


-- ---------------------------------------------------------------------------
-- Verificación
--
--   select count(*) from public.campaigns;            -- 0, y la tabla existe
--   select private.manages_location('cualquier-id');   -- false sin sesión
--
-- Y la comprobación que importa, con una sesión anónima: una campaña en `draft` no debe
-- salir, y una campaña `active` de un punto con `active = false` tampoco.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 013_reconocimiento
-- ###########################################################################
-- Medallas y tabla de posiciones. Copia literal de db/06_reconocimiento.sql, que es el
-- mismo bloque para aplicar encima de una base que ya corrió este archivo antes de que
-- existiera la sección. Si cambias uno, cambia el otro.
--
-- LA REGLA QUE GOBIERNA TODO ESTE BLOQUE: lo que se puede ver de otra persona es un
-- NÚMERO y un NOMBRE, nunca un lugar. Una tabla de posiciones hecha sobre visitas a
-- refugios diría dónde ha estado la gente, que es justo lo que `010_accounts` prohíbe
-- leer de `favourites` incluso a un superadmin.
-- ===========================================================================

-- ===========================================================================
-- 1) contributions — el libro mayor de lo que alguien hizo
--
-- Un apunte por acción, y los totales se SUMAN de aquí. Un contador en `profiles` habría
-- sido más rápido de leer y no se puede auditar: el día que un número esté mal, no hay
-- forma de saber de dónde salió ni de recalcularlo. Esto sí se recalcula.
-- ===========================================================================

create table if not exists public.contributions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,

  kind        text not null check (kind in (
                -- Escaneó el QR de un punto estando allí.
                'checkin',
                -- Reportó que un punto sigue abierto / ya cerró (`point_reports`).
                'report',
                -- Sugirió un punto que el equipo acabó publicando.
                'suggestion',
                -- Declaró un aporte a una iniciativa. Ver la nota de abajo.
                'donation',
                -- Apareció en una actividad que pedía voluntarios.
                'volunteer'
              )),

  -- Dónde. NADIE lo lee salvo su dueño — ver el encabezado. Está aquí porque sin él no se
  -- puede evitar que alguien sume cien veces por el mismo sitio en una tarde.
  location_id text references public.locations(id) on delete set null,
  emergency_id uuid references public.emergencies(id) on delete cascade,

  -- Cuánto suma. En la tabla y no en el código porque el valor de una acción cambia con
  -- el tiempo y lo ya ganado no se puede revaluar hacia atrás sin mentirle a alguien.
  points      int not null default 1 check (points between 0 and 100),

  created_at  timestamptz not null default now()
);

create index if not exists contributions_user_idx
  on public.contributions (user_id, created_at desc);

-- UNA contribución por persona, tipo y punto AL DÍA.
--
-- Es la única defensa real contra el bucle obvio: escanear el mismo QR veinte veces
-- seguidas, o pulsar «sigue abierto» hasta encabezar la lista. `date_trunc` a día y no a
-- hora porque volver a un refugio dos veces el mismo día es normal y no es una segunda
-- contribución.
-- `at time zone 'UTC'` no es adorno: `created_at::date` sobre un `timestamptz` NO es
-- inmutable —depende de la zona horaria de la sesión— y Postgres rechaza el índice. Fijar
-- la zona lo vuelve inmutable, y de paso hace que «el mismo día» signifique lo mismo para
-- todo el mundo en vez de moverse con la configuración de quien escribe.
create unique index if not exists contributions_once_a_day
  on public.contributions (
    user_id, kind, coalesce(location_id, ''), ((created_at at time zone 'UTC')::date)
  );

alter table public.contributions enable row level security;

-- Leer: SÓLO su dueño. Sin excepción para el equipo, igual que `favourites`, y por la
-- misma razón — esta tabla dice dónde estuvo alguien y qué día.
drop policy if exists contributions_own on public.contributions;
create policy contributions_own on public.contributions
  for select to authenticated using (user_id = (select auth.uid()));

-- Escribir: nadie, desde el cliente.
--
-- No hay política de INSERT a propósito. Si la hubiera, cualquiera con el token de su
-- propia sesión podría regalarse cien puntos con una petición desde la consola del
-- navegador, y una tabla de posiciones que se puede rellenar a mano no es una tabla de
-- posiciones. Los apuntes los crean funciones `security definer` (abajo) o el servidor
-- con el service role, siempre después de comprobar que la acción ocurrió de verdad.


-- ===========================================================================
-- 2) profiles: aparecer o no aparecer
--
-- Por defecto NO. Nadie entra en una lista pública por el hecho de ayudar, y menos aquí:
-- una lista de quién colabora con la ayuda humanitaria es, en algunos contextos, una
-- lista de a quién señalar.
-- ===========================================================================

alter table public.profiles
  add column if not exists leaderboard_opt_in boolean not null default false;


-- ===========================================================================
-- 3) La vista pública: un nombre y un número
--
-- La tabla de posiciones NO puede leer con los permisos del visitante: `contributions`
-- sólo se la deja leer a su dueño, así que vería la tabla vacía. Hace falta sumar con
-- permisos de más, y la pregunta es DÓNDE se ponen esos permisos.
--
-- La primera versión los ponía en la vista misma (`security_invoker = off`, lo de por
-- defecto). Funcionaba, pero una vista así se salta la RLS de todo lo que toque, y el
-- linter de Supabase la marca con razón: el día que alguien le añada una columna o un
-- join, se lleva los permisos del dueño con ella sin que nada avise.
--
-- Ahora los permisos de más viven en UNA función, `private.leaderboard_rows()`, que
-- devuelve cuatro columnas y ninguna otra. El esquema `private` no lo publica la API —no
-- se puede llamar por `/rest/v1/rpc`—, y la vista, que sí es pública, lee con los
-- permisos de quien consulta y sólo alcanza esas cuatro columnas.
--
-- No lleva `location_id` ni nada que lleve a él, y no puede llevarlo nunca.
-- ===========================================================================

create schema if not exists private;
-- `usage` y nada más: sin él la vista no puede llamar a la función, y lo que haya dentro
-- sigue cerrado función a función.
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

create or replace function private.leaderboard_rows()
returns table (user_id uuid, display_name text, points int, actions int)
language sql
stable
security definer
set search_path = ''
as $lb$
  select
    p.user_id,
    p.display_name,
    coalesce(sum(c.points), 0)::int,
    count(c.id)::int
  from public.profiles p
  join public.contributions c on c.user_id = p.user_id
  where p.leaderboard_opt_in
  group by p.user_id, p.display_name
  having coalesce(sum(c.points), 0) > 0;
$lb$;

revoke all on function private.leaderboard_rows() from public;
grant execute on function private.leaderboard_rows() to anon, authenticated;

create or replace view public.leaderboard
with (security_invoker = true) as
  select user_id, display_name, points, actions
  from private.leaderboard_rows()
  order by points desc, display_name asc;

-- Lectura pública de la vista. Lo que expone ya está acotado por la función de arriba.
grant select on public.leaderboard to anon, authenticated;


-- ===========================================================================
-- 4) user_badges — qué medallas tiene alguien
--
-- El CATÁLOGO de medallas vive en el código (`src/domain/badges.ts`), no en una tabla:
-- son reglas, no datos, y una clonación nueva no debería tener que sembrar filas para que
-- exista la medalla de «primera ayuda». Aquí sólo se guarda quién ganó cuál y cuándo,
-- que es lo que sí es un hecho.
-- ===========================================================================

create table if not exists public.user_badges (
  user_id    uuid not null references auth.users(id) on delete cascade,
  -- El `code` de `src/domain/badges.ts`. Texto y no enum: añadir una medalla no puede
  -- exigir una migración.
  badge      text not null,
  awarded_at timestamptz not null default now(),
  primary key (user_id, badge)
);

-- Las medallas NO se canjean: son hitos, y el canje en comercios va por NIVEL.
--
-- Estas dos columnas existieron en la primera versión de este archivo, cuando el plan era
-- cambiar medallas por beneficios. Se quitan en vez de dejarlas por si acaso: el propio
-- repositorio ya se dio ese golpe con `features.missingReports`, un interruptor que estuvo
-- encendido sin cablear, y la conclusión escrita allí es que un campo muerto es peor que
-- uno que no está. Cuando existan los comercios, lo que se registre será un canje contra
-- un nivel, y eso es otra tabla con otro nombre.
alter table public.user_badges drop column if exists redeemed_at;
alter table public.user_badges drop column if exists redeemed_note;

create index if not exists user_badges_user_idx on public.user_badges (user_id, awarded_at desc);

alter table public.user_badges enable row level security;

-- Leer: lo propio, y el equipo. El equipo las ve porque son el único rastro de actividad
-- de una persona que NO revela dónde estuvo: «tiene la medalla de siete días» se puede
-- mirar sin saber a qué refugios fue. Las contribuciones de las que salen, no.
drop policy if exists user_badges_read on public.user_badges;
create policy user_badges_read on public.user_badges
  for select to authenticated
  using (user_id = (select auth.uid()) or private.is_staff());

-- Sin política de UPDATE para nadie: una medalla se gana y ya está, no cambia después. La
-- que había existía para marcarlas canjeadas, y las medallas ya no se canjean.
drop policy if exists user_badges_staff_update on public.user_badges;


-- ===========================================================================
-- 5) Cuánto vale cada cosa, y quién lo decide
--
-- ── LA ESCALA, Y POR QUÉ ES TAN DESIGUAL ───────────────────────────────────
--
-- Confirmar desde el sofá que un punto sigue abierto vale 1. Presentarse allí, escanear su
-- código y que quede constancia vale 10. Aportar a una iniciativa, 15.
--
-- La diferencia es el producto entero. Lo que se quiere provocar es que alguien SALGA:
-- que visite un punto, vea lo que hace falta de verdad y ayude a varias causas por el
-- camino. Una escala plana premia por igual pulsar un botón cincuenta veces y cruzar la
-- ciudad, y entonces el nivel deja de significar «esta persona apareció» — que es
-- exactamente lo que un comercio aliado va a querer saber antes de dar un beneficio.
--
-- Con esta escala, llegar arriba sólo confirmando exigiría 250 confirmaciones y es
-- inviable a propósito. Con acciones físicas son unas veinte, que es una temporada de
-- alguien que de verdad está ayudando.
--
-- ── EL VALOR NO VIAJA EN LA LLAMADA ────────────────────────────────────────
--
-- La primera versión recibía `p_points` de quien llamaba. Con todo valiendo 1 era
-- tolerable; con un check-in valiendo 10 es un formulario para regalarse el nivel. Ahora
-- el valor sale de aquí dentro, y el que llama sólo dice QUÉ hizo.
-- ===========================================================================

create or replace function public.contribution_points(p_kind text)
returns int
language sql
immutable
-- No lee ninguna tabla, así que el `search_path` vacío no le cuesta nada, y sin él una
-- función que suma puntos resolvería sus nombres según quien la llame.
set search_path = ''
as $pts$
  select case p_kind
    -- Desde el teléfono, sin moverse. Cuenta, pero poco.
    when 'report'     then 1
    when 'suggestion' then 3
    -- Hay que estar allí. Éstas son las que mueven el nivel.
    when 'checkin'    then 10
    when 'volunteer'  then 10
    when 'donation'   then 15
    else 0
  end;
$pts$;

/**
 * Anotar algo que alguien hizo.
 *
 * ── YA NO LA PUEDE LLAMAR EL CLIENTE ────────────────────────────────────────
 *
 * El `grant` a `authenticated` se retira más abajo. Mientras todo valía 1, que la app
 * llamara a esto era discutible; ahora que un check-in vale 10 y una donación 15, dejarlo
 * abierto sería poner el nivel a la venta por el precio de abrir la consola del navegador.
 *
 * Quien la llama es un TRIGGER (como `reward_applied_report`, que corre cuando el equipo
 * aplica un aviso) o el servidor con el service role, después de comprobar que la acción
 * ocurrió. Ésa es la única forma de que el nivel signifique algo comprobado.
 */
create or replace function public.record_contribution(
  p_kind        text,
  p_location_id text default null,
  p_user_id     uuid default null
)
returns int
language plpgsql
security definer
set search_path = public
as $rec$
declare
  v_user  uuid := coalesce(p_user_id, auth.uid());
  v_total int;
begin
  if v_user is null then
    raise exception 'Falta a quién anotárselo.';
  end if;

  insert into public.contributions (user_id, kind, location_id, points, emergency_id)
  values (
    v_user,
    p_kind,
    p_location_id,
    public.contribution_points(p_kind),
    (select emergency_id from public.locations where id = p_location_id)
  )
  -- Repetir la misma acción el mismo día no falla: simplemente no suma. Un error aquí
  -- obligaría a quien llama a distinguir «ya lo hiciste» de «algo se rompió», y para
  -- quien escanea un QR dos veces las dos cosas son «ya está».
  on conflict do nothing;

  select coalesce(sum(points), 0)::int into v_total
    from public.contributions where user_id = v_user;
  return v_total;
end
$rec$;

-- La firma vieja, con `p_points`, se retira: mientras exista, existe el agujero.
drop function if exists public.record_contribution(text, text, int);

-- Sin `grant` a `authenticated`: ver la nota de arriba. Sólo triggers y service role.
--
-- ⚠️ `from public` SOLO no basta, y durante un tiempo fue lo único que había aquí.
-- Supabase le da EXECUTE a `anon` y `authenticated` POR NOMBRE en cada función nueva de
-- `public`, y ese permiso no cuelga de PUBLIC: sobrevive a su revoke. Comprobado contra
-- la base viva el 2026-09-10 — cualquiera, sin cuenta, podía anotarle puntos a cualquier
-- `user_id`, y la tabla de posiciones publica los `user_id`. Ver 09_endurecimiento.sql.
revoke all on function public.record_contribution(text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_contribution(text, text, uuid) to service_role;


-- ===========================================================================
-- 6) La experiencia se gana por lo COMPROBADO, no por lo declarado
--
-- Este bloque es la respuesta a un agujero real. La primera versión sumaba experiencia al
-- ENVIAR un aviso sobre un punto, y eso deja abierto lo obvio: alguien pulsa «sigue
-- abierto» en cincuenta puntos distintos en una tarde y sube de nivel sin haber
-- comprobado nada. Con niveles que valdrán un beneficio en un comercio aliado, una
-- experiencia que se puede fabricar así no vale nada.
--
-- Así que la experiencia por un aviso se otorga cuando el EQUIPO lo aplica. Es el mismo
-- principio que `010_accounts` fijó para los avisos mismos —«un reporte es una SEÑAL, no
-- una escritura»— llevado a su consecuencia: si la señal sólo cuenta cuando alguien la
-- confirma, el reconocimiento tampoco puede contar antes.
--
-- Va en un TRIGGER y no en el panel del equipo a propósito. Si lo hiciera la aplicación
-- al resolver, se perdería en cuanto alguien resolviera un aviso desde otro sitio —un
-- script, la consola de Supabase, un panel futuro— y nadie se enteraría de que dejó de
-- funcionar. Aquí cuelga del hecho, no de la pantalla.
--
-- (Este bloque se perdió del repositorio al reescribir el archivo el 2026-09-08 y siguió
-- vivo en la base de Venezuela. Una base nueva levantada desde aquí no premiaba ningún
-- aviso, y las medallas «Confirmas» y «Vigía» no se podían ganar. Se restituye igual,
-- salvo el valor, que ahora sale de `contribution_points` como en todo lo demás.)
-- ===========================================================================

create or replace function public.reward_applied_report()
returns trigger
language plpgsql
security definer
set search_path = public
as $reward$
begin
  -- Sólo al PASAR a aplicado, no cada vez que se guarde una fila que ya lo estaba.
  if new.status = 'applied' and old.status is distinct from 'applied' then
    insert into public.contributions (user_id, kind, location_id, points, emergency_id)
    values (
      new.user_id, 'report', new.location_id,
      public.contribution_points('report'), new.emergency_id
    )
    -- El índice de una-vez-al-día sigue mandando: dos avisos de la misma persona sobre el
    -- mismo punto, aplicados el mismo día, suman una vez.
    on conflict do nothing;
  end if;
  return new;
end
$reward$;

drop trigger if exists trg_point_reports_reward on public.point_reports;
create trigger trg_point_reports_reward after update on public.point_reports
  for each row execute function public.reward_applied_report();

-- ===========================================================================
-- 7) Las medallas las decide la BASE, no la aplicación
--
-- La primera versión las evaluaba en el cliente y llamaba a `award_badge` con el código
-- que hiciera falta. Como las medallas no dan permisos, parecía proporcionado — y no lo
-- era: cualquiera podía pedirse «Vigía» desde la consola del navegador sin haber
-- confirmado nada, y una distinción que se puede reclamar sola no distingue nada.
--
-- Ahora se otorgan solas, desde un trigger, contando lo que hay en `contributions`. El
-- cliente no participa: ni elige la medalla, ni el momento, ni puede pedirla.
--
-- ⚠️ ESTE BLOQUE Y `src/domain/badges.ts` SON LA MISMA REGLA ESCRITA DOS VECES. Aquí se
-- decide quién la tiene; allí sólo se dibuja. Si dejan de coincidir manda ésta, y lo que
-- se vería en pantalla sería una promesa que la base no cumple. Se cambian juntos.
-- ===========================================================================

create or replace function public.evaluate_badges(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $ev$
declare
  v_total     int;
  v_reports   int;
  v_donations int;
  v_volunteer int;
  v_days      int;
begin
  select
    count(*),
    count(*) filter (where kind = 'report'),
    count(*) filter (where kind = 'donation'),
    count(*) filter (where kind = 'volunteer'),
    count(distinct (created_at at time zone 'UTC')::date)
  into v_total, v_reports, v_donations, v_volunteer, v_days
  from public.contributions
  where user_id = p_user;

  -- `on conflict do nothing` en cada una: otorgar dos veces no duplica ni mueve la fecha
  -- de cuando se ganó, que es lo único que esa fila cuenta.
  if v_total     >= 1  then insert into public.user_badges (user_id, badge) values (p_user, 'first')     on conflict do nothing; end if;
  if v_reports   >= 5  then insert into public.user_badges (user_id, badge) values (p_user, 'confirmer') on conflict do nothing; end if;
  if v_reports   >= 25 then insert into public.user_badges (user_id, badge) values (p_user, 'lookout')   on conflict do nothing; end if;
  if v_donations >= 1  then insert into public.user_badges (user_id, badge) values (p_user, 'giver')     on conflict do nothing; end if;
  if v_volunteer >= 3  then insert into public.user_badges (user_id, badge) values (p_user, 'hands')     on conflict do nothing; end if;
  if v_days      >= 7  then insert into public.user_badges (user_id, badge) values (p_user, 'steady')    on conflict do nothing; end if;
end
$ev$;

-- Se evalúan al anotar una contribución, que es el único momento en que pueden cambiar.
create or replace function public.evaluate_badges_on_contribution()
returns trigger
language plpgsql
security definer
set search_path = public
as $evc$
begin
  perform public.evaluate_badges(new.user_id);
  return new;
end
$evc$;

drop trigger if exists trg_contributions_badges on public.contributions;
create trigger trg_contributions_badges after insert on public.contributions
  for each row execute function public.evaluate_badges_on_contribution();

-- `award_badge` se retira. Mientras exista y sea llamable, existe el agujero.
drop function if exists public.award_badge(text);

-- Y `evaluate_badges` se cierra también. No podría otorgar nada indebido —cuenta lo que
-- de verdad hay en `contributions`— pero `create function` regala EXECUTE a PUBLIC (y
-- Supabase, además, a `anon` y `authenticated` por nombre), y una función que nadie de
-- fuera necesita llamar no tiene por qué estar expuesta.
revoke all on function public.evaluate_badges(uuid) from public, anon, authenticated;

-- Las de trigger, igual. Un trigger no comprueba EXECUTE al dispararse —sólo al crearse—,
-- así que cerrarlas no cambia nada de lo que hacen; sólo quita la puerta por `/rpc`.
revoke all on function public.evaluate_badges_on_contribution() from public, anon, authenticated;
revoke all on function public.reward_applied_report() from public, anon, authenticated;

-- Nadie las escribe a mano: sin políticas de INSERT ni UPDATE sobre `user_badges`, la
-- única vía es el trigger de arriba, que corre como definer.
drop policy if exists user_badges_insert on public.user_badges;


-- ---------------------------------------------------------------------------
-- Verificación
--
--   select * from public.leaderboard;          -- vacío hasta que alguien opte por salir
--   select public.record_contribution('report', null, 1);
--
-- Y la que importa, con una sesión que no sea la tuya: `select * from contributions`
-- tiene que devolver CERO filas de otra persona, incluso siendo del equipo.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 014_aportes
-- ###########################################################################
-- Quien aporta lo dice, y la iniciativa lo confirma. Copia literal de db/07_aportes.sql.
-- Si cambias uno, cambia el otro.
--
-- Aportar vale más experiencia que ninguna otra acción y hasta aquí nada la otorgaba, a
-- propósito: la plataforma no cobra ni custodia, así que no hay momento en que se entere
-- de que un aporte ocurrió. Quien sí se entera es la iniciativa cuando le llega, y desde
-- `012_iniciativas` esa iniciativa tiene gestor y panel. Así que se declara, queda
-- pendiente, y la confirmación es la que otorga.
--
-- NO guarda importes: la plataforma no puede verificar una cifra que no ha movido, y un
-- número sin verificar junto a un nombre se lee como si lo estuviera.
-- ===========================================================================

create table if not exists public.donation_claims (
  id           uuid primary key default gen_random_uuid(),
  -- Quien dice haber aportado.
  user_id      uuid not null references auth.users(id) on delete cascade,
  location_id  text not null references public.locations(id) on delete cascade,
  -- A qué campaña, si fue a una. Null = a la iniciativa en general.
  campaign_id  uuid references public.campaigns(id) on delete set null,
  emergency_id uuid references public.emergencies(id) on delete cascade,

  -- Para que la iniciativa pueda reconocerlo: «transferencia del 8, referencia 1234».
  -- Texto corto y libre. NO hay campo de importe — ver la nota del encabezado.
  note         text check (note is null or length(note) <= 280),

  status       text not null default 'pending'
                 check (status in ('pending', 'confirmed', 'rejected')),

  created_at   timestamptz not null default now(),
  reviewed_at  timestamptz,
  reviewed_by  uuid references auth.users(id) on delete set null
);

create index if not exists donation_claims_pending_idx
  on public.donation_claims (location_id, created_at desc) where status = 'pending';
create index if not exists donation_claims_mine_idx
  on public.donation_claims (user_id, created_at desc);

-- Un aporte pendiente por persona e iniciativa a la vez.
--
-- Sin esto, quien quiere inflar su nivel declara veinte aportes al mismo comedor y le deja
-- al gestor una cola de veinte para revisar. Uno cada vez: cuando el anterior se resuelve,
-- se puede declarar otro — que es el ritmo real de alguien que aporta de verdad.
create unique index if not exists donation_claims_one_pending
  on public.donation_claims (user_id, location_id) where status = 'pending';

alter table public.donation_claims enable row level security;

-- Declarar: cualquiera con sesión, en su propio nombre y como pendiente.
drop policy if exists donation_claims_insert on public.donation_claims;
create policy donation_claims_insert on public.donation_claims
  for insert to authenticated
  with check (user_id = (select auth.uid()) and status = 'pending');

-- Leer: lo propio, y quien gestiona ese punto (que es quien tiene que confirmarlo).
drop policy if exists donation_claims_read on public.donation_claims;
create policy donation_claims_read on public.donation_claims
  for select to authenticated
  using (user_id = (select auth.uid()) or private.can_manage_location(location_id));

-- Resolver: quien gestiona el punto. Ni el que aportó ni nadie más.
drop policy if exists donation_claims_manage on public.donation_claims;
create policy donation_claims_manage on public.donation_claims
  for update to authenticated
  using (private.can_manage_location(location_id))
  with check (private.can_manage_location(location_id));


-- ===========================================================================
-- El gestor necesita ver UN nombre, y sólo ése
--
-- Confirmar un aporte es decir «sí, esto me llegó», y para eso hace falta saber de quién.
-- Pero `010_accounts` deja los perfiles cerrados a todo el que no sea del equipo, y un
-- gestor de centro NO es del equipo.
--
-- Se abre lo mínimo: un gestor puede leer el perfil de quien le declaró un aporte A ÉL, y
-- de nadie más. No es «los gestores ven los perfiles»; es «ve el nombre de quien le está
-- diciendo que le dio dinero», que es exactamente el dato que necesita para contestar.
--
-- El correo sigue sin estar en esta tabla, así que sigue sin verlo nadie.
-- ===========================================================================

drop policy if exists profiles_donor_read on public.profiles;
create policy profiles_donor_read on public.profiles
  for select to authenticated
  using (
    exists (
      select 1 from public.donation_claims d
      where d.user_id = profiles.user_id
        and private.can_manage_location(d.location_id)
    )
  );


-- ===========================================================================
-- La experiencia, cuando la iniciativa confirma
--
-- Mismo patrón que `reward_applied_report`: cuelga del hecho y no de la pantalla, así que
-- sigue funcionando si alguien confirma desde otro sitio. Y el valor sale de
-- `contribution_points`, nunca de un número escrito aquí.
-- ===========================================================================

create or replace function public.reward_confirmed_donation()
returns trigger
language plpgsql
security definer
set search_path = public
as $reward$
begin
  if new.status = 'confirmed' and old.status is distinct from 'confirmed' then
    insert into public.contributions (user_id, kind, location_id, points, emergency_id)
    values (
      new.user_id, 'donation', new.location_id,
      public.contribution_points('donation'), new.emergency_id
    )
    on conflict do nothing;
  end if;
  return new;
end
$reward$;

drop trigger if exists trg_donation_claims_reward on public.donation_claims;
create trigger trg_donation_claims_reward after update on public.donation_claims
  for each row execute function public.reward_confirmed_donation();

-- De dónde sale `emergency_id`: del punto, no de quien declara. Reusa la función que ya
-- creó `05_iniciativas.sql`.
drop trigger if exists trg_donation_claims_emergency on public.donation_claims;
create trigger trg_donation_claims_emergency before insert on public.donation_claims
  for each row execute function public.set_emergency_from_location();

-- Quién resolvió y cuándo. Lo pone la base y no la app: una fecha de revisión que manda
-- el cliente es una fecha que el cliente elige.
create or replace function public.stamp_donation_review()
returns trigger
language plpgsql
security definer
set search_path = public
as $stamp$
begin
  if new.status is distinct from old.status then
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  end if;
  return new;
end
$stamp$;

drop trigger if exists trg_donation_claims_stamp on public.donation_claims;
create trigger trg_donation_claims_stamp before update on public.donation_claims
  for each row execute function public.stamp_donation_review();

-- Bitácora: confirmar un aporte es lo que convierte una afirmación en experiencia.
drop trigger if exists trg_donation_claims_audit on public.donation_claims;
create trigger trg_donation_claims_audit after insert or update on public.donation_claims
  for each row execute function public.audit_row();


-- ---------------------------------------------------------------------------
-- Verificación
--
--   Con la sesión de quien aporta: declarar deja la fila en `pending` y NO suma nada.
--   Con la del gestor: pasar a `confirmed` crea la fila de `contributions` con 15.
--   Con la de un tercero: no ve el aporte ni puede resolverlo.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 015_endurecimiento
-- ###########################################################################
-- Quién puede llamar a cada función `security definer`, escrito en un sitio. Copia
-- literal de db/09_endurecimiento.sql, que explica el agujero entero. Si cambias uno,
-- cambia el otro.
--
-- Va AL FINAL a propósito: ordena funciones que crean todas las secciones de arriba.
-- `create or replace` conserva los permisos, así que volver a correr este archivo no
-- los reabre: la sección de arriba redefine la función y ésta la vuelve a dejar igual.
--
-- Cada `create function` en `public` le da EXECUTE a PUBLIC y, además, a `anon` y
-- `authenticated` por nombre —eso lo hace Supabase—, y `revoke ... from public` sólo
-- quita lo primero. Así que cada función cae en uno de cuatro casos:
--
--   A. sólo la llama un trigger   → nadie
--   B. sólo la llama el servidor  → `service_role`
--   C. la llama una política RLS  → `authenticated`, no `anon` (sin EXECUTE, la
--                                   política falla: corre como quien consulta). Viven
--                                   en `private`, así que no son endpoints de la API.
--   D. la llama la app con sesión → `authenticated`
--
-- El de D, `accept_center_invite`, es el único aviso 0029 que el linter de Supabase SIGUE
-- dando, y el que tiene que dar: es una puerta de la API a propósito.
-- ===========================================================================

do $matriz$
declare
  f     text;
  v_pol text;
begin

  -- -------------------------------------------------------------------------
  -- A) Sólo las llama un trigger → nadie.
  -- -------------------------------------------------------------------------
  foreach f in array array[
    'public.audit_row()',
    'public.guard_submission_status()',
    'public.guard_volunteer_request_status()',
    'public.guard_point_report_status()',
    'public.set_point_report_emergency()',
    'public.set_emergency_from_location()',
    'public.stamp_raised_declaration()',
    'public.stamp_donation_review()',
    'public.reward_confirmed_donation()',
    'public.reward_applied_report()',
    'public.evaluate_badges_on_contribution()'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', f);
    end if;
  end loop;

  -- -------------------------------------------------------------------------
  -- B) Sólo el servidor → `service_role`.
  --
  -- `record_contribution` la llama /api/checkin con el service role, DESPUÉS de comprobar
  -- que la persona está en el punto. `evaluate_badges` ni eso: la llama un trigger que
  -- corre como su dueño.
  -- -------------------------------------------------------------------------
  foreach f in array array[
    'public.record_contribution(text, text, uuid)',
    'public.evaluate_badges(uuid)'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', f);
    end if;
  end loop;

  if to_regprocedure('public.record_contribution(text, text, uuid)') is not null then
    grant execute on function public.record_contribution(text, text, uuid) to service_role;
  end if;

  -- -------------------------------------------------------------------------
  -- C) Las llaman las políticas RLS → `authenticated`, y no `anon`.
  -- -------------------------------------------------------------------------
  foreach f in array array[
    'private.is_staff()',
    'private.is_admin()',
    'private.is_superadmin()',
    'private.belongs_to(uuid)',
    'private.can_edit(uuid)',
    'private.can_delete(uuid)',
    'private.manages_location(text)',
    'private.can_manage_location(text)'
  ] loop
    continue when to_regprocedure(f) is null;

    -- ¿Alguna política que alcance a `anon` la evalúa? Entonces cerrarla rompería esa
    -- tabla para quien llega sin cuenta. Se busca el nombre seguido de `(`, en cualquier
    -- esquema —`storage.objects` también tiene políticas—.
    select string_agg(format('%s.%s · %s', schemaname, tablename, policyname), ', ')
      into v_pol
      from pg_policies
     where roles && array['anon', 'public']::name[]
       and concat_ws(' ', qual, with_check)
           ~ ('\m' || split_part(split_part(f, '.', 2), '(', 1) || '\(');

    if v_pol is not null then
      raise exception
        'No se cierra % para anon: la evalúan políticas que alcanzan a anon (%). Revísalas antes.',
        f, v_pol;
    end if;

    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;

  -- -------------------------------------------------------------------------
  -- D) Las llama la app con sesión → `authenticated`.
  --
  -- `accept_center_invite` es la puerta para que un gestor reciba su punto. Su primera
  -- línea ya rechaza a quien no tiene sesión; quitarle `anon` sólo quita el ruido.
  -- -------------------------------------------------------------------------
  if to_regprocedure('public.accept_center_invite(text)') is not null then
    revoke all on function public.accept_center_invite(text) from public, anon;
    grant execute on function public.accept_center_invite(text) to authenticated;
  end if;

  -- -------------------------------------------------------------------------
  -- `search_path` fijo en las dos que no lo tenían (linter 0011).
  --
  -- Ninguna lee una tabla, así que vacío no les cuesta nada. Ya está en su definición;
  -- esto es para las bases donde se crearon antes de que lo estuviera.
  -- -------------------------------------------------------------------------
  foreach f in array array[
    'public.contribution_points(text)',
    'public.audit_entity_visible_to_staff(text)'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('alter function %s set search_path = %L', f, '');
    end if;
  end loop;

  -- -------------------------------------------------------------------------
  -- Lo que se escapó de la lista.
  --
  -- Una función `security definer` que `anon` todavía puede llamar es una que se creó
  -- después de este archivo y nadie clasificó. No se cierra a ciegas —podría ser una que
  -- la app necesita—: se avisa, y hay que meterla en A, B, C o D.
  -- -------------------------------------------------------------------------
  select string_agg(p.oid::regprocedure::text, ', ' order by p.proname)
    into v_pol
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prosecdef
     and has_function_privilege('anon', p.oid, 'execute');

  if v_pol is not null then
    raise warning 'Siguen abiertas a anon, y no están en esta lista: %', v_pol;
  end if;

end
$matriz$;


-- ---------------------------------------------------------------------------
-- Verificación
--
--   db/03_verificacion.sql, consultas 12 y 13.
--
--   Y en el linter de Supabase (Advisors → Security) tienen que desaparecer todos los
--   0028, el 0010 de `leaderboard` y los dos 0011. Con 11_privado.sql aplicado, queda
--   UN 0029, y es el que tiene que quedar: `accept_center_invite`, que la app llama a
--   propósito (caso D).
--
--   Por la API, con la anon key, `POST /rest/v1/rpc/evaluate_badges` tiene que responder
--   401 o 403 —antes respondía 204—, y `GET /rest/v1/leaderboard` seguir respondiendo 200.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 016_politicas
-- ###########################################################################
-- Una política por tabla, rol y verbo. Copia literal de db/10_politicas.sql, que
-- explica cada caso. Si cambias uno, cambia el otro.
--
-- Va AL FINAL a propósito, igual que 008 con las políticas de 001…005: SUSTITUYE
-- políticas creadas más arriba —las lecturas `*_public_read` pasan a ser sólo de `anon`,
-- y `*_staff_read`, `*_own_read`, `*_manager_read` y los `for all` de escritura
-- desaparecen dentro de una sola por verbo—. Quien lea una sección de arriba y quiera
-- saber quién ve qué HOY, tiene que mirar aquí.
--
-- Nadie gana ni pierde acceso: cada política de abajo es el OR de las que sustituye.
-- ===========================================================================

do $politicas$
begin

  -- =========================================================================
  -- 1) Lecturas públicas + lo que ve el equipo
  -- =========================================================================

  -- donations: las activas para todos; el equipo, también las desactivadas.
  drop policy if exists donations_staff_read  on public.donations;
  drop policy if exists donations_public_read on public.donations;
  drop policy if exists donations_read        on public.donations;
  create policy donations_public_read on public.donations
    for select to anon using (active);
  create policy donations_read on public.donations
    for select to authenticated
    using (active or (select private.is_staff()));

  -- emergencies: las publicadas para todos; el equipo ve también los borradores. Un
  -- superadmin tenía además la lectura de su `for all`, pero es staff —está en
  -- `staff_users`—, así que `is_staff()` ya lo incluye.
  drop policy if exists emergencies_staff_read  on public.emergencies;
  drop policy if exists emergencies_public_read on public.emergencies;
  drop policy if exists emergencies_read        on public.emergencies;
  create policy emergencies_public_read on public.emergencies
    for select to anon using (status <> 'draft');
  create policy emergencies_read on public.emergencies
    for select to authenticated
    using (status <> 'draft' or (select private.is_staff()));

  -- emergency_phones: los activos para todos; el equipo de esa emergencia, todos.
  drop policy if exists emergency_phones_public_read on public.emergency_phones;
  drop policy if exists emergency_phones_read        on public.emergency_phones;
  create policy emergency_phones_public_read on public.emergency_phones
    for select to anon using (active);
  create policy emergency_phones_read on public.emergency_phones
    for select to authenticated
    using (active or private.can_edit(emergency_id));


  -- =========================================================================
  -- 2) Lo propio + lo que ve el equipo
  -- =========================================================================

  -- submissions: quien la mandó ve la suya; el equipo de esa emergencia, todas.
  drop policy if exists submissions_own_read   on public.submissions;
  drop policy if exists submissions_staff_read on public.submissions;
  drop policy if exists submissions_read       on public.submissions;
  create policy submissions_read on public.submissions
    for select to authenticated
    using (created_by = (select auth.uid()) or private.can_edit(emergency_id));

  -- volunteer_requests: quien se ofreció ve la suya; un admin de esa emergencia, todas.
  drop policy if exists volunteer_requests_own_read   on public.volunteer_requests;
  drop policy if exists volunteer_requests_admin_read on public.volunteer_requests;
  drop policy if exists volunteer_requests_read       on public.volunteer_requests;
  create policy volunteer_requests_read on public.volunteer_requests
    for select to authenticated
    using (user_id = (select auth.uid()) or private.can_delete(emergency_id));

  -- profiles: el propio y el equipo. Y, si existe 07_aportes.sql, el gestor ve el
  -- nombre de quien LE declaró un aporte a él — ver allí por qué, y por qué nada más.
  drop policy if exists profiles_self_read  on public.profiles;
  drop policy if exists profiles_staff_read on public.profiles;
  drop policy if exists profiles_donor_read on public.profiles;
  drop policy if exists profiles_read       on public.profiles;
  if to_regclass('public.donation_claims') is null then
    create policy profiles_read on public.profiles
      for select to authenticated
      using (user_id = (select auth.uid()) or (select private.is_staff()));
  else
    create policy profiles_read on public.profiles
      for select to authenticated
      using (
        user_id = (select auth.uid())
        or (select private.is_staff())
        or exists (
          select 1 from public.donation_claims d
          where d.user_id = profiles.user_id
            and private.can_manage_location(d.location_id)
        )
      );
  end if;


  -- =========================================================================
  -- 3) Los `for all` se parten en sus verbos
  --
  -- Un `for all` también es un SELECT, y se solapaba con la política de lectura, que ya
  -- decía lo mismo o más. Partido en INSERT, UPDATE y DELETE, escribe exactamente lo que
  -- escribía y deja de contar como lectura.
  -- =========================================================================

  -- staff_users: sólo un admin da de alta, cambia o quita a alguien del equipo.
  -- (Leer sigue en `staff_users_self_read`: la propia fila, o un admin todas.)
  drop policy if exists staff_users_admin_write  on public.staff_users;
  drop policy if exists staff_users_admin_insert on public.staff_users;
  drop policy if exists staff_users_admin_update on public.staff_users;
  drop policy if exists staff_users_admin_delete on public.staff_users;
  create policy staff_users_admin_insert on public.staff_users
    for insert to authenticated with check ((select private.is_admin()));
  create policy staff_users_admin_update on public.staff_users
    for update to authenticated
    using ((select private.is_admin())) with check ((select private.is_admin()));
  create policy staff_users_admin_delete on public.staff_users
    for delete to authenticated using ((select private.is_admin()));

  -- staff_emergencies: sólo un superadmin reparte a quién alcanza cada emergencia.
  -- (Leer sigue en `staff_emergencies_self_read`.)
  drop policy if exists staff_emergencies_super_write  on public.staff_emergencies;
  drop policy if exists staff_emergencies_super_insert on public.staff_emergencies;
  drop policy if exists staff_emergencies_super_update on public.staff_emergencies;
  drop policy if exists staff_emergencies_super_delete on public.staff_emergencies;
  create policy staff_emergencies_super_insert on public.staff_emergencies
    for insert to authenticated with check ((select private.is_superadmin()));
  create policy staff_emergencies_super_update on public.staff_emergencies
    for update to authenticated
    using ((select private.is_superadmin())) with check ((select private.is_superadmin()));
  create policy staff_emergencies_super_delete on public.staff_emergencies
    for delete to authenticated using ((select private.is_superadmin()));

  -- emergency_phones: el equipo de esa emergencia mantiene sus teléfonos.
  drop policy if exists emergency_phones_staff_write  on public.emergency_phones;
  drop policy if exists emergency_phones_staff_insert on public.emergency_phones;
  drop policy if exists emergency_phones_staff_update on public.emergency_phones;
  drop policy if exists emergency_phones_staff_delete on public.emergency_phones;
  create policy emergency_phones_staff_insert on public.emergency_phones
    for insert to authenticated with check (private.can_edit(emergency_id));
  create policy emergency_phones_staff_update on public.emergency_phones
    for update to authenticated
    using (private.can_edit(emergency_id)) with check (private.can_edit(emergency_id));
  create policy emergency_phones_staff_delete on public.emergency_phones
    for delete to authenticated using (private.can_edit(emergency_id));

  -- emergencies: crear y borrar una emergencia es de un superadmin. Cambiarla, de un
  -- superadmin o de un admin de ESA emergencia —el aviso y el modo mantenimiento—.
  --
  -- ⚠️ Lo de «sólo el aviso y el modo mantenimiento» lo dice el comentario de
  -- `emergencies_admin_notice` en 008, y NO lo impone nada: RLS decide qué FILAS, no qué
  -- columnas, y no hay trigger ni permiso por columna que lo frene. Hoy un admin puede
  -- cambiar cualquier campo de su emergencia. Esto no lo abre ni lo cierra; lo deja
  -- escrito donde se va a leer.
  drop policy if exists emergencies_super_write  on public.emergencies;
  drop policy if exists emergencies_admin_notice on public.emergencies;
  drop policy if exists emergencies_super_insert on public.emergencies;
  drop policy if exists emergencies_super_delete on public.emergencies;
  drop policy if exists emergencies_update       on public.emergencies;
  create policy emergencies_super_insert on public.emergencies
    for insert to authenticated with check ((select private.is_superadmin()));
  create policy emergencies_super_delete on public.emergencies
    for delete to authenticated using ((select private.is_superadmin()));
  create policy emergencies_update on public.emergencies
    for update to authenticated
    using (
      (select private.is_superadmin())
      or ((select private.is_admin()) and private.belongs_to(id))
    )
    with check (
      (select private.is_superadmin())
      or ((select private.is_admin()) and private.belongs_to(id))
    );


  -- =========================================================================
  -- 4) Lo de 05_iniciativas.sql: el gestor de un punto
  -- =========================================================================

  if to_regclass('public.center_managers') is not null then

    -- center_info: la escribe el equipo de esa emergencia, o quien gestiona ese punto.
    -- Las dos, INSERT incluido: el onboarding guarda con upsert, y un upsert exige la
    -- política de INSERT aunque la fila ya exista (ver 05_iniciativas.sql).
    drop policy if exists center_info_staff_insert   on public.center_info;
    drop policy if exists center_info_manager_insert on public.center_info;
    drop policy if exists center_info_insert         on public.center_info;
    create policy center_info_insert on public.center_info
      for insert to authenticated
      with check (
        private.manages_location(location_id)
        or private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
      );

    drop policy if exists center_info_staff_update   on public.center_info;
    drop policy if exists center_info_manager_update on public.center_info;
    drop policy if exists center_info_update         on public.center_info;
    create policy center_info_update on public.center_info
      for update to authenticated
      using (
        private.manages_location(location_id)
        or private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
      )
      with check (
        private.manages_location(location_id)
        or private.can_edit((select l.emergency_id from public.locations l where l.id = location_id))
      );

    -- center_managers: invitar y revocar es del equipo de esa emergencia.
    -- (Leer sigue en `center_managers_read`: lo propio, o el equipo.)
    drop policy if exists center_managers_staff_write  on public.center_managers;
    drop policy if exists center_managers_staff_insert on public.center_managers;
    drop policy if exists center_managers_staff_update on public.center_managers;
    drop policy if exists center_managers_staff_delete on public.center_managers;
    create policy center_managers_staff_insert on public.center_managers
      for insert to authenticated
      with check (private.can_edit((select emergency_id from public.locations where id = location_id)));
    create policy center_managers_staff_update on public.center_managers
      for update to authenticated
      using (private.can_edit((select emergency_id from public.locations where id = location_id)))
      with check (private.can_edit((select emergency_id from public.locations where id = location_id)));
    create policy center_managers_staff_delete on public.center_managers
      for delete to authenticated
      using (private.can_edit((select emergency_id from public.locations where id = location_id)));

  end if;

  -- campaigns, activities, initiative_posts: lo publicado de un punto activo para todos;
  -- quien gestiona ese punto, además, sus borradores.
  if to_regclass('public.campaigns') is not null then

    drop policy if exists campaigns_manager_read on public.campaigns;
    drop policy if exists campaigns_public_read  on public.campaigns;
    drop policy if exists campaigns_read         on public.campaigns;
    create policy campaigns_public_read on public.campaigns
      for select to anon
      using (
        status in ('active','reached','closed')
        and exists (select 1 from public.locations l where l.id = location_id and l.active)
      );
    create policy campaigns_read on public.campaigns
      for select to authenticated
      using (
        (
          status in ('active','reached','closed')
          and exists (select 1 from public.locations l where l.id = location_id and l.active)
        )
        or private.can_manage_location(location_id)
      );

    drop policy if exists activities_manager_read on public.activities;
    drop policy if exists activities_public_read  on public.activities;
    drop policy if exists activities_read         on public.activities;
    create policy activities_public_read on public.activities
      for select to anon
      using (
        status in ('scheduled','done','cancelled')
        and exists (select 1 from public.locations l where l.id = location_id and l.active)
      );
    create policy activities_read on public.activities
      for select to authenticated
      using (
        (
          status in ('scheduled','done','cancelled')
          and exists (select 1 from public.locations l where l.id = location_id and l.active)
        )
        or private.can_manage_location(location_id)
      );

    drop policy if exists initiative_posts_manager_read on public.initiative_posts;
    drop policy if exists initiative_posts_public_read  on public.initiative_posts;
    drop policy if exists initiative_posts_read         on public.initiative_posts;
    create policy initiative_posts_public_read on public.initiative_posts
      for select to anon
      using (
        status = 'published'
        and exists (select 1 from public.locations l where l.id = location_id and l.active)
      );
    create policy initiative_posts_read on public.initiative_posts
      for select to authenticated
      using (
        (
          status = 'published'
          and exists (select 1 from public.locations l where l.id = location_id and l.active)
        )
        or private.can_manage_location(location_id)
      );

  end if;

end
$politicas$;


-- ---------------------------------------------------------------------------
-- Verificación
--
--   db/03_verificacion.sql, consulta 14: tiene que dar 0 filas. Es la misma pregunta
--   que el aviso 0006 del linter.
--
--   Y la de verdad, en el navegador: el mapa sin sesión sigue enseñando campañas y
--   actividades; con la cuenta de gestor de las cuentas de prueba, su panel sigue
--   enseñando los borradores y guarda; con la del equipo, la cola de sugerencias.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 017_privado
-- ###########################################################################
-- Las funciones de alcance, fuera de la API. Copia literal de db/11_privado.sql, que
-- explica por qué. Si cambias uno, cambia el otro.
--
-- En una base nueva este bloque no mueve nada: `002_staff`, `008_tenancy` y
-- `012_iniciativas` ya las crean en `private`. Está para la base que corrió un 01 viejo
-- y ahora corre éste: ahí quedan copias en `public` de las que ya nadie depende, y este
-- bloque las encuentra y las borra.
-- ===========================================================================

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

do $privado$
declare
  -- Las ocho, con su firma.
  firmas constant text[] := array[
    'is_staff()', 'is_admin()', 'is_superadmin()',
    'belongs_to(uuid)', 'can_edit(uuid)', 'can_delete(uuid)',
    'manages_location(text)', 'can_manage_location(text)'
  ];
  -- Una llamada escrita `public.<una de las ocho>(`. `\m` para no pescar un nombre que
  -- sólo termine igual.
  llamada constant text :=
    '\mpublic\.(is_staff|is_admin|is_superadmin|belongs_to|can_edit|can_delete|manages_location|can_manage_location)\(';
  f       text;
  r       record;
  v_resto text;
begin

  -- -------------------------------------------------------------------------
  -- 1) Mover las que siguen en `public`.
  -- -------------------------------------------------------------------------
  foreach f in array firmas loop
    if to_regprocedure('public.' || f) is not null
       and to_regprocedure('private.' || f) is null then
      execute format('alter function public.%s set schema private', f);
    end if;
  end loop;

  -- -------------------------------------------------------------------------
  -- 2) Reescribir los cuerpos que las llaman por su nombre en `public`.
  --
  -- `create or replace` con la definición que da la base, cambiando sólo el esquema de
  -- esas llamadas. Conserva permisos, `security definer` y `search_path`.
  -- -------------------------------------------------------------------------
  for r in
    select p.oid
      from pg_proc p
     where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
       and p.prokind = 'f'
       and p.prosrc ~ llamada
  loop
    execute regexp_replace(pg_get_functiondef(r.oid), llamada, 'private.\1(', 'g');
  end loop;

  -- -------------------------------------------------------------------------
  -- 3) Si quedó una copia en `public` —una base que volvió a correr un archivo viejo
  --    después de mover éstas—, se borra.
  --
  -- Sin `cascade`, a propósito: si alguna política todavía apunta a la copia de
  -- `public`, Postgres se niega, dice cuál, y no se aplica nada. En ese caso vuelve a
  -- correr el archivo de esa política (ya escrito contra `private`) y después éste.
  -- -------------------------------------------------------------------------
  foreach f in array firmas loop
    if to_regprocedure('public.' || f) is not null
       and to_regprocedure('private.' || f) is not null then
      execute format('drop function public.%s', f);
    end if;
  end loop;

  -- -------------------------------------------------------------------------
  -- 4) Permisos: `authenticated` sí —las políticas las necesitan—, nadie más.
  -- -------------------------------------------------------------------------
  foreach f in array firmas loop
    if to_regprocedure('private.' || f) is not null then
      execute format('revoke all on function private.%s from public, anon', f);
      execute format('grant execute on function private.%s to authenticated', f);
    end if;
  end loop;

  -- -------------------------------------------------------------------------
  -- 5) Comprobarlo antes de dar nada por hecho. Cualquier fallo aquí deshace todo.
  -- -------------------------------------------------------------------------
  select string_agg(f2, ', ') into v_resto
    from unnest(firmas) as f2
   where to_regprocedure('public.' || f2) is not null;
  if v_resto is not null then
    raise exception 'Siguen en public: %', v_resto;
  end if;

  select string_agg(p.oid::regprocedure::text, ', ') into v_resto
    from pg_proc p
   where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
     and p.prosrc ~ llamada;
  if v_resto is not null then
    raise exception 'Siguen llamando a las de public: %', v_resto;
  end if;

end
$privado$;

-- Que la API se entere ya de que esos `/rpc` dejaron de existir.
notify pgrst, 'reload schema';


-- ---------------------------------------------------------------------------
-- Verificación
--
--   db/03_verificacion.sql, consultas 6, 12, 13 y 14.
--
--   En el linter de Supabase (Advisors → Security) queda UN 0029: `accept_center_invite`,
--   que la app llama a propósito para que un gestor reciba su punto.
--
--   Por la API, con la anon key, `POST /rest/v1/rpc/is_staff` tiene que dar 404 —antes
--   daba 401—. Y en el navegador, con las cuentas de prueba: el equipo sigue guardando
--   un punto y viendo la cola; el gestor, su panel y sus borradores.
-- ---------------------------------------------------------------------------


-- ###########################################################################
-- ### 018_horario
-- ###########################################################################
-- El horario de atención marcado día por día. Copia literal de db/12_horario.sql, que
-- explica la forma y por qué `schedule` (texto) se queda. Si cambias uno, cambia el otro.
-- ===========================================================================

alter table public.center_info
  add column if not exists hours jsonb;

alter table public.center_info drop constraint if exists center_info_hours_shape;
alter table public.center_info add constraint center_info_hours_shape
  check (
    hours is null
    or (jsonb_typeof(hours) = 'object' and jsonb_typeof(hours -> 'days') = 'object')
  );

comment on column public.center_info.hours is
  'Horario marcado: {"tz": zona IANA, "days": {"mon".."sun": [["HH:MM","HH:MM"], ...]}}. '
  'Un fin menor que el inicio cruza la medianoche; "24:00" es hasta medianoche.';

notify pgrst, 'reload schema';


-- ###########################################################################
-- ### 019_eventos
-- ###########################################################################
-- Apuntarse a un evento (`activity_attendees` + `activities.going_count`) y la imagen de
-- una campaña. Copia literal de db/13_eventos.sql, que explica cada pieza. Si cambias uno,
-- cambia el otro.
-- ===========================================================================

-- ── 1. Quién se apunta ─────────────────────────────────────────────────────

create table if not exists public.activity_attendees (
  activity_id uuid not null references public.activities(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  -- Copiado del evento por trigger, como `emergency_id` en las campañas: es lo que mira
  -- la política de lectura de la organización, y el navegador no tiene por qué mandarlo.
  location_id text references public.locations(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (activity_id, user_id)
);

create index if not exists activity_attendees_user_idx
  on public.activity_attendees (user_id, created_at desc);
create index if not exists activity_attendees_location_idx
  on public.activity_attendees (location_id);

alter table public.activity_attendees enable row level security;

create or replace function private.set_attendee_location()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  select a.location_id into new.location_id from public.activities a where a.id = new.activity_id;
  return new;
end;
$$;

drop trigger if exists trg_activity_attendees_location on public.activity_attendees;
create trigger trg_activity_attendees_location
  before insert on public.activity_attendees
  for each row execute function private.set_attendee_location();

-- Apuntarse: en tu nombre, y sólo a un evento publicado que todavía no terminó. Un evento
-- de la semana pasada no se llena de apuntados a destiempo.
drop policy if exists activity_attendees_insert on public.activity_attendees;
create policy activity_attendees_insert on public.activity_attendees
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.activities a
      join public.locations l on l.id = a.location_id
      where a.id = activity_id
        and a.status = 'scheduled'
        and l.active
        and coalesce(a.ends_at, a.starts_at + interval '12 hours') > now()
    )
  );

-- Leer: lo tuyo, y la organización (o el equipo) de ese punto.
drop policy if exists activity_attendees_read on public.activity_attendees;
create policy activity_attendees_read on public.activity_attendees
  for select to authenticated
  using (user_id = (select auth.uid()) or private.can_manage_location(location_id));

-- Borrarse: sólo uno mismo. La organización no echa a nadie de la lista.
drop policy if exists activity_attendees_delete on public.activity_attendees;
create policy activity_attendees_delete on public.activity_attendees
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- ── 2. Cuántos van ─────────────────────────────────────────────────────────

alter table public.activities
  add column if not exists going_count integer not null default 0;

-- `security definer` porque quien se apunta no puede escribir en `activities` —y no debe—.
create or replace function private.count_attendees()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_activity uuid := coalesce(new.activity_id, old.activity_id);
begin
  update public.activities
     set going_count = (select count(*) from public.activity_attendees where activity_id = v_activity)
   where id = v_activity;
  return null;
end;
$$;

drop trigger if exists trg_activity_attendees_count on public.activity_attendees;
create trigger trg_activity_attendees_count
  after insert or delete on public.activity_attendees
  for each row execute function private.count_attendees();

-- ── 3. El nombre de quien se apuntó, para la organización ──────────────────

drop policy if exists profiles_attendee_read on public.profiles;
create policy profiles_attendee_read on public.profiles
  for select to authenticated
  using (
    exists (
      select 1 from public.activity_attendees x
      where x.user_id = profiles.user_id
        and private.can_manage_location(x.location_id)
    )
  );

-- ── 4. La imagen de una campaña ────────────────────────────────────────────

alter table public.campaigns
  add column if not exists image_url text;

notify pgrst, 'reload schema';


-- ###########################################################################
-- ### 020_voluntariado
-- ###########################################################################
-- El perfil de voluntario (oficios, disponibilidad), lo que le falta a un evento y la
-- asistencia que confirma la organización. Copia literal de db/16_voluntariado.sql, que
-- explica cada pieza. Si cambias uno, cambia el otro.
-- ===========================================================================

-- ── 1. El perfil de voluntario ─────────────────────────────────────────────

-- El catálogo vive en la app (`src/domain/volunteer.ts`) y aquí sólo se acota el tamaño:
-- añadir un oficio no debería pedir una migración, y un valor que la app no conoce
-- simplemente no se pinta.
alter table public.profiles
  add column if not exists skills text[] not null default '{}',
  add column if not exists availability text[] not null default '{}';

alter table public.profiles drop constraint if exists profiles_skills_size;
alter table public.profiles add constraint profiles_skills_size
  check (cardinality(skills) <= 16 and cardinality(availability) <= 8);

-- ── 2. Lo que le falta a un evento ─────────────────────────────────────────

alter table public.activities
  add column if not exists needs text[] not null default '{}',
  add column if not exists skills text[] not null default '{}';

-- `needs` es un conjunto cerrado —son las cuatro formas de ayudar que la plataforma sabe
-- enseñar—, así que ése sí se valida entero.
alter table public.activities drop constraint if exists activities_needs_known;
alter table public.activities add constraint activities_needs_known
  check (
    needs <@ array['hands', 'skills', 'in_kind', 'spread']::text[]
    and cardinality(skills) <= 16
  );

-- Los eventos de antes: «necesita voluntarios» era pedir manos.
update public.activities
   set needs = array['hands']
 where needs_volunteers and cardinality(needs) = 0;

-- ── 3. Quién vino ──────────────────────────────────────────────────────────

alter table public.activity_attendees
  add column if not exists attended_at timestamptz,
  add column if not exists attended_by uuid references auth.users(id) on delete set null;

-- Sin política de UPDATE a propósito: la única forma de marcar una asistencia es la
-- función de abajo, que comprueba quién la marca, sobre qué evento y cuándo.

-- Borrarse: sólo uno mismo, y sólo mientras no esté confirmado. Una asistencia comprobada
-- ya es historia de la organización; la experiencia que dio no se devuelve, y la fila
-- que la justifica tampoco debería desaparecer.
drop policy if exists activity_attendees_delete on public.activity_attendees;
create policy activity_attendees_delete on public.activity_attendees
  for delete to authenticated
  using (user_id = (select auth.uid()) and attended_at is null);

/**
 * La organización dice quién vino. Devuelve cuántas asistencias quedaron marcadas.
 *
 * Sólo quien gestiona el punto, sólo sobre un evento que ya empezó y que no terminó hace
 * más de 30 días (confirmar al día siguiente es lo normal; confirmar en diciembre lo de
 * marzo ya no se puede comprobar), y nunca a uno mismo. Lo ya confirmado no se toca.
 */
create or replace function public.confirm_attendance(p_activity uuid, p_users uuid[])
returns int
language plpgsql
security definer
set search_path = public
as $conf$
declare
  v_me    uuid := auth.uid();
  v_loc   text;
  v_start timestamptz;
  v_end   timestamptz;
  v_n     int;
begin
  if v_me is null then
    raise exception 'Hace falta una sesión.';
  end if;

  select a.location_id, a.starts_at, coalesce(a.ends_at, a.starts_at + interval '12 hours')
    into v_loc, v_start, v_end
    from public.activities a
   where a.id = p_activity;

  if v_loc is null or not private.can_manage_location(v_loc) then
    raise exception 'Ese evento no es tuyo.' using errcode = '42501';
  end if;
  if v_start > now() then
    raise exception 'El evento todavía no empezó.';
  end if;
  if v_end < now() - interval '30 days' then
    raise exception 'Ese evento terminó hace más de 30 días.';
  end if;

  update public.activity_attendees
     set attended_at = now(),
         attended_by = v_me
   where activity_id = p_activity
     and user_id = any(p_users)
     and user_id <> v_me
     and attended_at is null;
  get diagnostics v_n = row_count;
  return v_n;
end
$conf$;

revoke all on function public.confirm_attendance(uuid, uuid[]) from public, anon;
grant execute on function public.confirm_attendance(uuid, uuid[]) to authenticated;

-- La experiencia, cuando la organización confirma. Mismo patrón que
-- `reward_confirmed_donation`: cuelga del hecho y no de la pantalla, y el valor sale de
-- `contribution_points`. El índice de una-vez-al-día sigue mandando: dos eventos del mismo
-- punto el mismo día suman una vez.
create or replace function public.reward_attendance()
returns trigger
language plpgsql
security definer
set search_path = public
as $reward$
begin
  if new.attended_at is not null and old.attended_at is null then
    insert into public.contributions (user_id, kind, location_id, points, emergency_id)
    values (
      new.user_id, 'volunteer', new.location_id,
      public.contribution_points('volunteer'),
      (select emergency_id from public.locations where id = new.location_id)
    )
    on conflict do nothing;
  end if;
  return new;
end
$reward$;

drop trigger if exists trg_activity_attendees_reward on public.activity_attendees;
create trigger trg_activity_attendees_reward
  after update of attended_at on public.activity_attendees
  for each row execute function public.reward_attendance();

notify pgrst, 'reload schema';


-- ###########################################################################
-- ### 021_disponible
-- ###########################################################################
-- Lo que un punto TIENE para entregar, con la fecha en que se confirmó. Copia literal de
-- db/17_disponible.sql, que explica por qué la fecha la pone la base. Si cambias uno,
-- cambia el otro.
-- ===========================================================================

alter table public.center_info
  add column if not exists offers text[] not null default '{}',
  add column if not exists offers_confirmed_at timestamptz;

-- Sólo el tamaño. Es una lista de chips, no un inventario.
alter table public.center_info drop constraint if exists center_info_offers_size;
alter table public.center_info add constraint center_info_offers_size
  check (cardinality(offers) <= 40);

create or replace function public.stamp_offers_confirmed()
returns trigger
language plpgsql
set search_path = public
as $offers$
begin
  if cardinality(new.offers) = 0 then
    -- Sin nada que entregar no hay nada que confirmar.
    new.offers_confirmed_at := null;
  elsif tg_op = 'INSERT'
     or new.offers is distinct from old.offers
     or new.offers_confirmed_at is distinct from old.offers_confirmed_at then
    new.offers_confirmed_at := now();
  end if;
  return new;
end
$offers$;

drop trigger if exists trg_center_info_offers on public.center_info;
create trigger trg_center_info_offers
  before insert or update on public.center_info
  for each row execute function public.stamp_offers_confirmed();

comment on column public.center_info.offers is
  'Lo que el punto entrega a quien lo necesita. Texto libre. No confundir con `receives`, '
  'que es lo que acepta como donativo.';
comment on column public.center_info.offers_confirmed_at is
  'Última vez que alguien confirmó `offers`. La sella el trigger `trg_center_info_offers`; '
  'el valor que mande el cliente se ignora.';

notify pgrst, 'reload schema';


-- ###########################################################################
-- ### 022_avatar
-- ###########################################################################
-- El avatar de cada persona: un animal de la fauna del país, como ids de catálogo. Copia
-- literal de db/18_avatar.sql, que explica por qué sólo lo escribe el servidor. Si cambias
-- uno, cambia el otro.
-- ===========================================================================

alter table public.profiles
  add column if not exists avatar jsonb;

-- Un objeto, y pequeño: son seis identificadores, no un dibujo.
alter table public.profiles drop constraint if exists profiles_avatar_shape;
alter table public.profiles add constraint profiles_avatar_shape
  check (avatar is null or (jsonb_typeof(avatar) = 'object' and pg_column_size(avatar) <= 1024));

create or replace function public.guard_profile_avatar()
returns trigger
language plpgsql
set search_path = public
as $avatar$
begin
  if (tg_op = 'INSERT' and new.avatar is not null)
     or (tg_op = 'UPDATE' and new.avatar is distinct from old.avatar) then
    -- El rol de servicio (las rutas del servidor) y quien corre SQL a mano en el editor.
    if coalesce(auth.role(), '') <> 'service_role'
       and current_user not in ('postgres', 'supabase_admin', 'service_role') then
      raise exception 'avatar_server_only'
        using errcode = '42501',
              hint = 'El avatar se guarda por /api/account/avatar, que comprueba el nivel.';
    end if;
  end if;
  return new;
end
$avatar$;

drop trigger if exists trg_profiles_avatar_guard on public.profiles;
create trigger trg_profiles_avatar_guard
  before insert or update on public.profiles
  for each row execute function public.guard_profile_avatar();

comment on column public.profiles.avatar is
  'El avatar: especie, hábitat y una pieza por zona, como ids del catálogo de '
  'src/domain/avatar.ts. Sólo lo escribe el servidor (trigger trg_profiles_avatar_guard).';

notify pgrst, 'reload schema';

-- ###########################################################################
-- ### 023_seguir_y_verificada
-- ###########################################################################
-- Seguir organizaciones (`center_follows` + `center_stats`), el sello «Verificada» con
-- vigencia (`center_info.verified_at`), `reverify_location()` y `admin_metrics()`. Copia
-- literal de db/19_seguir_y_verificada.sql, que explica cada pieza. Si cambias uno,
-- cambia el otro.
-- ===========================================================================

-- ── 1. Columnas en center_info ─────────────────────────────────────────────

alter table public.center_info
  add column if not exists verified_at     timestamptz,
  add column if not exists verified_by     uuid references auth.users(id) on delete set null;

comment on column public.center_info.verified_at is
  'Última verificación de la organización por el equipo. El sello vale 90 días '
  '(src/domain/verification.ts). Sólo lo escribe el servidor: trg_center_info_guard.';

-- El sello es del servidor. Quien escribe con su sesión (un gestor con su
-- upsert, o el equipo desde el formulario del punto) los deja como estaban: no hay error,
-- porque el formulario no los manda, y si alguien los manda a mano no consigue nada.
create or replace function private.guard_center_info()
returns trigger
language plpgsql
set search_path = public
as $guard$
begin
  if coalesce(auth.role(), '') = 'service_role'
     or current_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.verified_at := null;
    new.verified_by := null;
  else
    new.verified_at := old.verified_at;
    new.verified_by := old.verified_by;
  end if;
  return new;
end
$guard$;

drop trigger if exists trg_center_info_guard on public.center_info;
create trigger trg_center_info_guard
  before insert or update on public.center_info
  for each row execute function private.guard_center_info();

-- ── 2. El sello sigue a los gestores ───────────────────────────────────────

create or replace function private.verify_on_manager()
returns trigger
language plpgsql
security definer
set search_path = public
as $vm$
begin
  if tg_op = 'INSERT' then
    insert into public.center_info (location_id, verified_at, verified_by)
    values (new.location_id, now(), new.invited_by)
    on conflict (location_id) do update
      set verified_at = now(), verified_by = excluded.verified_by;
    return null;
  end if;

  -- DELETE: sin nadie que hable por el punto, ya no hay organización que verificar.
  if not exists (select 1 from public.center_managers where location_id = old.location_id) then
    update public.center_info
       set verified_at = null, verified_by = null
     where location_id = old.location_id;
  end if;
  return null;
end
$vm$;

drop trigger if exists trg_center_managers_verify on public.center_managers;
create trigger trg_center_managers_verify
  after insert or delete on public.center_managers
  for each row execute function private.verify_on_manager();

-- Las organizaciones que YA tienen gestor pasaron por esa aprobación. Se sellan con la
-- fecha del último gestor aprobado y no con hoy: así la cola de re-verificación sabe
-- cuánto tiempo lleva cada una sin revisarse de verdad.
update public.center_info ci
   set verified_at = m.last_at
  from (
    select location_id, max(created_at) as last_at
    from public.center_managers
    group by location_id
  ) m
 where ci.location_id = m.location_id
   and ci.verified_at is null;

-- ── 3. Seguir ──────────────────────────────────────────────────────────────

create table if not exists public.center_follows (
  user_id     uuid not null references auth.users(id) on delete cascade,
  location_id text not null references public.locations(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, location_id)
);

create index if not exists center_follows_location_idx on public.center_follows (location_id);

alter table public.center_follows enable row level security;

drop policy if exists center_follows_read on public.center_follows;
create policy center_follows_read on public.center_follows
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists center_follows_insert on public.center_follows;
create policy center_follows_insert on public.center_follows
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.locations l where l.id = location_id and l.active)
  );

drop policy if exists center_follows_delete on public.center_follows;
create policy center_follows_delete on public.center_follows
  for delete to authenticated
  using (user_id = (select auth.uid()));

create table if not exists public.center_stats (
  location_id     text primary key references public.locations(id) on delete cascade,
  followers_count integer not null default 0
);

alter table public.center_stats enable row level security;

-- Público en lectura, como center_info. Nadie lo escribe salvo el trigger de abajo.
drop policy if exists center_stats_public_read on public.center_stats;
create policy center_stats_public_read on public.center_stats
  for select to anon, authenticated using (true);

create or replace function private.count_followers()
returns trigger
language plpgsql
security definer
set search_path = public
as $cf$
declare
  v_loc text := coalesce(new.location_id, old.location_id);
begin
  insert into public.center_stats (location_id, followers_count)
  values (v_loc, (select count(*) from public.center_follows where location_id = v_loc))
  on conflict (location_id) do update
    set followers_count = excluded.followers_count;
  return null;
end
$cf$;

drop trigger if exists trg_center_follows_count on public.center_follows;
create trigger trg_center_follows_count
  after insert or delete on public.center_follows
  for each row execute function private.count_followers();

-- ── 4. «Verificado hoy» ────────────────────────────────────────────────────

create or replace function public.reverify_location(p_location text)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $rv$
declare
  v_now timestamptz := now();
  v_managed boolean;
begin
  if not private.can_edit((select emergency_id from public.locations where id = p_location)) then
    raise exception 'not_allowed' using errcode = '42501';
  end if;

  v_managed := exists (select 1 from public.center_managers where location_id = p_location);

  insert into public.center_info (location_id, last_confirmed_at, verified_at, verified_by)
  values (p_location, v_now,
          case when v_managed then v_now end,
          case when v_managed then auth.uid() end)
  on conflict (location_id) do update
    set last_confirmed_at = v_now,
        verified_at = case when v_managed then v_now else public.center_info.verified_at end,
        verified_by = case when v_managed then auth.uid() else public.center_info.verified_by end;

  return v_now;
end
$rv$;

revoke all on function public.reverify_location(text) from public, anon;
grant execute on function public.reverify_location(text) to authenticated;

-- ── 5. Tablero del admin ───────────────────────────────────────────────────
--
-- `p_stale_days` viene de la configuración del país (`map.staleAfterDays`): la misma regla
-- con la que el mapa marca un dato como viejo. Todo es conteo; ninguna fila de persona sale
-- de aquí.

create or replace function public.admin_metrics(p_stale_days integer default 21)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $am$
declare
  v_since timestamptz := now() - interval '30 days';
  v_out jsonb;
begin
  if not private.is_staff() then
    raise exception 'not_allowed' using errcode = '42501';
  end if;

  with
  pts as (
    select l.id, ci.last_confirmed_at, ci.updated_at, ci.verified_at,
           exists (select 1 from public.center_managers m where m.location_id = l.id) as managed
    from public.locations l
    left join public.center_info ci on ci.location_id = l.id
    where l.active
  ),
  rep as (
    select status, created_at, reviewed_at from public.point_reports
  ),
  sub as (
    select status, created_at, reviewed_at from public.submissions
  ),
  rep_done as (
    select extract(epoch from reviewed_at - created_at) / 3600 as h
    from rep where reviewed_at is not null and reviewed_at >= v_since
  ),
  sub_done as (
    select extract(epoch from reviewed_at - created_at) / 3600 as h
    from sub where reviewed_at is not null and reviewed_at >= v_since
  ),
  weeks as (
    select generate_series(date_trunc('week', now()) - interval '7 weeks',
                           date_trunc('week', now()), interval '1 week') as wk
  )
  select jsonb_build_object(
    'points', jsonb_build_object(
      'active',   (select count(*) from pts),
      'stale',    (select count(*) from pts
                    where coalesce(last_confirmed_at, updated_at) is null
                       or coalesce(last_confirmed_at, updated_at) < now() - make_interval(days => p_stale_days)),
      'confirmed30', (select count(*) from pts where last_confirmed_at >= v_since)
    ),
    'orgs', jsonb_build_object(
      'managed',  (select count(*) from pts where managed),
      'verified', (select count(*) from pts where managed and verified_at >= now() - interval '90 days'),
      'expiring', (select count(*) from pts where managed
                     and verified_at <  now() - interval '75 days'
                     and verified_at >= now() - interval '90 days'),
      'expired',  (select count(*) from pts where managed
                     and (verified_at is null or verified_at < now() - interval '90 days'))
    ),
    'people', jsonb_build_object(
      'accounts',   (select count(*) from public.profiles),
      'new30',      (select count(*) from public.profiles where created_at >= v_since),
      'volunteers', (select count(*) from public.profiles where cardinality(skills) > 0),
      'active30',   (select count(distinct user_id) from public.contributions where created_at >= v_since),
      'follows',    (select count(*) from public.center_follows),
      'follows30',  (select count(*) from public.center_follows where created_at >= v_since)
    ),
    'activity', jsonb_build_object(
      'campaigns',  (select count(*) from public.campaigns where status = 'active'),
      'posts30',    (select count(*) from public.initiative_posts where created_at >= v_since),
      'events',     (select count(*) from public.activities
                      where status = 'scheduled' and starts_at >= now()),
      'going',      (select coalesce(sum(going_count), 0) from public.activities
                      where status = 'scheduled' and starts_at >= now()),
      'attended30', (select count(*) from public.contributions
                      where kind = 'volunteer' and created_at >= v_since),
      'donations30',(select count(*) from public.donation_claims
                      where status = 'confirmed' and reviewed_at >= v_since),
      'checkins30', (select count(*) from public.contributions
                      where kind = 'checkin' and created_at >= v_since)
    ),
    'queues', jsonb_build_object(
      'reports_pending',      (select count(*) from rep where status = 'pending'),
      'reports_oldest_h',     (select round(extract(epoch from now() - min(created_at)) / 3600)
                                 from rep where status = 'pending'),
      'reports_median_h',     (select round(percentile_cont(0.5) within group (order by h)::numeric, 1) from rep_done),
      'reports_within36',     (select count(*) filter (where h <= 36) from rep_done),
      'reports_done30',       (select count(*) from rep_done),
      'subs_pending',         (select count(*) from sub where status = 'pending'),
      'subs_oldest_h',        (select round(extract(epoch from now() - min(created_at)) / 3600)
                                 from sub where status = 'pending'),
      'subs_median_h',        (select round(percentile_cont(0.5) within group (order by h)::numeric, 1) from sub_done),
      'subs_within36',        (select count(*) filter (where h <= 36) from sub_done),
      'subs_done30',          (select count(*) from sub_done),
      'manage_pending',       (select count(*) from public.manage_requests where status = 'pending')
    ),
    'weekly', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'week', to_char(w.wk, 'YYYY-MM-DD'),
        'accounts', (select count(*) from public.profiles p
                      where p.created_at >= w.wk and p.created_at < w.wk + interval '1 week'),
        'actions',  (select count(*) from public.contributions c
                      where c.created_at >= w.wk and c.created_at < w.wk + interval '1 week')
      ) order by w.wk), '[]'::jsonb)
      from weeks w
    )
  ) into v_out;

  return v_out;
end
$am$;

revoke all on function public.admin_metrics(integer) from public, anon;
grant execute on function public.admin_metrics(integer) to authenticated;

notify pgrst, 'reload schema';

-- ###########################################################################
-- ### 024_sugerencias_con_puntos
-- ###########################################################################
-- El autor de una sugerencia lo pone la sesión (`created_by := auth.uid()`), y al aprobarse
-- suma `contribution_points('suggestion')` a quien la mandó. Copia literal de
-- db/20_sugerencias_con_puntos.sql.

alter table public.submissions
  add column if not exists location_id text references public.locations(id) on delete set null;

-- ── 1. El autor lo decide la sesión, no el cuerpo de la petición ──────────────

create or replace function private.stamp_submission_author()
returns trigger
language plpgsql
set search_path = public
as $stamp$
begin
  new.created_by := auth.uid();
  -- El punto publicado lo fija el equipo al aprobar, nunca quien sugiere.
  new.location_id := null;
  return new;
end
$stamp$;

drop trigger if exists trg_submissions_author on public.submissions;
create trigger trg_submissions_author before insert on public.submissions
  for each row execute function private.stamp_submission_author();

-- ── 2. Los puntos, al aprobarse ───────────────────────────────────────────

create or replace function public.reward_approved_submission()
returns trigger
language plpgsql
security definer
set search_path = public
as $reward$
begin
  if new.status = 'approved'
     and old.status is distinct from 'approved'
     and new.created_by is not null
     -- Nadie se aprueba a sí mismo los puntos.
     and new.created_by is distinct from auth.uid()
  then
    insert into public.contributions (user_id, kind, location_id, points, emergency_id)
    values (
      new.created_by, 'suggestion', new.location_id,
      public.contribution_points('suggestion'), new.emergency_id
    )
    on conflict do nothing;
  end if;
  return new;
end
$reward$;

revoke all on function public.reward_approved_submission() from public, anon, authenticated;

drop trigger if exists trg_submissions_reward on public.submissions;
create trigger trg_submissions_reward after update on public.submissions
  for each row execute function public.reward_approved_submission();

notify pgrst, 'reload schema';

-- ###########################################################################
-- ### 025_helpmaps_oficial
-- ###########################################################################
-- El perfil de HelpMaps es un punto `digital` marcado `official` (uno por base, sólo un
-- admin lo marca) desde el que el equipo publica para todo el país. Copia literal de
-- db/21_helpmaps_oficial.sql.

alter table public.locations
  add column if not exists official boolean not null default false;

create unique index if not exists locations_one_official
  on public.locations ((true)) where official;

-- ── Sólo un admin decide qué punto es la voz de HelpMaps ─────────────────────

create or replace function private.guard_official()
returns trigger
language plpgsql
set search_path = public
as $guard$
begin
  if (tg_op = 'INSERT' and new.official)
     or (tg_op = 'UPDATE' and new.official is distinct from old.official) then
    if not private.is_admin() then
      raise exception 'Sólo un admin puede marcar el perfil oficial' using errcode = '42501';
    end if;
  end if;
  return new;
end
$guard$;

drop trigger if exists trg_locations_official on public.locations;
create trigger trg_locations_official before insert or update on public.locations
  for each row execute function private.guard_official();

-- ── Crear el perfil (o devolver el que ya hay) ────────────────────────────

create or replace function public.ensure_official_location(p_name text)
returns text
language plpgsql
security definer
set search_path = public
as $ensure$
declare
  v_id text;
begin
  if not private.is_admin() then
    raise exception 'Sólo un admin puede crear el perfil oficial' using errcode = '42501';
  end if;

  select id into v_id from public.locations where official limit 1;
  if v_id is not null then
    return v_id;
  end if;

  v_id := 'helpmaps-oficial';
  insert into public.locations (id, name, type, active, official)
  values (v_id, coalesce(nullif(btrim(p_name), ''), 'HelpMaps'), 'digital', true, true)
  on conflict (id) do update set official = true, active = true;

  -- `onboarded_at` ya puesto: el equipo entra directo al editor del perfil, sin el
  -- recorrido de bienvenida pensado para una organización que llega por primera vez.
  insert into public.center_info (location_id, status, onboarded_at)
  values (v_id, 'abierto', now())
  on conflict (location_id) do update
    set onboarded_at = coalesce(public.center_info.onboarded_at, now());

  return v_id;
end
$ensure$;

revoke all on function public.ensure_official_location(text) from public, anon;
grant execute on function public.ensure_official_location(text) to authenticated;

notify pgrst, 'reload schema';

-- ###########################################################################
-- ### 026_bienvenida
-- ###########################################################################
-- Al aprobarse un registro de `/organizaciones`, el perfil oficial publica una bienvenida
-- (`kind = bienvenida`, `featured_location_id` = la organización). Copia literal de
-- db/22_bienvenida.sql.

alter table public.initiative_posts
  add column if not exists featured_location_id text
    references public.locations(id) on delete cascade;

create index if not exists initiative_posts_featured_idx
  on public.initiative_posts (featured_location_id) where featured_location_id is not null;

alter table public.initiative_posts drop constraint if exists initiative_posts_kind_check;
alter table public.initiative_posts add constraint initiative_posts_kind_check
  check (kind in ('avance','entrega','necesidad','bienvenida'));

create or replace function public.welcome_approved_org()
returns trigger
language plpgsql
security definer
set search_path = public
as $welcome$
declare
  v_official text;
  v_name     text;
begin
  if new.status <> 'approved'
     or old.status is not distinct from 'approved'
     or new.location_id is null
     or coalesce(new.payload->>'org', '') <> 'true' then
    return new;
  end if;

  select id into v_official from public.locations where official and active limit 1;
  if v_official is null or v_official = new.location_id then
    return new;
  end if;

  if exists (
    select 1 from public.initiative_posts
     where location_id = v_official and featured_location_id = new.location_id
  ) then
    return new;
  end if;

  select name into v_name from public.locations where id = new.location_id;
  if v_name is null then
    return new;
  end if;

  insert into public.initiative_posts (location_id, kind, body, featured_location_id, status)
  values (
    v_official,
    'bienvenida',
    left(v_name, 200) || ' ya está en HelpMaps. Síguela para enterarte de sus campañas y jornadas.',
    new.location_id,
    'published'
  );
  return new;
end
$welcome$;

drop trigger if exists trg_submissions_welcome on public.submissions;
create trigger trg_submissions_welcome after update on public.submissions
  for each row execute function public.welcome_approved_org();

notify pgrst, 'reload schema';

-- ###########################################################################
-- ### 027_seguidores_avatar
-- ###########################################################################
-- Los avatares (sólo el dibujo, sin nombre ni id) de quienes siguen a una organización,
-- para el perfil. Copia literal de db/24_seguidores_avatar.sql.

create or replace function public.follower_avatars(p_location text, p_limit integer default 5)
returns jsonb
language sql
stable
security definer
set search_path = public
as $fa$
  select coalesce(jsonb_agg(a.avatar), '[]'::jsonb)
  from (
    select p.avatar
    from public.center_follows f
    join public.profiles p on p.user_id = f.user_id
    where f.location_id = p_location
      and p.avatar is not null
    order by f.created_at desc
    limit least(greatest(coalesce(p_limit, 5), 1), 8)
  ) a;
$fa$;

revoke all on function public.follower_avatars(text, integer) from public;
grant execute on function public.follower_avatars(text, integer) to anon, authenticated;

notify pgrst, 'reload schema';
