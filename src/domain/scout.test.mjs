// node --experimental-strip-types --test src/domain/scout.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { checkFindings, eventFeeds, eventKeywords, foreignSite, pageDate, pointKey, samePlace, searchQueries } from "./scout.ts";

const items = [
  {
    title: "Habilitan centro de acopio en Bailadores",
    text: "Cáritas recibe agua y mascarillas en la Casa Parroquial de Bailadores, frente a la plaza Bolívar.",
    link: "https://medio.example/1",
    sourceName: "Medio",
  },
];
const point = {
  n: 1,
  name: "Casa Parroquial de Bailadores",
  type: "donation_centre",
  region: "merida",
  place: "Frente a la plaza Bolívar, Bailadores",
  quote: "Cáritas recibe agua y mascarillas en la Casa Parroquial",
};
const check = (o) => checkFindings(o, items, ["merida"], ["donation_centre", "shelter"]);

test("un punto con su cita se acepta, y el enlace sale de nuestra lista", () => {
  const { points } = check({ points: [{ ...point, source_url: "https://malo.example" }, point] });
  assert.equal(points.length, 1);
  assert.equal(points[0].source_url, "https://medio.example/1");
  assert.equal(points[0].key, pointKey("CASA PARROQUIAL de Bailadores", "merida"));
});

test("lo que no se puede comprobar se descarta", () => {
  for (const bad of [
    { quote: "Se reciben colchones en la escuela" },
    { quote: "" },
    { n: 9 },
    { region: "antioquia" },
    { type: "hospital" },
    { place: "" },
  ]) {
    assert.equal(check({ points: [{ ...point, ...bad }] }).points.length, 0, JSON.stringify(bad));
  }
  for (const junk of [null, [], { points: "x" }, { points: [null] }]) {
    assert.deepEqual(check(junk), { points: [], activities: [] });
  }
});

test("una actividad necesita que la organización esté escrita en la fuente", () => {
  const a = { n: 1, title: "Recibe agua [y] mascarillas", quote: point.quote };
  const { activities } = check({ activities: [{ ...a, org: "Caritas" }, { ...a, title: "Otra cosa", org: "Cruz Roja" }] });
  assert.deepEqual(activities.map((x) => x.title), ["Recibe agua y mascarillas"]);
});

test("se busca según la emergencia activa", () => {
  const events = [{ id: "i", name: "I", hazard: "fire", regions: ["merida"], active: true }];
  const regions = [{ code: "merida", name: "Mérida" }, { code: "zulia", name: "Zulia" }];
  const feeds = eventFeeds(events, { code: "VE", name: "Venezuela", regions });
  assert.equal(feeds.length, 2);
  assert.match(new URL(feeds[0].url).searchParams.get("q"), /incendio.*Mérida.*Venezuela/);
  const kw = eventKeywords({ emergency: ["sismo"], place: ["caracas"] }, events, regions);
  assert.ok(kw.emergency.includes("incendio") && kw.emergency.includes("sismo"));
  assert.deepEqual(kw.place, ["caracas", "mérida"]);
  assert.deepEqual(eventFeeds([], { code: "VE", name: "Venezuela", regions }), []);
});

test("la búsqueda web: tope de cuatro, y las regiones rotan hasta recorrerlas todas", () => {
  const regions = Array.from({ length: 24 }, (_, i) => ({ code: `r${i}`, name: `Estado${i}` }));
  const event = { id: "i", name: "I", hazard: "fire", regions: ["r3"], active: true };
  const on = (d) => searchQueries([event, event, event], { name: "Venezuela", regions }, new Date(d * 86_400_000));
  assert.equal(on(20_000).length, 4);
  assert.match(on(20_000)[0], /incendio Estado3 Venezuela/);
  const seen = new Set(Array.from({ length: 12 }, (_, d) => on(20_000 + d).slice(2)).flat().map((q) => q.match(/Estado\d+/)[0]));
  assert.equal(seen.size, 24);
  assert.deepEqual(searchQueries([], { name: "X", regions: [] }, new Date()), []);
});

test("los sitios de otros países no se leen", () => {
  for (const h of ["solyucatan.mx", "eltiempo.com.co", "abc.es"]) assert.equal(foreignSite(h, "VE"), true, h);
  for (const h of ["2001online.com", "ultimasnoticias.com.ve", "promar.tv"]) assert.equal(foreignSite(h, "VE"), false, h);
});

test("el mismo sitio con otro nombre no se propone dos veces", () => {
  assert.ok(samePlace("Centro de acopio Hotel Toquisay", "Centro de acopio en Hotel Toquisay (Bailadores)"));
  assert.ok(!samePlace("Hotel Toquisay", "Hotel Páramo"));
  assert.ok(!samePlace("Centro de acopio Bolívar", "Plaza Bolívar de Mérida"));
  assert.ok(!samePlace("Centro de acopio", "Refugio"));
});

test("la fecha del buscador", () => {
  const now = new Date("2026-12-22T00:00:00Z");
  assert.equal(pageDate("4 days ago", now).toISOString().slice(0, 10), "2026-12-18");
  assert.equal(pageDate("April 30, 2025", now).getFullYear(), 2025);
  assert.equal(pageDate(null, now), null);
  assert.equal(pageDate("hace tiempo", now), null);
});
