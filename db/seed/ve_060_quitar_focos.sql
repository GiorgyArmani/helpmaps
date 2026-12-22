-- HelpMaps Venezuela · quita la capa «Focos de calor» del mapa.
--
-- Eran cientos de puntos en todo el país, casi todos quemas agrícolas o mechurrios: tapaban
-- los lugares de ayuda y no le decían a nadie qué hacer. Se puede correr varias veces.

update public.emergencies
   set layers = coalesce((
         select jsonb_agg(l) from jsonb_array_elements(layers) as l where l->>'id' <> 'focos-satelite'
       ), '[]'::jsonb)
 where layers @> '[{"id": "focos-satelite"}]'::jsonb;

-- Comprobación: tiene que decir 0 capas.
select slug, jsonb_array_length(layers) as capas from public.emergencies;
