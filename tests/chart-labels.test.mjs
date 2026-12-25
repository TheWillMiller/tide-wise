import assert from "node:assert/strict";
import test from "node:test";

global.window = { customCards: [], devicePixelRatio: 1 };
global.getComputedStyle = () => ({ getPropertyValue: () => "" });
const registry = new Map();
global.customElements = {
  get: name => registry.get(name),
  define: (name, cls) => registry.set(name, cls)
};
global.HTMLElement = class { attachShadow() {} };
await import("../tidewise-card.js");
const TideWiseCard = registry.get("tidewise-card");

const at = time => "2026-08-30 " + time;
const high = { t: at("03:15"), type: "H", v: "2" };
const low = { t: at("09:20"), type: "L", v: "0.5" };

function draw({ width, height, current = 1.8, unit = "m", limits = {}, events = [high, low], dpr = 1, curve }) {
  const labels = [], markers = [], axis = [], attributes = {};
  // Record the actual padded rectangles, not just text origins.
  let box;
  const ctx = {
    scale(x, y) { assert.deepEqual([x, y], [dpr, dpr]); },
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, fill() {},
    setLineDash() {}, save() {}, restore() {}, fillRect() {}, quadraticCurveTo() {},
    arc(x, y, r) { markers.push({ x: x - r, y: y - r, w: 2 * r, h: 2 * r }); },
    measureText: text => ({ width: text.length * 5.625 }),
    fillText(text, x) {
      if (this.textAlign === "left") labels.push({ text, ...box });
      else axis.push({ x, w: this.measureText(text).width });
    }
  };
  const card = new TideWiseCard();
  card._config = { provider: "generic_entity", theme_mode: "auto", ...limits };
  card._roundedRect = (_, x, y, w, h) => { box = { x, y, w, h }; };
  card._chartCanvas = {
    offsetWidth: width, offsetHeight: height, getContext: () => ctx,
    setAttribute: (key, value) => { attributes[key] = value; }
  };
  window.devicePixelRatio = dpr;
  card._drawChart(curve || [
    { t: at("00:00"), v: String(current) }, high, low,
    { t: at("15:25"), v: "2" }, { t: at("21:30"), v: "0.5" },
    { t: "2026-08-31 00:00", v: "1.8" }
  ], new Date(2026, 7, 30), current, unit, null, null, events);
  for (const tick of axis) {
    assert.ok(tick.x >= tick.w, "axis number cropped at left edge");
    assert.ok(markers.every(marker => tick.x + 2 <= marker.x), "dot over axis number");
  }
  for (const [i, a] of labels.entries()) {
    assert.ok(a.x >= 34 && a.x + a.w <= width - 8 && a.y >= 8 && a.y + a.h <= height - 12,
      `${a.text} falls outside the plot at ${width}px`);
    for (const b of [...labels.slice(0, i), ...markers]) {
      assert.ok(a.x + a.w + 1 <= b.x || b.x + b.w + 1 <= a.x ||
                a.y + a.h + 1 <= b.y || b.y + b.h + 1 <= a.y,
        `${a.text} overlaps ${b.text || "a marker"} at ${width}px`);
    }
  }
  return { texts: labels.map(a => a.text), attributes, markers };
}

// Card padding and borders take 30px at these dashboard sizes.
for (const [width, height] of [[300, 86], [450, 92]]) {
  test(`issue #13: NOW and the next high 3h15 away on a ${width + 30}px card`, () => {
    const { texts } = draw({ width, height });
    assert.deepEqual(texts.sort(), ["H 3:15AM", "L 9:20AM", "NOW  1.8m"]);
  });
}

test("negative heights, long labels, adjacent limits, and high-density displays", () => {
  const limits = { minimum_safe_tide: -12.5, maximum_safe_tide: 12.5 };
  const events = [
    { t: at("00:05"), type: "L", v: "-12.4" },
    { t: at("12:45"), type: "H", v: "12.4" }
  ];
  for (const width of [220, 300, 450, 700]) {
    const { texts } = draw({ width, height: 86, unit: "ft", current: -12.3, limits, events, dpr: 2 });
    assert.deepEqual(texts.sort(), ["H 12:45PM", "L 12:05AM", "MAX 12.5ft", "MIN -12.5ft", "NOW  -12.3ft"]);
  }
});

test("steep turns near NOW keep their captions on a phone, including both limits", () => {
  for (const nextLow of [false, true]) {
    const current = nextLow ? 0.36 : 5.87;
    const events = nextLow ? [
      { t: at("00:26"), type: "L", v: "0.295" },
      { t: at("06:38"), type: "H", v: "5.61" }
    ] : [
      { t: at("00:42"), type: "H", v: "6.037" },
      { t: at("06:54"), type: "L", v: "0.59" }
    ];
    const curve = [
      { t: at("00:00"), v: String(current) }, ...events,
      { t: at("18:30"), v: "0.295" }, { t: "2026-08-31 00:00", v: "2" }
    ];
    const limits = nextLow ? { minimum_safe_tide: 1.2, maximum_safe_tide: 4.6 } : {};
    const { texts } = draw({ width: 300, height: 86, current, unit: "ft", events, curve, limits, dpr: 2 });
    assert.equal(texts.length, nextLow ? 5 : 3, texts.join(", "));
  }
});

test("crowded charts retain marker dots, current level and a full accessible description", () => {
  const { texts, attributes, markers } = draw({ width: 128, height: 86,
    limits: { minimum_safe_tide: 0, maximum_safe_tide: 2.1 } });
  assert.ok(texts.includes("NOW  1.8m"));
  assert.equal(markers.length, 3);
  assert.equal(attributes.role, "img");
  for (const part of ["1.8 m", "3:15 AM", "9:20 AM", "0.0 m", "2.1 m"]) {
    assert.ok(attributes["aria-label"].includes(part), part);
  }
});

test("events outside the time window stay off the chart", () => {
  const { texts, markers } = draw({ width: 300, height: 86, events: [{ ...high, t: "2026-08-31 00:01" }] });
  assert.deepEqual(texts, ["NOW  1.8m"]);
  assert.equal(markers.length, 1);
});

test("turns from one minute to six hours away stay legible on both reported card sizes", () => {
  const clock = m => at([Math.floor(m / 60), m % 60].map(n => String(n).padStart(2, "0")).join(":"));
  for (const [width, height] of [[300, 86], [450, 92]]) {
    for (const nextLow of [true, false]) {
      for (let m = 1; m <= 360; m += m === 1 ? 4 : 5) {
        const current = 1.25 + (nextLow ? -0.75 : 0.75) * Math.cos(m * Math.PI / 365);
        const events = [
          { ...(nextLow ? low : high), t: clock(m) },
          { ...(nextLow ? high : low), t: clock(m + 365) }
        ];
        const limits = { minimum_safe_tide: 0.8, maximum_safe_tide: 1.7 };
        const { texts } = draw({ width, height, current, events, limits });
        assert.equal(texts.length, 5, `${width}px at ${m} minutes`);
      }
    }
  }
});

test("future turns and limits remain accessible without a false current marker", () => {
  const { texts, attributes, markers } = draw({
    width: 300, height: 86, current: null, curve: [high, low],
    limits: { minimum_safe_tide: 0.7 }
  });
  assert.deepEqual(texts.sort(), ["H 3:15AM", "L 9:20AM", "MIN 0.7m"]);
  assert.equal(markers.length, 2);
  assert.match(attributes["aria-label"], /^Current tide unavailable/);
  assert.match(attributes["aria-label"], /High tide at 3:15 AM/);
  assert.match(attributes["aria-label"], /Minimum 0.7 m/);
});
