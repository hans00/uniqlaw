// The shared module's numbers for the later components: stars, colours, a month's weeks, map tiles.
import { expect, test } from "bun:test";
import { LOOK, accentFor, cardColumns, cardRows, flowsAsCards, grouped, luminance, addMonths, calendarMarks, calendarWeeks, fitMap, hexToHsv, hsvToHex, hueAt, hueRing, initials, latLon, mapPan, mapView, monthOf, project, starPath, tileUrl, timelineItems, unproject, weekdayOrder, OSM_TILES } from "../src/app/apps-geometry.ts";

test("colours go to hue, saturation and value and back", () => {
  for (const hex of ["#ff0000", "#00ff00", "#0000ff", "#ffb347", "#9ad1ff", "#000000", "#ffffff", "#808080", "#123456"]) expect(hsvToHex(hexToHsv(hex))).toBe(hex);
  expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 1, v: 1 });
  expect(hexToHsv("#00ffff").h).toBe(180);
  expect(hexToHsv("nope")).toEqual({ h: 0, s: 0, v: 1 });
  expect(hueAt(50, 0, 100)).toBe(0);
  expect(hueAt(100, 50, 100)).toBe(90);
  expect(hueAt(0, 50, 100)).toBe(270);
  const ring = hueRing(100, 10, 12);
  expect(ring.length).toBe(12);
  expect(ring[0]!.color).toBe(hsvToHex({ h: 15, s: 1, v: 1 }));
  expect(starPath(10, 10, 10)).toMatch(/^M 10 0 L .* Z$/);
});

test("a month is whole weeks, from Monday or Sunday", () => {
  const dec = calendarWeeks(2026, 12, 1); // 1 December 2026 is a Tuesday
  expect(dec.length).toBe(5);
  expect(dec[0]!.map((d) => d.day)).toEqual([30, 1, 2, 3, 4, 5, 6]);
  expect(dec[0]![0]).toEqual({ date: "2026-11-30", day: 30, inMonth: false, weekday: 1 });
  expect(dec[4]!.at(-1)).toEqual({ date: "2027-01-03", day: 3, inMonth: false, weekday: 0 });
  expect(calendarWeeks(2026, 12, 0)[0]!.map((d) => d.day)).toEqual([29, 30, 1, 2, 3, 4, 5]);
  expect(calendarWeeks(2026, 2, 0).length).toBe(4); // February 2026 starts on a Sunday: four weeks exactly
  expect(calendarWeeks(2024, 2, 1).flat().filter((d) => d.inMonth).length).toBe(29);
  expect(weekdayOrder(1)).toEqual([1, 2, 3, 4, 5, 6, 0]);
  expect(monthOf("2026-12")).toEqual({ year: 2026, month: 12 });
  expect(monthOf("2026-12-26T08:00:00Z")).toEqual({ year: 2026, month: 12 });
  expect(monthOf("2026-13")).toBeUndefined();
  expect(addMonths(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
  expect(addMonths(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
});

test("marks, timeline items and initials are read as agents write them", () => {
  const marks = calendarMarks([{ date: "2026-12-24", label: "Rent", tone: "warning" }, "2026-12-24", { date: "2026-12-31T10:00:00Z" }, { nope: 1 }]);
  expect(marks.get("2026-12-24")).toEqual({ date: "2026-12-24", label: "Rent", tone: "warning", count: 2 });
  expect(marks.get("2026-12-31")!.tone).toBe("info");
  expect(calendarMarks({ "2026-12-01": "Gym", "2026-12-02": 3, "2026-12-03": { tone: "error" } }).get("2026-12-02")!.label).toBe("3");
  expect(timelineItems([{ time: "09:00", title: "Left home" }, "Arrived", { at: "10:00", description: "x", tone: "success" }, {}]))
    .toEqual([{ time: "09:00", title: "Left home", text: "", tone: "neutral", icon: "" }, { time: "", title: "Arrived", text: "", tone: "neutral", icon: "" }, { time: "10:00", title: "", text: "x", tone: "success", icon: "" }]);
  expect(initials("Ada Lovelace")).toBe("AL");
  expect(initials("hans")).toBe("HA");
  expect(initials("陳小明")).toBe("陳");
  expect(initials("")).toBe("");
});

test("a map's tiles cover the picture, and its points are where the tiles put them", () => {
  const taipei = { lat: 25.033, lon: 121.5654 };
  const p = project(taipei, 12), back = unproject(p.x, p.y, 12);
  expect(back.lat).toBeCloseTo(taipei.lat, 6);
  expect(back.lon).toBeCloseTo(taipei.lon, 6);
  expect(project({ lat: 0, lon: 0 }, 0)).toEqual({ x: 128, y: 128 });

  const v = mapView({ center: taipei, zoom: 12, markers: [{ ...taipei, label: "Taipei 101", id: "t101" }, [25.0478, 121.5319], { lat: "x" }] }, 400, 300);
  expect(v.zoom).toBe(12);
  expect(v.markers.map((m) => m.id)).toEqual(["t101", "1"]);
  expect(v.markers[0]).toMatchObject({ x: 200, y: 150, label: "Taipei 101", tone: "info", index: 0 });
  // Every pixel of the picture is under a tile.
  for (const [x, y] of [[0, 0], [399, 0], [0, 299], [399, 299], [200, 150]] as const) expect(v.tiles.some((t) => t.left <= x && x < t.left + 256 && t.top <= y && y < t.top + 256)).toBe(true);
  expect(v.tiles.every((t) => t.z === 12 && t.x >= 0 && t.x < 4096 && t.y >= 0 && t.y < 4096)).toBe(true);
  expect(tileUrl(OSM_TILES, v.tiles[0]!)).toMatch(/^https:\/\/tile\.openstreetmap\.org\/12\/\d+\/\d+\.png$/);
  expect(tileUrl("https://{s}.t.example/{z}/{x}/{y}", { z: 1, x: 1, y: 1 })).toBe("https://c.t.example/1/1/1");

  // Without a centre the view is fitted to the points, with room around them.
  const fit = mapView({ markers: [taipei, { lat: 22.6273, lon: 120.3014 }], route: [[25.033, 121.5654], [24.1477, 120.6736], [22.6273, 120.3014]] }, 400, 300);
  expect(fit.zoom).toBe(6); // 2.4° of latitude in 300 px less the room around
  for (const m of fit.markers) { expect(m.x).toBeGreaterThan(30); expect(m.x).toBeLessThan(370); expect(m.y).toBeGreaterThan(30); expect(m.y).toBeLessThan(270); }
  expect(fit.route).toMatch(/^M [\d.]+ [\d.]+ L [\d.]+ [\d.]+ L [\d.]+ [\d.]+$/);
  expect(fitMap([taipei], 400, 300)).toEqual({ center: taipei, zoom: 14 });
  expect(mapView({}, 400, 300).zoom).toBe(1);

  // Dragged 100 px to the right, the middle is 100 px further west.
  const moved = mapPan(taipei, 12, 100, 0);
  expect(project(moved, 12).x).toBeCloseTo(p.x - 100, 6);
  expect(moved.lat).toBeCloseTo(taipei.lat, 6);
  expect(latLon({ latitude: "25.1", lng: 121 })).toEqual({ lat: 25.1, lon: 121 });
  expect(latLon([91, 0])).toBeUndefined();
});

// ── the look ────────────────────────────────────────────────────────────────

test("how many columns of cards fit: one on a phone, four at most", () => {
  expect([320, 412, 613, 614, 800, 928, 1180, 1600, 4000].map((w) => cardColumns(w))).toEqual([1, 1, 1, 2, 2, 3, 3, 4, 4]);
  expect(LOOK.minCard).toBe(300);
});

test("a column is a grid of cards at the top of an app or a tab, when it holds two or more", () => {
  expect(flowsAsCards(["Text", "Card", "Card"], true)).toBe(true);
  expect(flowsAsCards(["Card", "Text"], true)).toBe(false);
  expect(flowsAsCards(["Card", "Card"], false)).toBe(false);
});

test("cards side by side, anything else on a row of its own, a wide card on two places, no holes", () => {
  const c = { card: true }, w = { card: true, wide: true }, x = { card: false };
  const places = (items: { card: boolean; wide?: boolean }[], n: number) => cardRows(items, n).map((r) => r.map((p) => `${p.index}${p.span > 1 ? `×${p.span}` : ""}`).join(" "));
  expect(places([x, c, c, c, c, x, c], 3)).toEqual(["0×3", "1 2 3", "4", "5×3", "6"]);
  expect(places([c, c, c], 1)).toEqual(["0", "1", "2"]);
  // The table takes two of three; the chart does not fit beside it, the short list after it does.
  expect(places([w, w, c], 3)).toEqual(["0×2 2", "1×2"]);
  expect(places([w, c], 1)).toEqual(["0", "1"]);
  expect(places([c, w, c, c], 2)).toEqual(["0 2", "1×2", "3"]);
});

test("an app's own colour reads in both themes, and so does what is written on it", () => {
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
  for (const hex of ["#f59e0b", "#6366f1", "#000000", "#ffffff", "#ffff00", "#0b1020", "#22c55e", "#EF4444"]) {
    const light = accentFor(hex, false)!, dark = accentFor(hex, true)!;
    expect(contrast(light.accent, "#ffffff")).toBeGreaterThan(2.5); // on a white card
    expect(contrast(dark.accent, "#1b1917")).toBeGreaterThan(4);   // on a dark card
    for (const a of [light, dark]) expect(contrast(a.accent, a.fg)).toBeGreaterThanOrEqual(3);
  }
  expect(accentFor("#6366f1", false)).toEqual({ accent: "#6366f1", fg: "#ffffff" }); // already fine: kept
  expect(accentFor("red", false)).toBeUndefined();
  expect(accentFor(undefined, true)).toBeUndefined();
});

test("a table's numbers have their thousands apart", () => {
  expect([0, 999, 1000, 12000, 1234567.5, -4200, 0.25].map(grouped)).toEqual(["0", "999", "1,000", "12,000", "1,234,567.5", "-4,200", "0.25"]);
});
