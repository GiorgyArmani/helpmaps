-- HelpMaps Venezuela · termina el terremoto y anuncia el incendio (2026-12-22).
-- Corre ANTES db/25_emergencias_simultaneas.sql. Se corre UNA vez: si `events` ya tiene
-- algo, no lo toca.
--
-- `status = 'active'` publica el DESPLIEGUE (marca, estados, zonas), que es lo que
-- producción ya enseña hoy forzándolo con HELPMAPS_EMERGENCY. No anuncia nada: eso sólo lo
-- hace `events`. Con la fila activa, esa variable sobra en Vercel y hay que borrarla.

update public.emergencies
   set status = 'active',
       notice = null,   -- era el aviso del sismo M4,3 del 10 de diciembre
       events = '[
         {"id": "incendio-merida-tachira", "name": "Incendio en Mérida y Táchira",
          "hazard": "fire", "regions": ["merida", "tachira"],
          "message": "El incendio en Mérida se expande hacia Táchira.", "active": true},
         {"id": "terremoto-2026", "name": "Terremoto de Venezuela 2026",
          "hazard": "earthquake", "regions": ["la_guaira", "distrito_capital"],
          "active": false}
       ]'::jsonb
 where slug = 've-terremoto-2026'
   and events = '[]'::jsonb;
