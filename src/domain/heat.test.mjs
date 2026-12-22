// node --experimental-strip-types --test src/domain/heat.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { emergencyLinks, heatByRegion, recentSignals } from "./heat.ts";

const now = Date.parse("2026-12-22T12:00:00Z");
const regions = ["merida", "barinas", "lara"].map((code) => ({ code, name: code, lat: 8, lng: -70 }));
const s = (topic, region, published_at = "2026-12-21T12:00:00Z") => ({ topic, region, published_at });

const all = [s("emergency", "merida"), s("services", "barinas"), s("help", "lara"), s("emergency", "lara", "2026-12-01T00:00:00Z"), s("emergency", null)];

test("pesa más la emergencia; la ayuda cuenta aparte y no calienta; lo viejo y lo que no dice el estado no entran", () => {
  const heat = heatByRegion(recentSignals(all, now), regions);
  assert.deepEqual(
    heat.map((h) => [h.code, h.situations, h.actions, h.level]),
    [["merida", 1, 0, 1], ["barinas", 1, 0, 1 / 3], ["lara", 0, 1, 0]],
  );
  assert.deepEqual(heatByRegion([], regions), []);
});

test("una emergencia une sus estados, desde su zona o entre ellos", () => {
  const spots = heatByRegion(recentSignals(all, now), regions);
  const event = { id: "e", regions: ["merida", "lara", "zulia"] };
  const to = (zones) => emergencyLinks([{ event, zones }], spots, () => [1, 2]).map((l) => [l.key, l.from[0]]);
  assert.deepEqual(to([{ ring: [] }]), [["e:merida", 1], ["e:lara", 1]]);
  assert.deepEqual(to([]), [["e:lara", 8]]);
});
