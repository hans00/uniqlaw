// An HTML app's own window (docs/design/apps.md §4.4), without a display: the process that shows the page is a
// stand-in that speaks the same lines (fake-webview.ts). What is tested is this side: starting it, the bridge
// between the page and the node API, the app's place in the window, and that no process is left behind.
// The real binary, with a real page, is in gui.test.ts.
import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppDoc, AppSummary } from "@uniqlaw/console/apps-state";
import { startWebview, webviewBinary, WEBVIEW_SHIM, type WebviewOut, type WebviewWindow } from "../src/app-webview.ts";
import { AppsController, type AppRowsCommand, type AppsDeps } from "../src/apps-controller.ts";
import { NodeClient } from "../src/client.ts";
import { EN, tr } from "../src/i18n.ts";

const dir = mkdtempSync(join(tmpdir(), "uq-webview-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const FAKE = [process.execPath, join(import.meta.dir, "fake-webview.ts")];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, what: string, ms = 5000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`timeout: ${what}`); await Bun.sleep(10); } };
/** Every process a test started, so none outlives it whatever the test did. */
const started: WebviewWindow[] = [];
afterEach(async () => { for (const w of started.splice(0)) { w.kill(); await w.exited; } });
let logs = 0;
const logOf = () => {
  const file = join(dir, `log-${++logs}.jsonl`);
  writeFileSync(file, "");
  return { file, lines: () => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) };
};
const fake = (log: string, page: unknown[] = [], mode = "") => ({ ...process.env, FAKE_WEBVIEW_LOG: log, FAKE_WEBVIEW_PAGE: JSON.stringify(page), FAKE_WEBVIEW_MODE: mode });

test("the webview's process: the script first, then lines both ways; closing it ends it", async () => {
  const log = logOf(), got: WebviewOut[] = [];
  const w = startWebview(FAKE, { url: "http://127.0.0.1:4100/api/node/apps/view/_/plants/tttttttttttttttttttttttttttttttt/index.html", title: "Plants 客廳", width: 520.4, height: 720, on: (m) => got.push(m) },
    fake(log.file, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { $: "refused", url: "https://example.com/" }]));
  started.push(w);
  await until(() => got.length >= 2, "ready and the first message");
  expect(got).toEqual([{ t: "ready" }, { t: "message", data: { jsonrpc: "2.0", id: 1, method: "ping" } }]);
  w.send({ t: "deliver", data: { jsonrpc: "2.0", id: 1, result: {} } });
  await until(() => got.length >= 3, "what came after the answer");
  expect(got[2]).toEqual({ t: "refused", url: "https://example.com/" });
  w.send({ t: "title", text: "Ferns" });
  expect(alive(w.pid)).toBe(true);
  await w.close();
  expect([await w.exited, alive(w.pid)]).toEqual([0, false]);
  const lines = log.lines();
  expect(lines[0]).toEqual({ pid: w.pid, args: ["http://127.0.0.1:4100/api/node/apps/view/_/plants/tttttttttttttttttttttttttttttttt/index.html", "--title", "Plants 客廳", "--width", "520", "--height", "720"] });
  // The one script both ends share: the bridge's shim, with this webview's way out of the page.
  expect(lines[1]).toEqual({ t: "init", script: WEBVIEW_SHIM });
  expect(WEBVIEW_SHIM).toContain("window.ipc.postMessage(text)");
  expect(lines.slice(2)).toEqual([{ t: "deliver", data: { jsonrpc: "2.0", id: 1, result: {} } }, { t: "title", text: "Ferns" }, { t: "close" }]);
  // Told after it is gone: nothing happens.
  w.send({ t: "raise" });
  await w.close();
});

test("a webview that does not end by itself is ended by its pid: SIGTERM, then SIGKILL", async () => {
  for (const [mode, signal] of [["stuck", "SIGTERM"], ["deaf", "SIGKILL"]] as const) {
    const log = logOf(), got: WebviewOut[] = [];
    const w = startWebview(FAKE, { url: "http://127.0.0.1:1/a/index.html", title: "x", on: (m) => got.push(m), graceMs: 150 }, fake(log.file, [], mode));
    started.push(w);
    await until(() => got.length === 1, "ready");
    const t0 = Date.now();
    await w.close();
    expect([mode, alive(w.pid), w.exited instanceof Promise]).toEqual([mode, false, true]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(mode === "deaf" ? 290 : 140);
    // It did hear `close` and the end of its stdin, and stayed: only the signal ended it.
    expect(log.lines().slice(2).map((l) => l.t ?? l.stdin ?? l.signal)).toEqual(mode === "deaf" ? ["close", "end", "SIGTERM"] : ["close", "end"]);
    void signal;
  }
});

test("when the app's own process dies, however it dies, the webview goes with it (its stdin closes)", async () => {
  const log = logOf();
  // A process like the desktop app's, which starts the webview and is then killed outright.
  const parent = join(dir, "parent.ts");
  writeFileSync(parent, `import { startWebview } from ${JSON.stringify(join(import.meta.dir, "../src/app-webview.ts"))};
const w = startWebview(${JSON.stringify(FAKE)}, { url: "http://127.0.0.1:1/a/index.html", title: "x", on: (m) => { if (m.t === "ready") console.log(w.pid); } });
setInterval(() => undefined, 1000);`);
  const p = Bun.spawn([process.execPath, parent], { stdout: "pipe", stderr: "inherit", env: fake(log.file) });
  const reader = p.stdout.getReader();
  const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
  expect([pid > 0, alive(pid)]).toEqual([true, true]);
  p.kill("SIGKILL");
  await p.exited;
  await until(() => !alive(pid), "the webview gone after its parent was killed");
  expect(log.lines().at(-1)).toEqual({ stdin: "end" });
});

test("the webview's binary: where the app says, next to the app, or built in this checkout; none is none", () => {
  const bin = join(dir, "bin"), here = join(dir, "pkg", "src");
  writeFileSync(bin, "");
  expect(webviewBinary({ UNIQLAW_WEBVIEW_BIN: bin }, "/nowhere/app", here)).toBe(bin);
  // Named but not there (or named as nothing): none, whatever else exists. That is how it is turned off.
  expect([webviewBinary({ UNIQLAW_WEBVIEW_BIN: join(dir, "missing") }, bin, here), webviewBinary({ UNIQLAW_WEBVIEW_BIN: "" }, join(dir, "x"), here)]).toEqual([undefined, undefined]);
  expect(webviewBinary({}, "/nowhere/app", here)).toBeUndefined();
  writeFileSync(join(dir, "uniqlaw-webview"), "");
  expect(webviewBinary({}, join(dir, "uniqlaw-desktop"), here)).toBe(join(dir, "uniqlaw-webview"));
});

// ── the controller: an HTML app among the apps ──

const PAGE_DOC = (over: Partial<AppDoc> = {}): AppDoc => ({ id: "plants", name: "Plants", tier: "html", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:plants",
  actions: { water: { type: "state" } }, ui: [], data: { watered: false }, seq: 1, ...over });
const UI_DOC: AppDoc = { id: "desk", name: "Desk", tier: "ui", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:desk", actions: {}, ui: [{ id: "root", component: "Text", text: "Hello" }], data: {}, seq: 1 };
const TICKET = "t".repeat(32);

function setup(o: { page?: unknown[]; mode?: string; webview?: false | "throws"; main?: string | null; more?: Partial<AppsDeps> } = {}) {
  const log = logOf();
  const x = {
    docs: new Map<string, AppDoc>([["plants", PAGE_DOC()], ["desk", UI_DOC]]),
    calls: [] as string[], fail: undefined as string | undefined, toast: undefined as string | undefined,
    rows: [] as AppRowsCommand[], opened: [] as string[], wins: [] as WebviewWindow[], urls: [] as string[], dark: true, subs: 0, tickets: 0,
    ticket: TICKET as string, openOk: true, mode: "apps",
  };
  const client = Object.assign(new NodeClient("http://127.0.0.1:4100"), {
    apps: async () => ({ apps: [...x.docs.values()].map((d): AppSummary => ({ id: d.id, name: d.name, tier: d.tier, rev: d.rev, pinned: d.pinned })) }),
    appOpen: async (id: string, sub?: string, _link?: string, ticket?: string) => {
      x.calls.push(`open ${id} ${sub ?? "-"} ${ticket ?? "-"}`);
      const d = x.docs.get(id);
      if (!d) throw new Error(`there is no app "${id}"`);
      return { sub: sub ?? `s${++x.subs}`, ttlMs: 60_000, app: d, ...(d.tier === "html" ? { view: { ticket: x.ticket, url: `/api/apps/${id}/view/${x.ticket}/index.html` } } : {}) };
    },
    appClose: async (id: string, sub: string) => { x.calls.push(`close ${id} ${sub}`); return {}; },
    appGet: async (id: string) => { x.calls.push(`get ${id}`); const d = x.docs.get(id); if (!d) throw new Error(`there is no app "${id}"`); return { app: d }; },
    appAction: async (id: string, name: string, params: Record<string, unknown>, link?: string) => {
      x.calls.push(`action ${id} ${name} ${JSON.stringify(params)} ${JSON.stringify(link)}`);
      if (x.fail) throw new Error(x.fail);
      return { run: "r1", ...(x.toast ? { toast: x.toast } : {}) };
    },
    appMessage: async (id: string, text: string) => { x.calls.push(`message ${id} ${text}`); return { session: "app:plants" }; },
    appState: async (id: string, data: unknown) => { x.calls.push(`state ${id} ${JSON.stringify(data)}`); return { seq: 2 }; },
    appDelete: async (id: string) => { x.calls.push(`delete ${id}`); x.docs.delete(id); return {}; },
  }) as NodeClient;
  const c = new AppsController({
    client: () => client, link: () => "", linked: () => true, agent: () => "Mo", t: () => EN, lang: () => "zh-TW", dark: () => x.dark,
    send: (cmd) => x.rows.push(cmd), render: () => undefined, cacheDir: dir,
    openUrl: async (url) => { x.opened.push(url); return x.openOk; },
    ...(o.main === null ? {} : { main: () => o.main ?? "http://mo.example:4100/" }),
    ...(o.webview === false ? {} : { openWebview: (w) => {
      x.urls.push(w.url);
      if (o.webview === "throws") throw new Error("spawn failed");
      const win = startWebview(FAKE, { ...w, graceMs: 300 }, fake(log.file, o.page ?? [], o.mode ?? ""));
      x.wins.push(win); started.push(win);
      return win;
    } }),
    ...o.more,
  });
  const rows = () => x.rows.at(-1)?.rows ?? [];
  const texts = () => rows().filter((r) => r.kind === "text" && !r.key.endsWith("#t")).map((r) => r.text);
  const buttons = () => rows().filter((r) => r.kind === "button").map((r) => [r.key, r.label]);
  let n = 0;
  const press = (key: string) => c.handle({ t: "appPress", key, n: ++n });
  const open = async (id = "plants") => { c.setMode("apps"); await Bun.sleep(5); await c.select(id); await Bun.sleep(5); };
  /** What the "page" was handed, without the script. */
  const delivered = () => log.lines().filter((l) => l.t === "deliver").map((l) => l.data as Record<string, any>);
  const shown = () => until(() => texts().includes("Shown in its own window."), "the window shown");
  return { c, x, rows, texts, buttons, press, open, delivered, shown, log };
}
/** A page as the official library behaves: it introduces itself, says it is ready, then does what the test wants. */
const HELLO = [{ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, { jsonrpc: "2.0", method: "ui/notifications/initialized" }];

test("an HTML app: marked in the list; chosen, its page opens in a window of its own, read from this computer's port with the ticket", async () => {
  const { c, x, texts, buttons, open, shown, log } = setup({ page: HELLO });
  c.setMode("apps");
  await Bun.sleep(5);
  expect(c.viewState().apps.map((a) => [a.id, a.tag])).toEqual([["plants", "Web page"], ["desk", ""]]);
  await open();
  expect(x.calls).toEqual(["open plants - -"]);
  expect(x.urls).toEqual([`http://127.0.0.1:4100/api/node/apps/view/_/plants/${TICKET}/index.html`]);
  expect(c.viewState().app).toMatchObject({ id: "plants", name: "Plants", error: "", loading: false });
  await shown();
  expect([texts(), buttons()]).toEqual([["Shown in its own window."], [["html#raise", "Bring it back"]]]);
  expect(log.lines()[0]!.args).toEqual([x.urls[0], "--title", "Plants", "--width", "520", "--height", "720"]);
  expect(alive(x.wins[0]!.pid)).toBe(true);
  // The rows are ones the window draws (a column, a text, a button with its words).
  expect(x.rows.at(-1)!.rows.map((r) => [r.key, r.kind, r.children ?? null])).toEqual([["html#root", "column", [1, 2]], ["html#shown", "text", null], ["html#raise", "button", [3]], ["html#raise#t", "text", null]]);
});

test("the bridge: the page's actions, words, state and links go through the node API as this computer; data and the theme reach the page", async () => {
  const { c, x, press, open, delivered, shown, log } = setup({ page: [...HELLO,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "water", arguments: { pot: 3 } } },
    { jsonrpc: "2.0", id: 3, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "water the fern" }] } },
    { jsonrpc: "2.0", id: 4, method: "ui/set-view-state", params: { state: { watered: true } } },
    { jsonrpc: "2.0", id: 5, method: "ui/open-link", params: { url: "https://example.com/ferns" } },
    { jsonrpc: "2.0", id: 6, method: "ui/open-link", params: { url: "file:///etc/passwd" } },
    { $: "wait" }, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope" } },
    { jsonrpc: "2.0", id: 8, method: "app_save", params: {} },
    { $: "wait" }, { $: "refused", url: `https://example.com/${"x".repeat(100)}` }, { $: "refused", url: "https://example.com/again" }] });
  x.toast = "Watered";
  await open();
  await shown();
  await until(() => delivered().some((m) => m.id === 6), "the answers");
  const d = delivered(), answer = (id: number) => d.find((m) => m.id === id)!;
  expect(answer(1).result).toMatchObject({ hostInfo: { name: "uniqlaw-desktop" }, hostContext: { theme: "dark", locale: "zh-TW", platform: "desktop", viewState: { watered: false } } });
  expect(d.filter((m) => m.method === "ui/notifications/tool-result")[0]!.params.structuredContent).toEqual({ data: { watered: false } });
  expect(answer(2).result).toMatchObject({ content: [{ type: "text", text: "Watered" }] });
  expect([answer(3).result, answer(4).result, answer(5).result, answer(6).result]).toEqual([{}, {}, {}, { isError: true }]);
  // An action that fails is an answer the page reads; a method the bridge doesn't have is an error.
  x.fail = "the app \"plants\" has no action \"nope\"";
  x.wins[0]!.send({ t: "title", text: "go on" });
  await until(() => delivered().some((m) => m.id === 8), "the refusals");
  expect(delivered().find((m) => m.id === 8)!.error).toMatchObject({ code: -32601 });
  expect(x.calls.slice(1, 5)).toEqual([`action plants water {"pot":3} ""`, "message plants water the fern", `state plants {"watered":true}`, `action plants nope {} ""`]);
  expect(delivered().find((m) => m.id === 7)!.result).toEqual({ content: [{ type: "text", text: x.fail }], isError: true });
  expect(x.opened).toEqual(["https://example.com/ferns"]);

  // The app's data changed (an action ran, here or elsewhere): the page is told, with the data as it is now.
  const before = delivered().length;
  c.onEvent({ type: "app", link: "", op: "data", app: "plants", seq: 2, patch: [{ op: "replace", path: "/watered", value: true }], at: 1 });
  await until(() => delivered().length >= before + 2, "the data told");
  expect(delivered().slice(before).map((m) => [m.method, m.params.viewState ?? m.params.structuredContent])).toEqual([["ui/notifications/host-context-changed", { watered: true }], ["ui/notifications/tool-result", { data: { watered: true } }]]);
  // The theme changed.
  x.dark = false;
  c.viewState();
  await until(() => delivered().length >= before + 3, "the theme told");
  expect(delivered().at(-1)).toMatchObject({ method: "ui/notifications/host-context-changed", params: { theme: "light" } });
  // "Bring it back": the window is asked to come to the front.
  await press("html#raise");
  await until(() => log.lines().some((l) => l.t === "raise"), "raise");
  // The page tried to leave its folder (the webview refused): said in the window, once in a while.
  await until(() => c.viewState().appToasts.length === 1, "the refusal said");
  await Bun.sleep(50);
  expect(c.viewState().appToasts).toEqual([{ text: `The app tried to open https://example.com/${"x".repeat(59)}…, which is outside it. That was not opened.`, tone: "error" }]);
  c.stop();
});

test("the page rewritten: loaded again; renamed: the window's title follows; no longer a page: the window goes and the app is drawn here", async () => {
  const { c, x, texts, rows, open, shown, log } = setup({ page: HELLO });
  await open();
  await shown();
  x.docs.set("plants", PAGE_DOC({ rev: 2, name: "Ferns" }));
  c.onEvent({ type: "app", link: "", op: "def", app: "plants", rev: 2, at: 1 });
  await until(() => log.lines().some((l) => l.t === "reload"), "reload");
  expect(log.lines().filter((l) => l.t === "title" || l.t === "reload")).toEqual([{ t: "title", text: "Ferns" }, { t: "reload" }]);
  expect([alive(x.wins[0]!.pid), x.wins.length, texts()]).toEqual([true, 1, ["Shown in its own window."]]);
  x.docs.set("plants", { ...UI_DOC, id: "plants", name: "Ferns", rev: 3 });
  c.onEvent({ type: "app", link: "", op: "def", app: "plants", rev: 3, at: 2 });
  await until(() => !alive(x.wins[0]!.pid), "the window gone");
  await until(() => rows().some((r) => r.text === "Hello"), "the app drawn in the window");
  // …and back to a page.
  x.docs.set("plants", PAGE_DOC({ rev: 4 }));
  c.onEvent({ type: "app", link: "", op: "def", app: "plants", rev: 4, at: 3 });
  await until(() => x.wins.length === 2, "a window again");
  await shown();
  c.stop();
});

test("no process is left: another app chosen, Apps left, the app deleted, the window closed", async () => {
  const { c, x, texts, buttons, press, open, shown } = setup({ page: HELLO });
  const gone = async (i: number, what: string) => { await until(() => !alive(x.wins[i]!.pid), what); expect(await x.wins[i]!.exited).toBe(0); };
  await open();
  await shown();
  // Another app.
  await c.select("desk");
  await gone(0, "gone when another app is chosen");
  expect(x.calls).toContain("close plants s1");
  // Chosen again: a new window, with the ticket it had asked for again.
  await c.select("plants");
  await shown();
  expect([x.wins.length, x.calls.filter((l) => l.startsWith("open plants")).at(-1)]).toEqual([2, "open plants - -"]);
  // Apps left for the chats: the window goes; coming back does not pop it up, but offers it.
  c.setMode("chats");
  await gone(1, "gone when Apps is left");
  c.setMode("apps");
  await Bun.sleep(20);
  expect([x.wins.length, texts(), buttons()]).toEqual([2, ["Shown in its own window, which is closed now."], [["html#open", "Open it again"]]]);
  const opens = x.calls.filter((l) => l.startsWith("open plants")).length;
  // (not held open at the main daemon meanwhile: its sources may stop)
  c.sync(true);
  await Bun.sleep(20);
  expect(x.calls.filter((l) => l.startsWith("open plants")).length).toBe(opens);
  await press("html#open");
  await shown();
  expect([x.wins.length, x.calls.at(-1)]).toEqual([3, `open plants - ${TICKET}`]);
  // Deleted (by its agent, elsewhere).
  x.docs.delete("plants");
  c.onEvent({ type: "app", link: "", op: "removed", app: "plants", rev: 2, at: 1 });
  await gone(2, "gone when the app is deleted");
  expect(c.viewState().app.id).toBe("");
  // The window closes (the controller stops): at once, by the process's own handle.
  x.docs.set("plants", PAGE_DOC());
  await c.select("plants");
  await shown();
  const last = x.wins[3]!;
  c.stop();
  await until(() => !alive(last.pid), "gone when the window closes");
  expect(x.wins.map((w) => alive(w.pid))).toEqual([false, false, false, false]);
});

test("the person closes the app's window: the app is no longer held open, and its place offers it again; a window that dies says so", async () => {
  const a = setup({ page: [...HELLO, { $: "wait" }, { $: "closed" }] });
  await a.open();
  await a.shown();
  a.x.wins[0]!.send({ t: "title", text: "go on" });
  await until(() => a.texts().includes("Shown in its own window, which is closed now."), "closed");
  expect([a.buttons(), a.x.calls.at(-1), a.c.viewState().appToasts]).toEqual([[["html#open", "Open it again"]], "close plants s1", []]);
  await until(() => !alive(a.x.wins[0]!.pid), "its process gone");
  // Its list entry chosen again does the same as the button.
  await a.c.select("plants");
  await a.shown();
  expect(a.x.wins.length).toBe(2);
  a.c.stop();

  const b = setup({ page: [...HELLO, { $: "wait" }, { $: "crash" }] });
  await b.open();
  await b.shown();
  b.x.wins[0]!.send({ t: "title", text: "go on" });
  await until(() => b.texts().includes("Shown in its own window, which is closed now."), "closed after it died");
  expect([b.c.viewState().appToasts, b.x.calls.at(-1)]).toEqual([[{ text: "The app's window closed unexpectedly.", tone: "error" }], "close plants s1"]);
  b.c.stop();
});

test("no way to show a page here (no binary, or it ends at once): said in words, with the main agent's console in the browser when its address is known", async () => {
  const words = "This app is a web page of its own. This computer can't show it in a window: the web view (WebKitGTK) is missing or did not start.";
  // No binary.
  const a = setup({ webview: false });
  await a.open();
  expect([a.texts(), a.buttons()]).toEqual([[`${words} It opens in the browser instead.`], [["html#browser", "Open in the browser"]]]);
  // Nothing shows it, so it is not held open at the main daemon.
  expect(a.x.calls).toEqual(["open plants - -", "close plants s1"]);
  await a.press("html#browser");
  expect(a.x.opened).toEqual(["http://mo.example:4100/#apps/plants"]);
  a.x.openOk = false;
  await a.press("html#browser");
  expect(a.c.viewState().appToasts).toEqual([{ text: "Nothing on this computer opens it.", tone: "error" }]);
  // It ends at once (WebKitGTK is not installed: the loader refuses the binary), or cannot be started at all.
  for (const o of [{ mode: "exit" }, { webview: "throws" as const }]) {
    const b = setup(o);
    await b.open();
    await until(() => b.buttons().length === 1, "the way to the browser");
    expect([b.texts(), b.buttons(), b.x.calls.at(-1)]).toEqual([[`${words} It opens in the browser instead.`], [["html#browser", "Open in the browser"]], "close plants s1"]);
    // Chosen again: tried again.
    await b.c.select("plants");
    await until(() => b.x.urls.length === 2 && b.buttons().length === 1, "tried again");
  }
  // No address of the main daemon's console: the note alone.
  for (const main of [null, "", "ws://mo.example", "javascript:alert(1)"]) {
    const d = setup({ webview: false, main });
    await d.open();
    expect([main, d.texts(), d.buttons()]).toEqual([main, [`${words} Open it in the web console or on the phone.`], []]);
  }
  // A hub's address keeps its instance.
  const h = setup({ webview: false, main: "https://hub.example/i/home/" });
  await h.open();
  await h.press("html#browser");
  expect(h.x.opened).toEqual(["https://hub.example/i/home/#apps/plants"]);
});

test("the link came back: the same window stays, with the ticket asked for again; another ticket is another window", async () => {
  const { c, x, open, shown } = setup({ page: HELLO });
  await open();
  await shown();
  c.sync(true);
  await Bun.sleep(30);
  expect([x.calls.at(-1), x.wins.length, alive(x.wins[0]!.pid)]).toEqual([`open plants - ${TICKET}`, 1, true]);
  x.ticket = "u".repeat(32);
  c.sync(true);
  await until(() => x.wins.length === 2, "a window for the new ticket");
  await until(() => !alive(x.wins[0]!.pid), "the old one gone");
  expect(x.urls[1]).toBe(`http://127.0.0.1:4100/api/node/apps/view/_/plants/${"u".repeat(32)}/index.html`);
  c.stop();
});

test("every text of an HTML app's place in the window is translated", () => {
  for (const lang of ["zh-TW", "zh-CN", "ja"] as const) {
    const t = tr(lang);
    for (const text of ["Web page", "Shown in its own window.", "Opening its own window…", "Bring it back", "Open it again", "Open in the browser", "Shown in its own window, which is closed now.",
      "It opens in the browser instead.", "The app's window closed unexpectedly.", "Not connected."]) expect([lang, text, t(text) !== text]).toEqual([lang, text, true]);
  }
  expect(existsSync(join(import.meta.dir, "fake-webview.ts"))).toBe(true);
});
