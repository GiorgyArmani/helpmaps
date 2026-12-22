// node --experimental-strip-types --test src/domain/fires.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { pointInRing } from "./area.ts";
import { firesInside } from "./fires.ts";
import { BORDERS } from "../../config/borders.ts";

const HEAD = "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,version,bright_ti5,frp,daynight";
const row = (lat, lng, conf = "nominal", frp = 1) => `${lat},${lng},310,0.3,0.5,2026-12-21,0552,N20,${conf},2.0NRT,291,${frp},N`;
const inVE = (lat, lng) => pointInRing(BORDERS.VE, lat, lng);
const run = (...rows) => firesInside([[HEAD, ...rows].join("\n")], inVE);

test("dentro de Venezuela sí, al otro lado de la frontera no", () => {
  const inside = [[8.59, -71.15], [10.49, -66.88], [10.65, -71.63], [5.66, -67.6], [4.6, -61.1]]; // Mérida, Caracas, Maracaibo, Puerto Ayacucho, Santa Elena
  const outside = [[7.89, -72.51], [6.18, -67.49 - 0.3], [2.82, -60.67], [6.8, -58.16], [11.54, -72.91]]; // Cúcuta, Colombia, Boa Vista, Georgetown, Riohacha
  for (const [a, b] of inside) assert.equal(run(row(a, b)).length, 1, `${a},${b}`);
  for (const [a, b] of outside) assert.equal(run(row(a, b)).length, 0, `${a},${b}`);
});

test("un fuego visto varias veces es un punto, el más intenso; lo dudoso y lo roto no cuentan", () => {
  assert.deepEqual(run(row(8.59, -71.15), row(8.591, -71.151, "high", 9)), [{ lat: 8.591, lng: -71.151, frp: 9 }]);
  assert.deepEqual(run(row(8.59, -71.15, "low"), "basura"), []);
  assert.deepEqual(firesInside(["<html>error</html>", ""], inVE), []);
});
