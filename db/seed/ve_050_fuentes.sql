-- HelpMaps Venezuela · fuentes con texto completo para detectar puntos y actividades.
--
-- Se puede correr varias veces: sólo agrega las que falten, por `id`. Las búsquedas de cada
-- emergencia activa NO van aquí: la app las arma sola (src/domain/scout.ts).
--
-- Un canal público de Telegram se agrega igual que un medio, con https://t.me/s/<canal>.

update public.emergencies e
   set news = jsonb_set(
         e.news, '{feeds}',
         coalesce(e.news->'feeds', '[]'::jsonb) || (
           select coalesce(jsonb_agg(n.feed), '[]'::jsonb)
             from jsonb_array_elements('[
               {"id": "elpitazo", "name": "El Pitazo", "url": "https://elpitazo.net/feed/"},
               {"id": "laprensalara", "name": "La Prensa de Lara", "url": "https://laprensadelara.com/feed"},
               {"id": "talcual", "name": "TalCual", "url": "https://talcualdigital.com/feed/"},
               {"id": "lanacionweb", "name": "Diario La Nación (Táchira)", "url": "https://lanacionweb.com/feed/"},
               {"id": "feyalegria", "name": "Radio Fe y Alegría", "url": "https://www.radiofeyalegrianoticias.com/feed/"},
               {"id": "2001online", "name": "2001 Online", "url": "https://2001online.com/feed/"},
               {"id": "descifrado", "name": "Descifrado", "url": "https://www.descifrado.com/feed/"},
               {"id": "noticialdia", "name": "Noticia al Día", "url": "https://noticialdia.com/feed/"},
               {"id": "promar", "name": "Promar TV", "url": "https://www.promar.tv/feed/"},
               {"id": "tachiranews", "name": "Táchira News", "url": "https://www.tachiranews.com/feed/"},
               {"id": "primicia", "name": "Diario Primicia", "url": "https://diarioprimicia.com/feed/"},
               {"id": "ultimasnoticias", "name": "Últimas Noticias", "url": "https://ultimasnoticias.com.ve/feed/"},
               {"id": "caritas", "name": "Cáritas de Venezuela", "url": "https://www.caritasvenezuela.org/feed/"},
               {"id": "tg-elpitazo", "name": "El Pitazo (Telegram)", "url": "https://t.me/s/elpitazo"},
               {"id": "tg-cronicauno", "name": "Crónica Uno (Telegram)", "url": "https://t.me/s/cronicauno"},
               {"id": "busca-acopio", "name": "Google Noticias", "url": "https://news.google.com/rss/search?q=%28%22d%C3%B3nde%20donar%22%20OR%20%22centro%20de%20acopio%22%20OR%20%22centros%20de%20acopio%22%29%20Venezuela%20when%3A7d&hl=es-419&gl=VE&ceid=VE:es-419"},
               {"id": "busca-jornada", "name": "Google Noticias", "url": "https://news.google.com/rss/search?q=jornada%20%28gratuita%20OR%20solidaria%20OR%20m%C3%A9dica%29%20%28fundaci%C3%B3n%20OR%20C%C3%A1ritas%20OR%20%22Cruz%20Roja%22%20OR%20voluntarios%20OR%20ONG%29%20Venezuela%20when%3A7d&hl=es-419&gl=VE&ceid=VE:es-419"},
               {"id": "busca-elpitazo", "name": "El Pitazo", "url": "https://elpitazo.net/?s=voluntarios&feed=rss2"},
               {"id": "busca-feyalegria", "name": "Radio Fe y Alegría", "url": "https://www.radiofeyalegrianoticias.com/?s=jornada&feed=rss2"},
               {"id": "busca-laprensalara", "name": "La Prensa de Lara", "url": "https://laprensadelara.com/?s=donaciones&feed=rss2"}
             ]'::jsonb) as n(feed)
            where not exists (
              select 1 from jsonb_array_elements(coalesce(e.news->'feeds', '[]'::jsonb)) as f(feed)
               where f.feed->>'id' = n.feed->>'id'
            )
         )
       )
 where e.slug = 've-terremoto-2026';

-- La capa de satélite del mapa. Se apaga por defecto: son cientos de puntos y taparían los
-- lugares de ayuda a quien no la pidió.
update public.emergencies
   set layers = coalesce(layers, '[]'::jsonb) || '[
         {"id": "focos-satelite", "label": "Focos de calor", "kind": "geojson",
          "url": "/api/satellite/fires", "color": "#d9480f", "defaultOn": false,
          "hint": "Vistos por satélite en las últimas 24 horas. Puede ser un incendio, una quema agrícola o un mechurrio.",
          "attribution": "Focos de calor: NASA FIRMS (VIIRS)."}
       ]'::jsonb
 where slug = 've-terremoto-2026'
   and not coalesce(layers, '[]'::jsonb) @> '[{"id": "focos-satelite"}]'::jsonb;

-- Comprobación: tienen que salir 33 fuentes y 1 capa.
select slug, jsonb_array_length(news->'feeds') as fuentes, jsonb_array_length(layers) as capas
  from public.emergencies;
