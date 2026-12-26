/** @jsxImportSource preact */
// The console's drawing of an app (docs/design/apps.md §4.3): every component of P1 comes out as something, bound
// values show, and nothing an app says is ever markup.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "preact-render-to-string";
import { COMPONENT_NAMES, COMPOSITES, NOT_DRAWN, expand } from "../src/app/apps-catalog.ts";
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
  expect([...drawn].sort()).toEqual([...expected].sort());
  expect(NOT_DRAWN.web).toEqual([]);
  expect(expected.length + COMPOSITES.length).toBe(50);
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
