// node --experimental-strip-types --test src/domain/heat.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { heatByRegion } from "./heat.ts";

const now = Date.parse("2026-12-22T12:00:00Z");
const regions = ["merida", "barinas", "lara"].map((code) => ({ code, name: code, lat: 8, lng: -70 }));
const s = (topic, region, published_at = "2026-12-21T12:00:00Z") => ({ topic, region, published_at });

test("pesa más la emergencia; no cuentan la ayuda, lo viejo ni lo que no dice el estado", () => {
  const heat = heatByRegion(
    [s("emergency", "merida"), s("services", "barinas"), s("help", "lara"), s("emergency", "lara", "2026-12-01T00:00:00Z"), s("emergency", null)],
    regions,
    now,
  );
  assert.deepEqual(heat.map((h) => [h.code, h.count, h.level]), [["merida", 1, 1], ["barinas", 1, 1 / 3]]);
  assert.deepEqual(heatByRegion([], regions, now), []);
});
