// The host's half of the bridge an HTML app talks over, with a host that remembers what it was asked.
import { expect, test } from "bun:test";
import { BRIDGE_MESSAGE_MAX, BRIDGE_PROTOCOL, createBridge, folderOf, insideFolder, topDocumentShim, type BridgeHost, type BridgeJson, type Rpc } from "../src/app/apps-bridge.ts";

function setup(more: Partial<BridgeHost> = {}) {
  const x = { data: { n: 1 } as BridgeJson, theme: "dark" as "dark" | "light", actions: [] as [string, unknown][], messages: [] as string[], links: [] as string[], sizes: [] as unknown[], out: [] as Rpc[] };
  const host: BridgeHost = {
    context: () => ({ theme: x.theme, locale: "zh-TW", platform: "web", width: 640 }),
    data: () => x.data,
    action: async (name, args) => { x.actions.push([name, args]); if (name === "nope") return { ok: false, error: 'the app "a" has no action "nope"' }; x.data = { n: 2 }; return { ok: true, toast: "Done" }; },
    message: async (t) => { x.messages.push(t); },
    setState: async (d) => { x.data = d; },
    openLink: (u) => { x.links.push(u); },
    resize: (s) => { x.sizes.push(s); },
    ...more,
  };
  const b = createBridge(host, (m) => x.out.push(m));
  const ask = async (method: string, params: Record<string, unknown> = {}, id: number | string = x.out.length + 100): Promise<Rpc> => {
    b.receive({ jsonrpc: "2.0", id, method, params });
    for (let i = 0; i < 20 && !x.out.some((m) => m.id === id); i++) await Promise.resolve();
    return x.out.find((m) => m.id === id)!;
  };
  return { x, b, ask };
}

test("a page says hello, gets where it is and the app's data, and is told when the data changes", async () => {
  const { x, b, ask } = setup();
  const init = await ask("ui/initialize", { protocolVersion: BRIDGE_PROTOCOL, appInfo: { name: "a", version: "1" }, appCapabilities: {} });
  expect(init.result).toMatchObject({ protocolVersion: BRIDGE_PROTOCOL, hostInfo: { name: "uniqlaw" }, hostCapabilities: { serverTools: {}, message: { text: {} }, openLinks: {}, viewState: { maxBytes: 1_000_000 } },
    hostContext: { theme: "dark", locale: "zh-TW", platform: "web", displayMode: "inline", containerDimensions: { width: 640 }, viewState: { n: 1 } } });
  // Nothing is told before the page says it is ready.
  b.dataChanged();
  expect(x.out.length).toBe(1);
  b.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  expect(b.ready).toBe(true);
  expect(x.out.slice(1).map((m) => m.method)).toEqual(["ui/notifications/tool-input", "ui/notifications/tool-result"]);
  expect(x.out[2]!.params).toMatchObject({ structuredContent: { data: { n: 1 } } });
  x.data = { n: 5 };
  b.dataChanged();
  expect(x.out.slice(3)).toEqual([{ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { viewState: { n: 5 } } },
    { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "ok" }], structuredContent: { data: { n: 5 } } } }]);
  x.theme = "light";
  b.contextChanged();
  expect(x.out.at(-1)).toMatchObject({ method: "ui/notifications/host-context-changed", params: { theme: "light" } });
  // Data that is not an object can't be a view state; it still comes with each result.
  x.data = [1, 2];
  expect((await ask("ui/initialize")).result).toMatchObject({ hostContext: { viewState: null } });
});

test("tools/call runs an action of the manifest; one that fails is a result that says so", async () => {
  const { x, ask } = setup();
  expect((await ask("tools/call", { name: "water", arguments: { plant: "fern" } })).result).toEqual({ content: [{ type: "text", text: "Done" }], structuredContent: { data: { n: 2 } } });
  expect(x.actions).toEqual([["water", { plant: "fern" }]]);
  expect((await ask("tools/call", { name: "nope" })).result).toEqual({ content: [{ type: "text", text: 'the app "a" has no action "nope"' }], isError: true });
  expect((await ask("tools/call", {})).error).toMatchObject({ code: -32602 });
  // A host that throws: an error answer, not a hang.
  const broken = setup({ action: async () => { throw new Error("the daemon is away"); } });
  expect((await broken.ask("tools/call", { name: "x" })).error).toEqual({ code: -32000, message: "the daemon is away" });
});

test("a message, a link, the page's state and its size", async () => {
  const { x, b, ask } = setup();
  expect((await ask("ui/message", { role: "user", content: [{ type: "text", text: " What stands out? " }, { type: "image", data: "…" }, { type: "text", text: "x".repeat(BRIDGE_MESSAGE_MAX) }] })).result).toEqual({});
  expect(x.messages[0]!.startsWith("What stands out? \n")).toBe(true);
  expect(x.messages[0]!.length).toBe(BRIDGE_MESSAGE_MAX);
  expect((await ask("ui/message", { content: [] })).error).toMatchObject({ code: -32602 });
  expect((await ask("ui/open-link", { url: "https://example.test/a" })).result).toEqual({});
  // Only http(s): not a script, not a file, not an app's own scheme.
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "intent://x", "data:text/html,x", ""]) expect((await ask("ui/open-link", { url })).result).toEqual({ isError: true });
  expect(x.links).toEqual(["https://example.test/a"]);
  expect((await ask("ui/set-view-state", { state: { saved: true } })).result).toEqual({});
  expect(x.data).toEqual({ saved: true });
  expect((await ask("ui/set-view-state", { state: null })).result).toEqual({});
  expect(x.data).toEqual({});
  expect((await ask("ui/set-view-state", { state: [1] })).error).toMatchObject({ code: -32602 });
  b.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 420, width: "wide" } });
  expect(x.sizes).toEqual([{ height: 420 }]);
  expect((await ask("ui/request-display-mode", { mode: "fullscreen" })).result).toEqual({ mode: "inline" });
  expect((await ask("ui/update-model-context", { content: [] })).result).toEqual({});
  expect((await ask("resources/read", { uri: "ui://x" })).error).toMatchObject({ code: -32601 });
});

test("what is not JSON-RPC is ignored, and a page can't pile up requests", async () => {
  let started = 0;
  const { x, b } = setup({ action: () => { started++; return new Promise(() => {}); } });
  for (const junk of [null, "hi", 5, [], { jsonrpc: "1.0", method: "ui/initialize", id: 1 }, { jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: {}, method: "ui/initialize" }]) b.receive(junk);
  expect(x.out).toEqual([]);
  for (let i = 0; i < 40; i++) b.receive({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "slow" } });
  await Promise.resolve();
  expect(started).toBe(32);
  expect(x.out.length).toBe(8);
  expect(x.out[0]!.error).toEqual({ code: -32000, message: "too many requests at once" });
});

test("a page that is the top document stays in its own folder", () => {
  const folder = "https://c.test/i/home/api/apps/plants/view/TICKET/";
  expect(folderOf(`${folder}index.html?x=1#/a/b`)).toBe(folder);
  expect(folderOf(`${folder}img/a.png`)).toBe(`${folder}img/`);
  for (const ok of [`${folder}index.html`, `${folder}`, `${folder}img/a.png?v=2`, `${folder}index.html#top`, "about:blank"]) expect([ok, insideFolder(ok, folder)]).toEqual([ok, true]);
  for (const bad of ["https://c.test/api/apps", "https://c.test/i/home/api/apps/plants/view/OTHER/index.html", `${folder}../../../secret`, `${folder}%2e%2e/%2e%2e/x`, `${folder}a%2f..%2f..%2fx`, `${folder}a\\..\\x`,
    "https://evil.test/", `https://c.test.evil.test/i/home/api/apps/plants/view/TICKET/`, "javascript:alert(1)", "file:///etc/passwd", `${folder.slice(0, -1)}`, "intent://x"]) expect([bad, insideFolder(bad, folder)]).toEqual([bad, false]);
  expect(insideFolder(`${folder}x`, folder.slice(0, -1))).toBe(false);
  const shim = topDocumentShim("window.ReactNativeWebView.postMessage(text)");
  expect(shim).toContain("window.ReactNativeWebView.postMessage(text)");
  expect(() => new Function(shim)).not.toThrow();
});
