/** @jsxImportSource preact */
// The frame an HTML app's page is shown in (docs/design/apps.md §4.4): what the console writes around a page it
// does not trust. What a browser then makes of it is in daemon/test/apps-html.test.ts, with a real one.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "preact-render-to-string";
import { AppFrame, FRAME_SANDBOX } from "../src/app/apps-frame.tsx";

const host = { data: () => ({}), action: async () => ({ ok: true as const }), message: async () => {}, setState: async () => {} };

test("the frame is sandboxed to scripts alone, loaded by address, and tells the page's server nothing", () => {
  expect(FRAME_SANDBOX).toBe("allow-scripts");
  const html = render(<AppFrame url="/i/home/api/apps/plants/view/TICKET/index.html" title={'Plants "<b>"'} host={host} seq={1} />);
  expect(html).toContain('sandbox="allow-scripts"');
  expect(html).toContain('src="/i/home/api/apps/plants/view/TICKET/index.html"');
  expect(html).toContain('referrerpolicy="no-referrer"');
  expect(html).toContain('title="Plants &quot;&lt;b>&quot;"');
  expect(html).not.toContain("srcdoc");
  expect(html).not.toContain("allow-same-origin");
});

test("the frame's source never gives the page more: no same origin, no srcdoc, only that frame's own window is heard", () => {
  const source = readFileSync(join(import.meta.dir, "../src/app/apps-frame.tsx"), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const never of ["allow-same-origin", "allow-top-navigation", "allow-popups", "allow-forms", "srcdoc", "dangerouslySetInnerHTML", "innerHTML"]) expect([never, source.includes(never)]).toEqual([never, false]);
  expect(source).toContain("ev.source === frame.current.contentWindow");
  // The app screen gives it the address the daemon made, and nothing of the app's own writing.
  const page = readFileSync(join(import.meta.dir, "../src/app/pages/apps.tsx"), "utf8");
  expect(page).toContain("url={routed(view.url)}");
});
