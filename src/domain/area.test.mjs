// node --experimental-strip-types --test src/domain/area.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { kmToRing, splitByZones } from "./area.ts";

const ring = [[8, -72], [8, -71], [9, -71], [9, -72]];
const zone = { id: "z", label: "Z", severity: 3, ring };

test("la distancia es al borde más próximo, y dentro es cero", () => {
  assert.equal(kmToRing(ring, 8.5, -71.5), 0);
  // Un décimo de grado al sur del lado, lejos de los vértices: unos 11 km.
  assert.ok(Math.abs(kmToRing(ring, 7.9, -71.5) - 11.06) < 0.1);
  // En la esquina manda el vértice, no la prolongación del lado.
  assert.ok(Math.abs(kmToRing(ring, 7.9, -72.1) - 15.6) < 0.3);
});

test("separa dentro y cerca, ordena por cercanía y descarta lo lejano", () => {
  const p = (id, lat, lng) => ({ id, lat, lng });
  const { inside, near } = splitByZones([zone], [p("lejos", 5, -71), p("b", 7.8, -71.5), p("a", 7.95, -71.5), p("in", 8.2, -71.2)]);
  assert.deepEqual(inside.map((x) => x.id), ["in"]);
  assert.deepEqual(near.map((x) => x.id), ["a", "b"]);
});
