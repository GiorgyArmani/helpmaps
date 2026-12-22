-- ===========================================================================
-- HelpMaps · VARIAS EMERGENCIAS A LA VEZ. Corre esto después de 14_area.sql.
-- ===========================================================================
--
-- La fila de `emergencies` es el DESPLIEGUE de un país: dominio, marca, regiones y los
-- puntos que cuelgan de ella. Hasta ahora su `name` era además EL evento anunciado, así que
-- sólo cabía uno y quitarlo obligaba a apagar el país. `events` separa las dos cosas:
--
--   [{ "id": "incendio-merida", "name": "Incendio en Mérida", "hazard": "fire",
--      "regions": ["merida", "tachira"],   -- vacío = todo el país
--      "message": "…",                      -- opcional
--      "active": true }]                    -- false = terminó, no se anuncia
--
-- El orden es la prioridad. Se edita en Panel del equipo → Emergencias, y la escriben los
-- mismos que ya podían escribir la fila (`emergencies_update`): no hay políticas nuevas.
--
-- Idempotente. Sin correrla el sitio funciona igual y no anuncia ninguna emergencia.
-- ===========================================================================

alter table public.emergencies
  add column if not exists events jsonb not null default '[]'::jsonb;

comment on column public.emergencies.events is
  'Emergencias en curso y terminadas, por prioridad: '
  '[{id,name,hazard,regions:[código],message?,active}]. La edita el equipo desde el panel.';

-- Verificación:
--   select slug, status, e->>'name' as emergencia, e->>'active' as activa
--     from public.emergencies, jsonb_array_elements(events) e;
