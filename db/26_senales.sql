-- ===========================================================================
-- HelpMaps · SEÑALES. Corre esto después de 25_emergencias_simultaneas.sql.
-- ===========================================================================
--
-- Un hecho verificable que salió publicado: qué pasó, en qué estado, cuándo y con qué
-- enlace. Las escribe sola la corrida diaria (`src/lib/news/regenerate.ts`) y se leen en
-- /situacion y /situacion/<estado>.
--
-- Lectura pública. Escritura: ninguna política, igual que `news_bulletins`: sólo la ruta de
-- generación, con la clave de servicio.
--
-- Idempotente. Sin correrla, el boletín sale igual y las páginas muestran sólo los lugares.
-- ===========================================================================

create table if not exists public.signals (
  id            uuid primary key default gen_random_uuid(),
  emergency_id  uuid not null references public.emergencies(id) on delete cascade,
  -- La misma nota no se guarda dos veces: enlace, tema y estado.
  key           text not null,
  topic         text not null check (topic in ('emergency','services','health','food','mobility','help')),
  -- Código de estado. Null = todo el país, o la fuente no lo dice.
  region        text,
  title         text not null,
  quote         text not null,
  source_url    text not null,
  source_name   text not null,
  published_at  timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  unique (emergency_id, key)
);

create index if not exists signals_recent_idx
  on public.signals (emergency_id, published_at desc);

alter table public.signals enable row level security;

drop policy if exists signals_public_read on public.signals;
create policy signals_public_read on public.signals
  for select to anon, authenticated using (true);

-- Para quitar una señal equivocada:
--   delete from public.signals where id = '…';

-- Verificación:
--   select topic, region, count(*), max(published_at) from public.signals group by 1, 2 order by 3 desc;
