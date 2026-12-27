/** @jsxImportSource preact */
// The console's drawing of an app (docs/design/apps.md §4.3): every component of P1 comes out as something, bound
// values show, and nothing an app says is ever markup.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "preact-render-to-string";
import { COMPONENT_NAMES, COMPOSITES, NOT_DRAWN, OTHER_COMPONENT_NAMES, expand } from "../src/app/apps-catalog.ts";
import { BASIC_ICON_NAMES, EXTRA_ICON_NAMES, ICONS, iconPath } from "../src/app/apps-icons.ts";
import { AppSurface, type AppHost } from "../src/app/apps-render.tsx";
import { AppState, type AppDoc } from "../src/app/apps-state.ts";
import type { Component, Json } from "../src/app/apps-model.ts";
import { GALLERY_DATA, GALLERY_UI, LIVING_ROOM_DATA, LIVING_ROOM_UI } from "./apps-fixtures.ts";

function html(ui: Component[], data: Json): string {
  const doc: AppDoc = { id: "t", name: "T", tier: "ui", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:t", actions: {}, ui: expand(ui), data, seq: 1 };
  const state = new AppState(doc);
  const host: AppHost = { state, act: async () => true, write: (n, p, v) => state.write(n, p, v), image: (url) => (url.startsWith("data:image/") ? url : `/api/apps/t/image?url=${encodeURIComponent(url)}`),
    media: (url) => `/api/apps/t/media?url=${encodeURIComponent(url)}`, upload: async () => ({ file: "f1", name: "a.png", size: 1, type: "image/png" }), tiles: { url: "https://tiles.test/{z}/{x}/{y}.png", credit: "© Test tiles" } };
  return render(<AppSurface host={host} />);
}

test("the renderer has a case for every component of the catalog, and for none it should not have", () => {
  const source = ["apps-render.tsx", "apps-render2.tsx"].map((f) => readFileSync(join(import.meta.dir, "../src/app", f), "utf8")).join("\n");
  const drawn = new Set([...source.matchAll(/^    case "(\w+)":/gm)].map((m) => m[1]!));
  const expected = COMPONENT_NAMES.filter((n) => !COMPOSITES.includes(n) && !NOT_DRAWN.web.includes(n));
  // And A2UI's own VegaChart, which is of another catalog.
  expect(OTHER_COMPONENT_NAMES).toEqual(["VegaChart"]);
  expect([...drawn].sort()).toEqual([...expected, ...OTHER_COMPONENT_NAMES].sort());
  expect(NOT_DRAWN.web).toEqual([]);
  expect(expected.length + COMPOSITES.length).toBe(51);
});

test("one of everything draws: values from the data, no component left as unknown", () => {
  // A page shows one tab at a time: once as it is, once with the second tab first.
  const swapped = GALLERY_UI.map((c) => (c.id === "tabs" ? { ...c, tabs: [...(c.tabs as Json[])].reverse() } : c));
  const out = html(GALLERY_UI, GALLERY_DATA) + html(swapped, GALLERY_DATA);
  expect(out).not.toContain("Unknown component");
  expect(out).not.toContain("can't be shown");
  for (const text of ["Gallery", "Heads up", "I agree", "Level", "Power", "Eco", "Find a device", "Disk", "Week", "Alpha", "Beta", "Device", "online", "Desk (1)", "Lamp (2)", "More"]) expect(out).toContain(text);
  expect(out).toMatch(/<input type="text"[^>]*value="Ada"/);
  expect(out).toMatch(/role="switch" aria-checked="false"/);
  expect(out).toMatch(/role="slider"[^>]*aria-valuenow="21.5"/);
  expect(out).toMatch(/role="meter"[^>]*aria-valuenow="72"/);
  expect(out).toMatch(/<img class="a-image v-smallFeature"[^>]*src="data:image\/png;base64,iVBORw0KGgo="[^>]*alt="A dot"/);
  expect(out).toContain('<strong>Bold</strong>');
  expect(out).toMatch(/<svg[^>]*role="img"[^>]*aria-label="Week"/);
  expect((out.match(/class="series line s[01]"/g) ?? []).length).toBe(2);
  expect((out.match(/<path d="[^"]+" class="series fill s\d"/g) ?? []).length).toBe(2); // the pie's two slices
  // The later components.
  expect(out).toMatch(/<svg class="a-qr" width="120"[^>]*aria-label="QR code: https:\/\/example.com"/);
  expect(out).toMatch(/<span class="a-avatar"[^>]*aria-label="Ada"[^>]*>AD<\/span>/);
  expect(out).toMatch(/<img class="a-avatar"[^>]*src="data:image\/png;base64,iVBORw0KGgo="/);
  expect((out.match(/role="radio" aria-checked="true" aria-label="3 of 5"/g) ?? []).length).toBe(2); // once per rendering
  expect(out).toMatch(/<input type="date" value="2026-12-28" max="2027-01-02"/);
  expect(out).toMatch(/<input type="color" value="#ffb347" aria-label="Lamp colour"/);
  expect(out).toMatch(/<input type="file" hidden accept="image\/\*"/);
  for (const text of ["Add a receipt", "Door opened", "By Ada", "December 2026", "Door chime", "© Test tiles", "Home", "Work"]) expect(out).toContain(text);
  expect(out).toMatch(/aria-label="2026-12-24: Rent"[^>]*>(<[^>]+>)*24<\/span><i class="a-day-mark" title="Rent">2<\/i>/);
  expect(out).toMatch(/<video class="a-video"[^>]*src="\/api\/apps\/t\/media\?url=https%3A%2F%2Fmedia.example%2Fclip.mp4"[^>]*poster="data:image\/png/);
  expect(out).toMatch(/<audio controls[^>]*src="\/api\/apps\/t\/media\?url=https%3A%2F%2Fmedia.example%2Fchime.mp3"/);
  expect(out).toMatch(/<path class="a-map-route" d="M [\d.]+ [\d.]+ L /);
  // Only the first tab's content is in the page.
  expect(out).not.toContain("Inside the modal");
});

test("the living room with its composites draws from plain parts", () => {
  const out = html(LIVING_ROOM_UI, LIVING_ROOM_DATA);
  expect(out).not.toContain("Unknown component");
  expect(out).not.toContain("can't be shown");
  for (const text of ["Ceiling light", "Air conditioner", "Blue in Green", "Miles Davis", "Movie", "All off", "Blind"]) expect(out).toContain(text);
  expect(out).toMatch(/role="slider"[^>]*aria-valuenow="24.5"/);
});

test("what an app says is text, never markup; an external picture goes through the daemon", () => {
  const out = html([
    { id: "root", component: "Column", children: ["t", "m", "b", "i", "icon"] },
    { id: "t", component: "Text", text: { "@path": "/evil" } },
    { id: "m", component: "Markdown", text: "<img src=x onerror=alert(1)> [x](javascript:alert(1))" },
    { id: "b", component: "Badge", text: { "@path": "/evil" } },
    { id: "i", component: "Image", url: "http://cam.local/snap.jpg?a=1&b=2", refresh: 5 },
    { id: "icon", component: "Icon", name: { svgPath: 'M0 0"/><script>alert(1)</script>' } },
  ], { evil: "<script>alert(1)</script>" });
  expect(out).not.toContain("<script");
  expect(out).not.toContain("<img src=x");
  expect(out).not.toMatch(/href="javascript:/i);
  expect(out).toContain("&lt;script>alert(1)&lt;/script>");
  expect(out).toContain(`src="/api/apps/t/image?url=${encodeURIComponent("http://cam.local/snap.jpg?a=1&b=2")}&amp;t=0"`);
});

test("icons: every name the catalog has is path data and nothing else", () => {
  expect(BASIC_ICON_NAMES.length).toBe(59);
  for (const name of [...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES]) expect(ICONS[name]).toMatch(/^[MmLlHhVvCcSsQqTtAaZz0-9eE\s,.+-]+$/);
  expect(iconPath("light")).toBe(ICONS.light);
  expect(iconPath("constructor")).toBeUndefined();
  expect(iconPath({ svgPath: "M0 0L10 10z" })).toBe("M0 0L10 10z");
  expect(iconPath({ svgPath: "url(#x)" })).toBeUndefined();
});

test("a VegaChart is a canvas of the chart's size, called what its spec says, and takes a pointer for its tooltips", () => {
  const out = html(GALLERY_UI, GALLERY_DATA);
  // 360 by the component's height; at most half as wide again.
  expect(out).toMatch(/<canvas class="a-canvas a-vega can" role="img" aria-label="Share by device" style="aspect-ratio:360\/200;max-width:540px;">[^<]*Device[^<]*<\/canvas>/);
  expect(out).not.toContain("This chart can't be drawn");
  // One without tooltips only shows; one whose spec is outside the subset says so in its place.
  const plain = html([{ id: "root", component: "VegaChart", "@catalogId": "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json", "@accessibility": { label: "Named by the app" },
    spec: { data: { values: [{ a: 1 }] }, mark: "bar", encoding: { x: { field: "a", type: "ordinal" } } } }], {});
  expect(plain).toMatch(/<canvas class="a-canvas a-vega" role="img" aria-label="Named by the app" style="aspect-ratio:360\/290;max-width:540px;">/);
  const bad = html([{ id: "root", component: "VegaChart", spec: { mark: "boxplot" } }], {});
  expect(bad).toContain("This chart can't be drawn");
});

// ---- Canvas

import { canvasScene, type Palette } from "../src/app/apps-canvas.ts";
import { paintScene, sceneText, type Ctx2D } from "../src/app/apps-canvas-web.ts";
import { GALLERY_CANVAS } from "./apps-fixtures.ts";

/** A 2D context that writes down what it is asked to do. */
function recorder(): { ctx: Ctx2D; log: string[] } {
  const log: string[] = [], r = (v: unknown): string => (typeof v === "number" ? String(Math.round(v * 100) / 100) : typeof v === "string" ? v : Array.isArray(v) ? `[${v.join(",")}]` : v && typeof v === "object" && "name" in v ? String((v as { name: string }).name) : String(v));
  let m = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const target: Record<string, unknown> = {
    save: () => { stack.push(m); log.push("save"); }, restore: () => { m = stack.pop() ?? m; log.push("restore"); },
    setTransform: (...a: number[]) => { m = a; log.push(`setTransform ${a.map(r).join(" ")}`); },
    transform: (a: number, b: number, c: number, d: number, e: number, f: number) => { m = [m[0]! * a + m[2]! * b, m[1]! * a + m[3]! * b, m[0]! * c + m[2]! * d, m[1]! * c + m[3]! * d, m[0]! * e + m[2]! * f + m[4]!, m[1]! * e + m[3]! * f + m[5]!]; log.push(`transform ${[a, b, c, d, e, f].map(r).join(" ")}`); },
    getTransform: () => ({ a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5] }),
    createLinearGradient: (...a: number[]) => { return { name: `linear(${a.map(r).join(" ")})`, addColorStop: (o: number, c: string) => { log.push(`stop ${o} ${c}`); } }; },
    createRadialGradient: (...a: number[]) => ({ name: `radial(${a.map(r).join(" ")})`, addColorStop: (o: number, c: string) => { log.push(`stop ${o} ${c}`); } }),
  };
  const ctx = new Proxy(target, {
    get: (t, k: string) => (k in t ? t[k] : (...a: unknown[]) => { log.push(`${k} ${a.map(r).join(" ")}`.trim()); }),
    set: (t, k: string, v) => { log.push(`${k}=${r(v)}`); t[`_${k}`] = v; return true; },
  }) as unknown as Ctx2D;
  return { ctx, log };
}
const PALETTE: Palette = { fg: "#111111", neutral: "#777777", info: "#0000ff", success: "#00ff00", warning: "#ffaa00", error: "#ff0000" };

test("a canvas is one picture to a reader of the screen, and takes a pointer when the app wants one", () => {
  const out = html(GALLERY_UI, GALLERY_DATA);
  expect(out).toMatch(/<canvas class="a-canvas can" role="img" aria-label="Canvas text" style="aspect-ratio:200\/100;max-width:320px;touch-action:none;">Canvas text<\/canvas>/);
  // One that only shows: no pointer, the page scrolls over it.
  expect(out).toMatch(/<canvas class="a-canvas" role="img" style="aspect-ratio:200\/100;"><\/canvas>/);
});

test("the scene is painted with the 2D context's own words: paths, gradients, a clip, dashes, text in the page's font", () => {
  const scene = canvasScene({ viewBox: [0, 0, 200, 100], defs: GALLERY_CANVAS.defs, nodes: [
    { type: "g", "clip-path": "url(#frame)", children: [{ type: "rect", width: 200, height: 100, fill: "url(#sky)" }] },
    { type: "line", x1: 10, y1: 50, x2: 190, y2: 50, stroke: "neutral", "stroke-width": 2, "stroke-dasharray": "4 3", "stroke-linecap": "round" },
    { type: "g", transform: "translate(60 50)", opacity: 0.5, children: [{ type: "circle", r: 12, fill: "url(#glow)" }] },
    { type: "text", x: 100, y: 94, text: "Canvas text", "font-size": 10, "font-weight": "bold", "text-anchor": "middle", fill: "currentColor" },
    { type: "image", href: "pic", x: 0, y: 0, width: 20, height: 10 },
    { type: "image", href: "not loaded", x: 0, y: 0, width: 20, height: 10 },
  ] }, PALETTE);
  expect(scene.issues).toEqual([]);
  const { ctx, log } = recorder();
  // 400 by 300 pixels for a 2:1 viewBox: twice the size, 50 down (in the middle).
  paintScene(ctx, scene, { width: 400, height: 300, ratio: 2, font: "Inter, sans-serif", image: (href) => (href === "pic" ? { source: { name: "PIC" }, width: 40, height: 40 } : undefined) });
  const text = log.join("\n");
  expect(log.slice(0, 7)).toEqual(["setTransform 1 0 0 1 0 0", "clearRect 0 0 400 300", "setTransform 2 0 0 2 0 50", "save", "beginPath", "rect 0 0 200 100", "clip"]);
  // The clip path's outline, then the background in its gradient.
  expect(text).toContain("moveTo 10 2\nlineTo 190 2\nbezierCurveTo 194.42 2 198 5.58 198 10");
  expect(text).toContain("clip nonzero");
  expect(text).toContain("stop 0 rgba(219,234,254,1)\nstop 1 rgba(239,246,255,1)\nbeginPath\nmoveTo 0 0\nlineTo 200 0\nlineTo 200 100\nlineTo 0 100\nclosePath\nfillStyle=linear(0 0 0 100)\nfill nonzero");
  expect(text).toContain("strokeStyle=rgba(119,119,119,1)\nlineWidth=2\nlineCap=round\nlineJoin=miter\nmiterLimit=4\nsetLineDash [4,3]\nlineDashOffset=0\nstroke");
  // A see-through group with one child: the child is made see-through (nothing overlaps in it).
  expect(text).toContain("transform 1 0 0 1 60 50");
  expect(text).toContain("stop 0 rgba(255,255,255,0.5)\nstop 1 rgba(0,0,255,0.5)\nbeginPath");
  expect(text).toContain("fillStyle=radial(0 0 0 0 0 12)\nfill nonzero");
  expect(text).toContain("font=700 10px Inter, sans-serif\ntextAlign=center\ntextBaseline=alphabetic\nfillStyle=rgba(17,17,17,1)\nfillText Canvas text 100 94");
  // A square picture in a 20 by 10 box: as large as fits, in the middle.
  expect(text).toContain("drawImage PIC 5 0 10 10");
  expect((text.match(/drawImage/g) ?? []).length).toBe(1);
  expect(log.filter((l) => l === "save").length).toBe(log.filter((l) => l === "restore").length);
  expect(sceneText(scene)).toBe("Canvas text");
});

test("a see-through group whose children overlap is painted whole, then laid over as one", () => {
  const scene = canvasScene({ viewBox: [0, 0, 10, 10], nodes: [{ type: "g", opacity: 0.5, children: [{ type: "rect", width: 6, height: 6, fill: "red" }, { type: "rect", x: 3, y: 3, width: 6, height: 6, fill: "blue" }] },
    { type: "rect", width: 4, height: 4, fill: "red", stroke: "blue", opacity: 0.5 }, { type: "rect", width: 4, height: 4, fill: "red", opacity: 0.5 }] }, PALETTE);
  const main = recorder(), spare = recorder();
  paintScene(main.ctx, scene, { width: 10, height: 10, ratio: 1, font: "x", image: () => undefined, layer: () => ({ ctx: spare.ctx, source: { name: "LAYER" } }) });
  // On the spare surface at full strength…
  expect(spare.log.filter((l) => l.startsWith("fillStyle="))).toEqual(["fillStyle=rgba(255,0,0,1)", "fillStyle=rgba(0,0,255,1)", "fillStyle=rgba(255,0,0,1)"]);
  // …and over the canvas at half, twice (the group, and the shape with a fill under its own line). The plain shape is just half as strong.
  expect(main.log.filter((l) => l.startsWith("drawImage") || l === "globalAlpha=0.5")).toEqual(["globalAlpha=0.5", "drawImage LAYER 0 0 10 10", "globalAlpha=0.5", "drawImage LAYER 0 0 10 10"]);
  expect(main.log.filter((l) => l.startsWith("fillStyle="))).toEqual(["fillStyle=rgba(255,0,0,0.5)"]);
  // Without a spare surface each child is made see-through: close, and never an error.
  const plain = recorder();
  paintScene(plain.ctx, scene, { width: 10, height: 10, ratio: 1, font: "x", image: () => undefined });
  expect(plain.log.filter((l) => l.startsWith("fillStyle=")).length).toBe(4);
});
