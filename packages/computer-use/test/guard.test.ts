// The Guard over a stand-in driver process: permission before anything is sent, one open connection, no action twice.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, Guard, screenLocked, type ActionRecord, type PermissionAnswer, type PermissionRequest } from "../src/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function setup(o: { headed?: boolean; own?: boolean; answer?: (r: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>; idleMs?: number; callMs?: number; askMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-guard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "calls.jsonl");
  const asked: PermissionRequest[] = [], records: ActionRecord[] = [];
  const g = new Guard({ descriptor: agentDesktop, log: silentLogger, settings: { command: [process.execPath, join(import.meta.dir, "fake-driver.ts")], env: { FAKE_LOG: file }, ...(o.headed ? { headed: true } : {}), ...(o.own ? { own: true } : {}) },
    ask: async (_c, r) => { asked.push(r); return await o.answer?.(r) ?? { behavior: "allow" }; }, record: (r) => records.push(r),
    ...(o.idleMs ? { idleMs: o.idleMs } : {}), ...(o.callMs ? { callMs: o.callMs } : {}), ...(o.askMs ? { askMs: o.askMs } : {}) });
  cleanups.push(() => g.close());
  await g.start(() => undefined);
  const calls = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; headed: boolean; tool: string; args: Record<string, unknown> }) : []);
  const call = async (tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const r = await g.call("tg:1", tool, args, signal ? { signal } : {});
    const text = (r.content[0] as { text: string }).text;
    let json: any; try { json = JSON.parse(text); } catch { /* a plain message */ }
    return { r, text, json };
  };
  return { g, asked, records, calls, call };
}
const batch = (...e: [string, string][]) => ({ commands_json: JSON.stringify(e.map(([command, ref_id]) => ({ command, args: { ref_id } }))) });

test("only known tools are listed, without the arguments that write files", async () => {
  const { g, call, calls } = await setup();
  expect(g.tools.map((t) => t.name)).toEqual(["desktop_snapshot", "desktop_click", "desktop_scroll", "desktop_scroll_to", "desktop_type", "desktop_mouse_click", "desktop_screenshot", "desktop_batch"]);
  expect(Object.keys(g.tools.find((t) => t.name === "desktop_screenshot")!.inputSchema.properties!)).toEqual(["app", "screen"]);
  expect((await call("desktop_screenshot", { output_path: "/home/u/.bashrc" })).text).toContain("no argument output_path");
  expect((await call("desktop_batch", { commands_json: JSON.stringify([{ command: "screenshot", args: { "output-path": "/x" } }]) })).text).toContain("no argument output-path");
  expect((await call("desktop_batch", { commands_json: JSON.stringify([{ command: "sandbox-exec", args: {} }]) })).text).toContain("not available");
  expect((await call("desktop_sandbox_exec")).text).toContain("not available");
  expect(calls()).toEqual([]);
});

test("one process serves every call; images pass, the second copy of the data doesn't", async () => {
  const { call, calls } = await setup();
  await call("desktop_snapshot", { app: "Forms" });
  const shot = await call("desktop_screenshot");
  expect(shot.r.content[1]).toEqual({ type: "image", data: "aGk=", mimeType: "image/png" });
  expect((await call("desktop_click", { ref_id: "@s1:ok" })).r.structuredContent).toBeUndefined();
  expect(new Set(calls().map((c) => c.pid)).size).toBe(1);
});

test("the permission request says what the element is, in one line; the log has no typed text", async () => {
  const { call, asked, records } = await setup();
  await call("desktop_snapshot", { app: "Forms" });
  await call("desktop_click", { ref_id: "@s1:popover" });
  await call("desktop_type", { ref_id: "@s1:text", text: "hunter2" });
  await call("desktop_mouse_click", { xy: "10,20" });
  await call("desktop_click", { ref_id: "@s9:ok" });
  expect(asked[1]).toMatchObject({ tool: "mcp__agent-desktop__desktop_click", input: { kind: "input", target: { role: "menuitem", element: "Delete all", app: "Forms", window: "Form" }, args: { ref_id: "@s1:popover" } } });
  expect(asked[2]!.input).toMatchObject({ args: { text: "hunter2" } }); // the person deciding sees it
  expect(asked[3]!.input).toMatchObject({ target: { element: "none: input at a bare point", point: "10,20" } });
  expect((asked[4]!.input.target as { element: string }).element).toStartWith("unknown (@s9:ok");
  expect(records[2]!.steps).toEqual([{ tool: "desktop_type", kind: "input", role: "textfield", element: "Mail", app: "Forms", window: "Form", chars: 7 }]);
  expect(JSON.stringify(records)).not.toContain("hunter2");
  expect(records[2]!.outcome).toEqual({ ok: true, delivery: "delivered_verified" });
});

test("a denied call sends nothing; in a batch every step is asked first, and one refusal stops all of it", async () => {
  const { call, calls, asked, records } = await setup({ answer: (r) => ((r.input.args as { ref_id?: string }).ref_id === "@s1:popover" ? { behavior: "deny", message: "denied by operator" } : { behavior: "allow" }) });
  expect((await call("desktop_click", { ref_id: "@s1:popover" })).text).toBe("denied by operator. Nothing was done.");
  const r = await call("desktop_batch", batch(["click", "@s1:ok"], ["click", "@s1:popover"], ["click", "@s1:ok"]));
  expect(r.text).toBe("Step 2 (desktop_click): denied by operator. Nothing was done.");
  expect(asked.slice(1).map((a) => [a.tool, a.input.step])).toEqual([["mcp__agent-desktop__desktop_click", "1 of 3"], ["mcp__agent-desktop__desktop_click", "2 of 3"]]);
  expect(calls()).toEqual([]);
  expect(records.map((x) => [x.decision, x.deniedStep])).toEqual([["deny", undefined], ["deny", 2]]);
});

test("headed: a click the pointer can't be proven to hit is sent once more, as an accessibility action", async () => {
  const { call, calls, asked, records } = await setup({ headed: true });
  const r = await call("desktop_click", { ref_id: "@s1:popover" });
  expect(r.json.data.via).toBe("semantic");
  expect(calls().map((c) => [c.headed, c.args.timeout_ms])).toEqual([[true, 500], [false, undefined]]);
  expect(asked).toHaveLength(1);
  expect(records[0]!.fallbacks).toBe(1);
});

test("headed: when the accessibility action is refused too, the answer is why the click was", async () => {
  const { call, calls } = await setup({ headed: true });
  expect((await call("desktop_click", { ref_id: "@s1:stuck" })).json.error.code).toBe("TIMEOUT");
  expect(calls()).toHaveLength(2);
});

test("headed: a dialog the driver can't find on the display is clicked through the accessibility tree", async () => {
  const { call, records } = await setup({ headed: true });
  expect((await call("desktop_click", { ref_id: "@s1:covered" })).json.data.via).toBe("semantic");
  expect(records[0]!.fallbacks).toBe(1);
});

test("on the agents' own screen: the accessibility action first, then the pointer, then the element's middle; the same in a batch", async () => {
  const { call, calls, records } = await setup({ headed: true, own: true });
  const via = async (ref: string) => { const n = calls().length; const r = await call("desktop_click", { ref_id: `@s1:${ref}` }); return [r.json.ok, calls().slice(n).map((c) => `${c.headed ? "pointer" : "semantic"} ${c.tool.slice(8)}`)]; };
  expect(await via("ok")).toEqual([true, ["semantic click"]]);
  expect(await via("row")).toEqual([true, ["semantic click", "pointer click"]]);
  expect(await via("oddrow")).toEqual([true, ["semantic click", "pointer click", "pointer get", "pointer mouse_click"]]);
  expect(calls().at(-1)!.args).toEqual({ xy: "60,25" });
  expect(await via("gone")).toEqual([false, ["semantic click"]]);
  // A menu entry (as the last reading showed it): the pointer first.
  await call("desktop_snapshot", { app: "Forms" });
  expect(await via("popover")).toEqual([true, ["pointer click", "semantic click"]]);
  const n = calls().length;
  const list = (...e: [string, string][]) => ({ commands_json: JSON.stringify(e.map(([command, ref_id]) => ({ command, args: { ref_id } }))) });
  const r = await call("desktop_batch", list(["type", "@s1:text"], ["click", "@s1:row"], ["type", "@s1:text"], ["type", "@s1:text"], ["click", "@s1:gone"], ["click", "@s1:ok"]));
  expect(calls().slice(n).map((c) => `${c.headed ? "pointer" : "semantic"} ${c.tool.slice(8)}`)).toEqual(["pointer batch", "semantic click", "pointer click", "pointer batch", "semantic click"]);
  expect(r.json.data).toMatchObject({ total_entries: 6, completed_entries: 5, not_started_entries: 1 });
  expect(r.json.data.results.map((x: { index: number; ok: boolean }) => [x.index, x.ok])).toEqual([[0, true], [1, true], [2, true], [3, true], [4, false]]);
  expect(records.at(-1)!.outcome).toMatchObject({ ok: false, code: "STALE_REF" });
});

/** What a click on the agents' own screen sends, when the driver's pointer click ends with these answers in turn ("ok" after them). */
async function ownClicks(role: string, pointer: { delivery: string; kind?: string }[], args: Record<string, unknown> = {}, tool = "desktop_click") {
  const sent: string[] = [], turns = [...pointer];
  const answer = (x: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(x) }] });
  const failed = (code: string, delivery: string, details = {}) => ({ command: "click", ok: false, error: { code, message: code, suggestion: "retry once", recovery: { retryable: true }, details, disposition: { delivery } } });
  const { result } = await agentDesktop.run!(tool, tool === "desktop_batch" ? batch(["click", "@s1:e9"], ["click", "@s1:e10"]) : { ref_id: "@s1:e9", ...args },
    async (t, a) => {
      sent.push(`pointer ${t.slice(8)}${a.timeout_ms === undefined ? "" : ` ${a.timeout_ms}`}`);
      if (t === "desktop_get") return answer({ ok: true, data: { value: { x: 0, y: 0, width: 10, height: 10 } } });
      const turn = turns.shift();
      return answer(turn ? failed("TIMEOUT", turn.delivery, { kind: turn.kind ?? "deadline", timeout_ms: a.timeout_ms, ...(turn.kind ? { physical_delivery_started: false } : {}) }) : { command: "click", ok: true, data: {} });
    },
    async (_t, a) => { sent.push(`semantic ${a.timeout_ms}`); return answer(role === "option" ? failed("POLICY_DENIED", "not_delivered") : { command: "click", ok: true, data: {} }); },
    { own: true, role: () => role });
  return { sent, json: JSON.parse((result.content[0] as { text: string }).text) };
}

test("on the agents' own screen a menu entry gets the time a click there takes at once", async () => {
  for (const role of ["menu", "menuitem", "menubar"]) expect((await ownClicks(role, [])).sent).toEqual(["pointer click 2000"]);
  expect((await ownClicks("menuitem", [], { timeout_ms: 1000 })).sent).toEqual(["pointer click 1000"]);
  // Nothing sent in that time: the wait the tool normally has. Refused: the accessibility action.
  expect((await ownClicks("menuitem", [{ delivery: "not_delivered" }])).sent).toEqual(["pointer click 2000", "pointer click 5000"]);
  expect((await ownClicks("menuitem", [{ delivery: "not_delivered", kind: "hit_test_unproven" }])).sent).toEqual(["pointer click 2000", "semantic undefined"]);
});

test("on the agents' own screen the pointer after a refused accessibility action isn't given up after 500 ms", async () => {
  const slow = await ownClicks("option", [{ delivery: "not_delivered" }]);
  expect([slow.json.ok, slow.sent]).toEqual([true, ["semantic 5000", "pointer click 500", "pointer click 5000"]]);
  expect((await ownClicks("option", [{ delivery: "not_delivered" }], { timeout_ms: 800 })).sent).toEqual(["semantic 800", "pointer click 500", "pointer click 800"]);
  expect((await ownClicks("option", [{ delivery: "not_delivered" }, { delivery: "not_delivered", kind: "hit_test_unproven" }])).sent).toEqual(["semantic 5000", "pointer click 500", "pointer click 5000", "pointer get", "pointer mouse_click"]);
});

test("a click that may have been sent is not repeated, and the agent is told to read the screen", async () => {
  for (const delivery of ["unknown", "delivery_uncertain"]) {
    for (const [role, sent] of [["menuitem", ["pointer click 2000"]], ["option", ["semantic 5000", "pointer click 500"]]] as const) {
      const r = await ownClicks(role, [{ delivery }]);
      expect(r.sent).toEqual([...sent]);
      expect(r.json.error).toMatchObject({ code: "TIMEOUT", disposition: { delivery }, suggestion: expect.stringMatching(/not known whether this click was sent.*read the screen again/) });
      expect(r.json.error.recovery).toBeUndefined();
    }
    // In a batch: it ends there.
    const b = await ownClicks("menuitem", [{ delivery }], {}, "desktop_batch");
    expect(b.sent).toHaveLength(1);
    expect(b.json.data).toMatchObject({ not_started_entries: 1, results: [{ ok: false, error: { suggestion: expect.stringContaining("not known") } }] });
  }
  // Known not to be sent: the driver's own words.
  expect((await ownClicks("menuitem", [{ delivery: "not_delivered" }, { delivery: "not_delivered" }])).json.error.suggestion).toBe("retry once");
});

test("headed: no other failure is sent again as a click of another kind", async () => {
  const { call, calls } = await setup({ headed: true });
  for (const [ref, code] of [["gone", "STALE_REF"], ["unsure", "TIMEOUT"]] as const) expect((await call("desktop_click", { ref_id: `@s1:${ref}` })).json.error.code).toBe(code);
  expect(calls().map((c) => c.headed)).toEqual([true, true]);
  // Not ready in 500 ms: the wait the tool normally has, by the pointer.
  expect((await call("desktop_click", { ref_id: "@s1:slow" })).json.data.via).toBe("pointer");
  expect(calls().slice(2).map((c) => [c.headed, c.args.timeout_ms])).toEqual([[true, 500], [true, 5000]]);
});

test("without headed there is no second attempt", async () => {
  const { call, calls } = await setup();
  await call("desktop_click", { ref_id: "@s1:gone" });
  expect(calls()).toHaveLength(1);
});

test("headed batch: the fallback happens in place and the rest goes on; done steps aren't repeated", async () => {
  const { call, calls, records } = await setup({ headed: true });
  const r = await call("desktop_batch", batch(["click", "@s1:ok"], ["click", "@s1:popover"], ["click", "@s2:ok"]));
  expect(r.json.data).toMatchObject({ total_entries: 3, completed_entries: 3, not_started_entries: 0 });
  expect(r.json.data.results.map((x: any) => [x.index, x.ok, x.data.ref, x.data.via])).toEqual([[0, true, "@s1:ok", "pointer"], [1, true, "@s1:popover", "semantic"], [2, true, "@s2:ok", "pointer"]]);
  expect(records[0]).toMatchObject({ fallbacks: 1, outcome: { ok: true } });
  const sent = calls().filter((c) => c.tool === "desktop_batch").map((c) => (JSON.parse(String(c.args.commands_json)) as { args: { ref_id: string } }[]).map((e) => e.args.ref_id));
  expect(sent).toEqual([["@s1:ok", "@s1:popover", "@s2:ok"], ["@s2:ok"]]);
});

test("a batch whose time runs out during the fallback is not a success", async () => {
  const answer = (o: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }] });
  const refused = { command: "click", ok: false, error: { code: "TIMEOUT", disposition: { delivery: "not_delivered" }, details: { kind: "hit_test_unproven", physical_delivery_started: false } } };
  const sent: string[] = [];
  const { result } = await agentDesktop.run!("desktop_batch", { ...batch(["click", "@s1:popover"], ["click", "@s2:ok"]), timeout_ms: 200 },
    async (tool) => { sent.push(tool); return answer(tool === "desktop_batch" ? { command: "batch", ok: true, data: { results: [refused], stopped: { index: 0 } } } : refused); },
    async () => { await Bun.sleep(250); return answer({ command: "click", ok: true }); });
  expect(result.isError).toBe(true);
  expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ ok: false, data: { completed_entries: 1, not_started_entries: 1, stopped_by: { code: "TIMEOUT" } } });
  expect(agentDesktop.outcome(result).ok).toBe(false);
  expect(sent).toEqual(["desktop_batch", "desktop_click"]);
});

test("a click refused after the batch's time is over is not tried again", async () => {
  const answer = (x: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(x) }] });
  const refused = { command: "click", ok: false, error: { code: "TIMEOUT", disposition: { delivery: "not_delivered" }, details: { kind: "hit_test_unproven", physical_delivery_started: false } } };
  const run = async (batchMs: number, clickMs: number) => {
    const sent: [string, unknown][] = [];
    const { result } = await agentDesktop.run!("desktop_batch", { ...batch(["click", "@s1:popover"]), timeout_ms: 100 },
      async (tool, a) => { sent.push([tool, a.timeout_ms]); await Bun.sleep(tool === "desktop_batch" ? batchMs : clickMs); return answer(tool === "desktop_batch" ? { command: "batch", ok: true, data: { results: [refused], stopped: { index: 0 } } } : refused); },
      async () => { sent.push(["semantic", 0]); return answer({ command: "click", ok: true }); });
    return { sent, ok: agentDesktop.outcome(result).ok };
  };
  const late = await run(150, 0);
  expect([late.sent.map(([t]) => t), late.ok]).toEqual([["desktop_batch"], false]);
  const mid = await run(0, 150);
  expect([mid.sent.map(([t]) => t), mid.ok]).toEqual([["desktop_batch", "desktop_click"], false]);
  expect(mid.sent[1]![1] as number).toBeLessThanOrEqual(100);
});

test("a batch stops at a real failure, whatever stop_on_error says", async () => {
  for (const headed of [true, false]) {
    const { call, records } = await setup({ headed });
    const r = await call("desktop_batch", { ...batch(["click", "@s1:ok"], ["click", "@s1:gone"], ["click", "@s1:ok"]), stop_on_error: false });
    expect(r.json.data.results).toHaveLength(2);
    expect(records[0]!.outcome).toMatchObject({ ok: false, code: "STALE_REF" });
  }
});

test("a driver that dies in an action: unknown outcome, not repeated; the next call starts it again", async () => {
  const { call, calls, records } = await setup();
  const r = await call("desktop_click", { ref_id: "@s1:die" });
  expect(r.r.isError).toBe(true);
  expect(r.text).toContain("may or may not have happened");
  expect(records[0]!.outcome).toEqual({ ok: false, code: "outcome_unknown" });
  expect((await call("desktop_click", { ref_id: "@s1:ok" })).json.ok).toBe(true);
  expect(calls().map((c) => c.args.ref_id)).toEqual(["@s1:die", "@s1:ok"]);
  expect(new Set(calls().map((c) => c.pid)).size).toBe(2);
});

test("a driver that never answers is given up, and the next call doesn't go to it", async () => {
  const { call, calls } = await setup({ callMs: 1500, askMs: 200 });
  expect((await call("desktop_click", { ref_id: "@s1:hang" })).text).toContain("did not answer");
  expect((await call("desktop_click", { ref_id: "@s1:ok" })).json.ok).toBe(true);
  expect(new Set(calls().map((c) => c.pid)).size).toBe(2);
});

test("closed when idle, started again on demand", async () => {
  const { call, calls } = await setup({ idleMs: 100 });
  await call("desktop_click", { ref_id: "@s1:ok" });
  const pid = calls()[0]!.pid;
  const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
  for (let i = 0; i < 50 && !gone(); i++) await Bun.sleep(100);
  expect(gone()).toBe(true);
  expect((await call("desktop_click", { ref_id: "@s1:ok" })).json.ok).toBe(true);
});

test("the caller gave up while permission was asked: nothing is sent", async () => {
  const ac = new AbortController();
  const { call, calls, records } = await setup({ answer: () => { ac.abort(); return { behavior: "allow" }; } });
  expect((await call("desktop_click", { ref_id: "@s1:ok" }, ac.signal)).text).toContain("Nothing was done");
  expect(calls()).toEqual([]);
  expect(records[0]!.decision).toBe("cancelled");
});

test("permission for all steps of a batch has one time limit; then nothing is sent", async () => {
  const { call, calls, records } = await setup({ askMs: 150, answer: async () => { await Bun.sleep(100); return { behavior: "allow" }; } });
  expect((await call("desktop_batch", batch(["click", "@s1:ok"], ["click", "@s1:ok"], ["click", "@s1:ok"]))).text).toContain("No one answered");
  expect(calls()).toEqual([]);
  expect(records[0]!.decision).toBe("timeout");
});

test("calls go to the desktop one at a time", async () => {
  const { call, records } = await setup();
  await Promise.all([call("desktop_click", { ref_id: "@s1:ok" }), call("desktop_click", { ref_id: "@s1:ok" }), call("desktop_click", { ref_id: "@s1:ok" })]);
  expect(records.map((r) => r.outcome?.ok)).toEqual([true, true, true]);
});

test("a driver that can't start: no tools, and an error that says why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-guard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "fail"), "");
  const warned: string[] = [];
  const g = new Guard({ descriptor: agentDesktop, settings: { command: [process.execPath, join(import.meta.dir, "fake-driver.ts")], env: { FAKE_FAIL: join(dir, "fail"), FAKE_LOG: join(dir, "l") } },
    log: { ...silentLogger, warn: (_m, d) => { warned.push(JSON.stringify(d)); } }, ask: async () => ({ behavior: "allow" }) });
  cleanups.push(() => g.close());
  let told = false;
  await g.start(() => { told = true; });
  expect([told, g.tools.length]).toEqual([false, 0]);
  expect(warned.join()).toContain("no display");
});

test("what a request says about the screen: the element, or what is in front; a password isn't shown to anyone", async () => {
  const { call, asked, calls } = await setup();
  await call("desktop_snapshot", { app: "Forms" });
  await call("desktop_click", { ref_id: "@s1:ok" });
  expect(await asked.at(-1)!.screen!.facts()).toMatchObject({ desktop: "user", element: { role: "button" }, app: "Forms" });
  expect(await asked.at(-1)!.screen!.facts()).not.toHaveProperty("front");
  await call("desktop_type", { ref_id: "@s1:pw", text: "hunter2" });
  expect(JSON.stringify(asked.at(-1)!.input)).not.toContain("hunter2");
  expect(asked.at(-1)!.input).toMatchObject({ args: { text: "(7 characters for a password field)" } });
  expect(await asked.at(-1)!.screen!.facts()).toMatchObject({ passwordField: true });
  expect(calls().at(-1)!.args.text).toBe("hunter2");
  await call("desktop_click", { ref_id: "@s9:gone" });
  expect(await asked.at(-1)!.screen!.facts()).toMatchObject({ element: "unknown", front: { app: "Forms" } });
  await call("desktop_mouse_click", { xy: "3,4" });
  expect(await asked.at(-1)!.screen!.facts()).toMatchObject({ element: "none", front: { app: "Forms", window: expect.any(String) }, passwordField: true });
  // Pictures only where they are wanted.
  expect(asked.at(-1)!.screen!.picture).toBeUndefined();
  // While another action runs, the request does without: a look that gave up would end that action's connection.
  void call("desktop_click", { ref_id: "@s1:hang" });
  for (let i = 0; i < 200 && calls().at(-1)!.args.ref_id !== "@s1:hang"; i++) await Bun.sleep(10);
  const n = calls().length;
  expect(await asked.at(-2)!.screen!.facts()).not.toHaveProperty("front");
  expect(calls().length).toBe(n);
});

test("locked or not: what the system says, and nothing when it doesn't", async () => {
  const says = (o: Record<string, string>) => async (cmd: string[]) => Object.entries(o).find(([k]) => cmd.join(" ").includes(k))?.[1];
  expect(await screenLocked("linux", says({ "show-user 1000": "3\n", "show-session 3": "yes\n" }), 1000)).toBe(true);
  expect(await screenLocked("linux", says({ "show-user 1000": "3\n", "show-session 3": "no\n" }), 1000)).toBe(false);
  expect(await screenLocked("linux", says({}), 1000)).toBeUndefined();
  expect(await screenLocked("darwin", says({ ioreg: '  "IOConsoleLocked" = Yes' }))).toBe(true);
  expect(await screenLocked("win32", says({ tasklist: "INFO: No tasks are running" }))).toBe(false);
  expect(await screenLocked("win32", says({}))).toBeUndefined();
});
