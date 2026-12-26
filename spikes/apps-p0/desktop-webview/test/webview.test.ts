// Direction (a), end to end: the demo app of ../html-isolation (the official App class) in the GTK window, the
// bridge over the window's stdin and stdout, and the same isolation checks, now in WebKitGTK.
// Run it on a display: ../tools/with-wayland.sh bun test …  or  ../tools/with-x11.sh bun test …
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createBridge } from "../../html-isolation/host/bridge.ts";
import { start, type Hit } from "../../html-isolation/server.ts";

setDefaultTimeout(60_000);
const bin = process.env.APP_WEBVIEW ?? join(import.meta.dir, "../../work/target-webview/debug/app-webview");
if (!existsSync(bin)) throw new Error(`${bin} is not built`);
const wanted = process.env.WAYLAND_DISPLAY ? "wayland" : "x11";

type Probe = { ok: true; value: unknown } | { ok: false; error: string };
interface Report { context: Record<string, unknown>; light: { structuredContent?: unknown }; missing: Probe; hostToView: { content?: { text: string }[] } | null; probes: Record<string, unknown> & { violations: string[] } }

let server: Awaited<ReturnType<typeof start>>;
beforeAll(async () => { server = await start(join(import.meta.dir, "../../html-isolation/apps")); });
afterAll(() => server?.stop());

test(`an HTML app in a GTK window on ${wanted}: it shows, the bridge works over stdio, the sandbox holds in WebKitGTK`, async () => {
  const opened = await fetch(`${server.url}/api/apps/demo/open?mode=webview`, { method: "POST", headers: { cookie: "uq_dev=secret" } }).then((r) => r.json()) as { url: string; external: string };
  const from = server.hits.length;
  const started = performance.now();
  const child = Bun.spawn([bin, server.url + opened.url, "客廳"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const send = (o: unknown): void => { child.stdin.write(JSON.stringify(o) + "\n"); void child.stdin.flush(); };
  let report: Report | null = null, ready: { backend: string; ms: number } | null = null, firstRpc = 0;
  const actions: unknown[] = [], messages: string[] = [], refused: string[] = [];
  const bridge = createBridge({
    context: () => ({ theme: "dark", locale: "zh-TW", platform: "desktop", displayMode: "fullscreen" }),
    async action(name, args) {
      if (name === "probe-config") return { content: [{ type: "text", text: "" }], structuredContent: { external: opened.external } };
      if (name === "probe-report") { report = args as unknown as Report; return { content: [{ type: "text", text: "ok" }] }; }
      if (name !== "toggle-light") throw new Error(`no action "${name}" in this app`);
      actions.push({ name, args });
      return { content: [{ type: "text", text: "" }], structuredContent: { state: "off" } };
    },
    async message(text) { messages.push(text); },
  }, (m) => send({ t: "rpc", message: m }));
  void (async () => {
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += new TextDecoder().decode(chunk);
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        let m: { t?: string; message?: unknown; url?: string; backend?: string; ms?: number };
        try { m = JSON.parse(line); } catch { continue; }
        if (m.t === "ready") ready = { backend: m.backend!, ms: m.ms! };
        if (m.t === "rpc") { firstRpc ||= performance.now() - started; bridge.receive(m.message); }
        if (m.t === "navigate") refused.push(m.url!);
      }
    }
  })();
  for (let i = 0; i < 300 && !report; i++) await Bun.sleep(100);
  const err = report ? "" : await new Response(child.stderr).text().catch(() => "");
  expect([report !== null, err.slice(-600)]).toEqual([true, ""]);
  expect(ready!.backend).toBe(wanted);
  const p = report!.probes;
  const blocked = (x: unknown): boolean => (x as Probe).ok === false;
  expect(p.origin).toBe("null");
  for (const k of ["cookie", "localStorage", "fetchApi", "fetchApiNoCors", "xhr", "webSocket", "eventSource", "fetchExternal", "fetchOwnFile"]) expect([k, blocked(p[k])]).toEqual([k, true]);
  expect([p.imgApi, p.scriptApi, p.imgExternal]).toEqual(["error", "error", "error"]);
  expect(server.hits.slice(from).filter((h: Hit) => !h.via.startsWith("view:"))).toEqual([]);
  expect([p.classicScript, p.inlineScript, p.moduleScript, p.css, p.image]).toEqual([true, true, true, "yes", true]);
  expect(report!.context).toMatchObject({ platform: "desktop" });
  expect(report!.light.structuredContent).toEqual({ state: "off" });
  expect(report!.missing).toMatchObject({ ok: false });
  expect(actions).toEqual([{ name: "toggle-light", args: { entity: "light.living" } }]);
  expect(messages).toEqual(["幫我把客廳切到電影模式"]);
  expect(report!.hostToView?.content?.[0]?.text).toBe("hello from the host");

  // The page tries to leave its folder: the window refuses and says where it wanted to go.
  const before = server.hits.length;
  send({ t: "eval", script: "location.href = '/api/secret'" });
  for (let i = 0; i < 30 && !refused.length; i++) await Bun.sleep(100);
  expect(refused).toEqual([`${server.url}/api/secret`]);
  expect(server.hits.slice(before)).toEqual([]);

  const rss = Number(/VmRSS:\s+(\d+)/.exec(await Bun.file(`/proc/${child.pid}/status`).text())?.[1] ?? 0);
  // WebKitGTK's own processes (web content, network) are this window's children.
  const kids = (await Bun.$`ps -o rss=,comm= --ppid ${child.pid}`.nothrow().text()).trim().split("\n").filter(Boolean).map((l) => l.trim().split(/\s+/));
  console.log(`[${wanted}] window ready in ${ready!.ms.toFixed(0)} ms, first bridge message after ${firstRpc.toFixed(0)} ms; RSS ${(rss / 1024).toFixed(0)} MB + ${kids.map(([k, n]) => `${n} ${(Number(k) / 1024).toFixed(0)} MB`).join(", ")}`);
  console.log(`[${wanted}] probes: cookie=${JSON.stringify(p.cookie)} localStorage=${JSON.stringify(p.localStorage)}`);
  send({ t: "close" });
  await child.exited;
});
