// node --experimental-strip-types --test src/domain/signals.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { checkSignals } from "./scout.ts";

const items = [{
  title: "Lluvias dejan 40 familias damnificadas en Zulia",
  text: "Unas 40 familias perdieron sus enseres en el municipio Mara, informó Protección Civil.",
  link: "https://medio.example/1", sourceName: "Medio", publishedAt: "2026-12-20T10:00:00.000Z",
}];
const ok = { n: 1, topic: "emergency", region: "zulia", title: "Lluvias dejan 40 familias damnificadas en Mara", quote: "Unas 40 familias perdieron sus enseres" };
const check = (...s) => checkSignals({ signals: s }, items, ["zulia"]);

test("una señal con cita conserva fuente y fecha, y no se repite", () => {
  const out = check(ok, { ...ok, title: "Otra forma de contar lo mismo" });
  assert.equal(out.length, 1);
  assert.equal(out[0].source_url, "https://medio.example/1");
  assert.equal(out[0].published_at, "2026-12-20T10:00:00.000Z");
});

test("el mismo hecho contado por otro medio no se repite, y otro hecho sí entra", () => {
  const quote = "El fuego consumió los galpones de la tienda";
  const item = (n, title) => ({ title, text: quote, link: `https://medio.example/${n}`, sourceName: "M", publishedAt: null });
  const titles = ["Incendio consume galpones de Tiendas Damasco en Guatire", "Incendio consume galpones de tienda en Guatire, Miranda", "Cierran la autopista por derrumbe en Guatire"];
  const out = checkSignals({ signals: titles.map((title, i) => ({ n: i + 1, topic: "emergency", region: "miranda", title, quote })) }, titles.map((t, i) => item(i + 1, t)), ["miranda"]);
  assert.deepEqual(out.map((s) => s.title), [titles[0], titles[2]]);
});

test("una cifra o una cita que no está en la fuente la descarta", () => {
  for (const bad of [{ title: "Lluvias dejan 400 familias damnificadas" }, { quote: "Murieron varias personas ayer" }, { topic: "politics" }, { n: 5 }]) {
    assert.equal(check({ ...ok, ...bad }).length, 0, JSON.stringify(bad));
  }
  assert.equal(check({ ...ok, region: "none" })[0].region, null);
  assert.deepEqual(checkSignals(null, items, []), []);
});
