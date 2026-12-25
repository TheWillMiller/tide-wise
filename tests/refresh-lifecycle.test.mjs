import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";

global.window = { customCards: [] };
const registry = new Map();
global.customElements = {
  get: name => registry.get(name),
  define: (name, cls) => registry.set(name, cls)
};
global.HTMLElement = class {
  attachShadow() {
    this.root = {};
    this.shadowRoot = { getElementById: id => id === "root" ? this.root : null };
  }
  setAttribute() {}
};
global.requestAnimationFrame = callback => callback();
await import("../tidewise-card.js");
const Card = registry.get("tidewise-card");
const entity = { provider: "generic_entity", tide_entity: "sensor.tide", show_fishing_score: false, units: "metric" };
const noaa = { station: "8661070", show_fishing_score: false, auto_sources: false };
const sensor = (height = 2) => ({
  state: "ready",
  attributes: { predictions: [
    [new Date(Date.now() - 3600000).toISOString(), 0, "L"],
    [new Date(Date.now() + 3600000).toISOString(), height, "H"]
  ] }
});
const hass = source => ({ states: { "sensor.tide": source } });

for (const config of [entity, { ...entity, provider: "ukho_entity", ukho_entity: "sensor.tide", ukho_time_mode: "as_is" }]) {
  test(config.provider + " reacts to sensor creation, change, loss and recovery", () => {
    const card = new Card();
    card.setConfig(config);
    card.hass = { states: {} };
    assert.match(card.root.innerHTML, /not found/);
    const source = sensor();
    card.hass = hass(source);
    assert.equal(card._data?.hilo[1].v, "2.000");
    const data = card._data;
    card.hass = { states: { ...hass(source).states, "sensor.other": { state: "1" } } };
    assert.equal(card._data, data, "unrelated updates should leave the chart alone");
    card.hass = hass(sensor(3));
    assert.equal(card._data.hilo[1].v, "3.000");
    card.hass = hass({ state: "unavailable" });
    card._updateLive();
    assert.match(card.root.innerHTML, /unavailable/);
    card.hass = hass(source);
    assert.match(card.root.innerHTML, /tideCanvas/);
    card.hass = { states: {} };
    assert.match(card.root.innerHTML, /not found/);
  });
}

test("a failed refresh stays visible through the next clock tick", async () => {
  const card = new Card();
  card.hass = hass(sensor());
  card.setConfig(entity);
  assert.ok(card._data);
  card._hass = hass({ state: "unavailable" });
  await card._fetchData();
  card._updateLive();
  assert.match(card.root.innerHTML, /unavailable/);
});

// Delay replies even after cancellation to exercise stale completion guards.
function holdRequests(t) {
  const pending = [];
  t.mock.method(global, "fetch", (url, options) => new Promise((resolve, reject) => {
    pending.push({ url, signal: options?.signal, reject,
      reply: data => resolve({ ok: true, json: async () => data }) });
  }));
  return pending;
}

for (const fail of [true, false]) {
  test("a late NOAA " + (fail ? "failure" : "response") + " cannot replace another provider", async t => {
    const pending = holdRequests(t);
    const card = new Card();
    card.hass = hass(sensor());
    card.setConfig(noaa);
    card.setConfig(entity);
    const data = card._data;
    for (const request of pending) {
      if (fail) request.reject(new Error("old station failed"));
      else request.reply({ predictions: [] });
    }
    await settle();
    assert.match(card.root.innerHTML, /tideCanvas/);
    assert.equal(card._data, data);
    assert.ok(pending[0].signal.aborted);
  });
}

test("late CHS station metadata cannot change a new selection or start another fetch", async t => {
  const pending = holdRequests(t);
  const card = new Card();
  card.setConfig({ provider: "chs_iwls", ca_station: "07780" });
  card.setConfig(entity);
  pending[0].reply([{ code: "07780", id: "old", timeSeries: [{ code: "wlp" }] }]);
  await settle();
  assert.equal(card._config.ca_station_code, "");
  assert.equal(card._config.ca_series_code, "");
  assert.equal(pending.length, 1);
});

test("disconnect cancels tide and optional weather requests and reconnect retries", async t => {
  const pending = holdRequests(t);
  const card = new Card();
  card.setConfig({ ...noaa, auto_sources: true });
  card.connectedCallback();
  const initial = pending.slice();
  card.disconnectedCallback();
  assert.ok(initial.length > 2);
  assert.ok(initial.every(request => request.signal?.aborted));
  card.connectedCallback();
  try {
    assert.equal(pending.length, initial.length * 2);
    assert.ok(pending.slice(initial.length).every(request => !request.signal.aborted));
  } finally {
    card.disconnectedCallback();
  }
});

test("missing heights are skipped while actual zero survives offsets and unit conversion", () => {
  const card = new Card();
  const values = [null, undefined, " ", "unknown", 0, 1];
  const rows = values.map((value, i) => ({ time: "2026-06-12 0" + i + ":00", value }));
  card._config = { units: "english", height_offset: 0.25 };
  assert.deepEqual(card._buildGenericEntityHilo({ attributes: { predictions: rows } }).map(p => p.v), ["0.250", "3.531"]);
  assert.deepEqual(card._normalizeCanadaSeriesRows(rows).map(p => p.value.toFixed(3)), ["0.250", "3.531"]);
});

test("six-minute CHS rows retain their turns without a second downsampling pass", async t => {
  const pending = holdRequests(t);
  const card = new Card();
  card.setConfig({ provider: "chs_iwls", ca_station: "station-id", units: "metric", show_fishing_score: false });
  const data = [1, 2, 1, 0, 1].map((value, i) => ({
    eventDate: new Date(Date.now() + (i - 1) * 360000).toISOString(), value
  }));
  pending[0].reply(data);
  await settle();
  assert.equal(card._data.predictions.length, 5);
  assert.deepEqual(card._data.hilo.map(e => e.type), ["H", "L"]);
});

test("a missing NOAA interval series falls back to valid turns and ignores blank heights", async t => {
  const pending = holdRequests(t);
  const card = new Card();
  card.setConfig(noaa);
  const turns = ["0", " ", "1"].map((v, i) => ({
    t: card._formatNoaaTime(new Date(Date.now() + (i - 1) * 3600000)), v, type: i ? "H" : "L"
  }));
  for (const request of pending) {
    request.reply({ predictions: request.url.includes("interval=hilo") ? turns : [{ t: turns[0].t, v: null }] });
  }
  await settle();
  assert.equal(card._data?.intervalFallback, true);
  assert.deepEqual(card._data.hilo.map(e => e.v), ["0", "1"]);
  assert.match(card.root.innerHTML, /tideCanvas/);
  assert.doesNotMatch(card.root.innerHTML, /NaN/);
});

test("resize redraws only the current chart and releases detached observers", t => {
  const observers = [], draws = [];
  global.ResizeObserver = class {
    constructor(draw) { this.draw = draw; observers.push(this); }
    observe(canvas) { this.canvas = canvas; }
    disconnect() { this.disconnected = true; }
  };
  t.after(() => { delete global.ResizeObserver; });
  const card = new Card();
  card.shadowRoot.getElementById = id => id === "root" ? card.root : {};
  card._drawChart = () => draws.push(card._chartCanvas);
  card.hass = hass(sensor());
  card.setConfig(entity);
  const first = observers[0];
  first.draw();
  first.draw();
  assert.deepEqual(draws, [first.canvas, first.canvas]);
  card.hass = hass(sensor(3));
  assert.ok(first.disconnected);
  first.draw();
  assert.equal(draws.length, 2, "old resize callback was ignored");
  card.disconnectedCallback();
  assert.ok(observers[1].disconnected);
  observers[1].draw();
  assert.equal(draws.length, 2);
});

test("interpolation requires an exact sample or a valid surrounding pair", () => {
  const card = new Card();
  const rows = [
    { t: "2026-06-12 10:00", v: "0" },
    { t: "2026-06-12 10:06", v: "-1" }
  ];
  const at = (minute, points = rows) => card._interpolateHeight(points, new Date(2026, 5, 12, 10, minute));
  assert.equal(at(-1), null);
  assert.equal(at(0), 0);
  assert.equal(at(3), -0.5);
  assert.equal(at(6), -1);
  assert.equal(at(7), null);
  assert.equal(at(0, [rows[0], ...rows]), 0, "a duplicate timestamp must not divide by zero");
  assert.equal(at(0, []), null);
  for (const v of [null, " ", "unknown"]) {
    assert.equal(at(3, [rows[0], { ...rows[1], v }]), null);
  }
});

test("future turns keep the forecast and independent warning without a present score", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 12, 10).getTime() });
  const card = new Card();
  card.hass = { states: {
    "sensor.tide": { state: "ready", attributes: { predictions: [
      ["2026-06-12 09:00", null, "L"],
      ["2026-06-12 11:15", 3, "H"],
      ["2026-06-12 17:15", 0, "L"]
    ] } },
    "sensor.risk": { state: "high" }
  } };
  card.setConfig({ ...entity, show_fishing_score: true, debug: true, rip_current_risk_entity: "sensor.risk" });
  const html = () => card.root.innerHTML;
  const fish = card._buildFishingScores(card._data.predictions);
  assert.equal(fish.currentDetail, null);
  assert.equal(fish.currentScore, null);
  assert.ok(fish.bestWindow);
  assert.match(html(), /Current fishing score unavailable/);
  assert.match(html(), /High rip risk active/);
  assert.match(html(), /current tide<\/span><span class="debug-value">unavailable/);
  assert.match(html(), /class="x-tick">11:15 AM/);
  assert.match(html(), /class="pill-ft">3.0 m/);
  assert.match(html(), /class="pill-ft">0.0 m/);
  assert.doesNotMatch(html(), /NaN|class="direction-chip"|class="fish-score|class="x-tick">Now/);

  // Crossing the first and last turn should not require reloading the source.
  t.mock.timers.tick(75 * 60000);
  card._updateLive();
  assert.match(html(), /class="current-value">3.0/);
  assert.match(html(), /▼ Falling/);
  assert.match(html(), /class="fish-score/);
  t.mock.timers.tick(6 * 3600000);
  card._updateLive();
  assert.match(html(), /class="current-value">0.0/);
  assert.doesNotMatch(html(), /class="direction-chip"/);
  t.mock.timers.tick(60000);
  card._updateLive();
  assert.match(html(), /Tide History/);
  assert.match(html(), /Unavailable/);
  assert.match(html(), /High rip risk active/);
  assert.doesNotMatch(html(), /class="direction-chip"|class="fish-score|class="x-tick">Now|class="fish-next"/);
  assert.equal(card._fishBand, null);
});

test("coarse intervals retain the earlier sample needed to place the current marker", () => {
  const card = new Card();
  const rows = [9, 10, 11, 12, 13, 14].map(h => ({
    t: card._formatNoaaTime(new Date(2026, 5, 12, h)), v: String(h - 10)
  }));
  const now = new Date(2026, 5, 12, 10, 30);
  const chart = card._rollingPredictions(rows, now);
  assert.deepEqual(chart, rows.slice(1));
  assert.equal(card._interpolateHeight(chart, now), 0.5);
  assert.match(card._xAxisHtml(chart, now), /10:00 AM/);
});
