// node --experimental-strip-types --test src/domain/emergencyEvents.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { activeEvents, eventCenter, parseEvents } from "./emergencyEvents.ts";

test("varias a la vez, en orden de prioridad, y las terminadas no se anuncian", () => {
  const events = parseEvents([
    { id: "a", name: "Incendio", hazard: "fire", regions: ["x", "y"], active: true },
    { id: "b", name: "Terremoto", hazard: "earthquake", active: false },
    { id: "c", name: "Inundación", hazard: "¿?", active: true },
  ]);
  assert.deepEqual(activeEvents(events).map((e) => e.id), ["a", "c"]);
  assert.equal(events[2].hazard, "other");
});

test("lo mal escrito se descarta y nada se anuncia sin un `active: true` explícito", () => {
  assert.deepEqual(parseEvents(null), []);
  assert.deepEqual(parseEvents([null, { id: "a" }, { name: "b" }]), []);
  assert.equal(parseEvents([{ id: "a", name: "A" }, { id: "a", name: "B" }]).length, 1);
  assert.equal(parseEvents([{ id: "a", name: "A", active: "true" }])[0].active, false);
});

test("el centro sale de sus regiones; sin regiones es todo el país", () => {
  const regions = [{ code: "x", lat: 8, lng: -72 }, { code: "y", lat: 10, lng: -70 }];
  const [e, all] = parseEvents([{ id: "a", name: "A", regions: ["x", "y"] }, { id: "b", name: "B" }]);
  assert.deepEqual(eventCenter(e, regions), { lat: 9, lng: -71 });
  assert.equal(eventCenter(all, regions), null);
});
