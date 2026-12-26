// The desktop app's API client against a real node and main daemon (fake provider and platform; no window).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeClient, locateNode, type LiveEvent } from "../src/client.ts";
import { cleanup, cleanups, pairedNode, waitFor } from "./pair.ts";

process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-desktop-xdg-"));
afterEach(cleanup);

test("status, Disconnect / Connect, chat with live events, and an approval at the computer", async () => {
  const p = await pairedNode();
  const client = await locateNode(p.nodeDir);
  expect(client).toBeInstanceOf(NodeClient);
  expect(await client.status()).toMatchObject({ computer: p.computer, linked: true, access: "connected", approvals: [] });

  const events: LiveEvent[] = [];
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  void client.events((e) => { if (String(e.channelKey ?? "").startsWith("computer:")) events.push(e); }, ac.signal, 200);
  await Bun.sleep(300);

  expect((await client.setAccess("disconnect")).access).toBe("disconnected");
  // Chat still works while disconnected.
  expect((await client.chatSend("hello desk")).key).toBe(`computer:${p.computer}`);
  await waitFor(() => events.some((e) => e.type === "console" && String(e.text).includes("echo: hello desk")), 10_000, "live reply");
  await waitFor(async () => (await client.chatHistory()).entries.some((e) => e.kind === "assistant"), 10_000, "history");
  expect((await client.setAccess("connect")).access).toBe("connected");
  await waitFor(() => p.main.nodes.linkOf(p.computer)!.access() === "connected", 5000, "the main daemon sees it connected");

  // A worker's approval, answered at the computer.
  const r = await p.main.manager.startWorker("global", { name: "w1", profile: "main", computer: p.computer, task: "perm install", wait: false });
  await waitFor(async () => (await client.status()).approvals.length === 1, 10_000, "approval here");
  const a = (await client.status()).approvals[0]!;
  await client.answer(a.id, a.options.findIndex((o) => /allow/i.test(o)));
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("allowed install");
  expect((await client.status()).workers.map((w) => w.name)).toEqual(["w1"]);

  // Kill: disconnected, workers stopped.
  const k = await client.kill();
  expect(k.access).toBe("disconnected");
}, 60_000);

test("a node that is not running is a clear error", async () => {
  await expect(locateNode(mkdtempSync(join(tmpdir(), "uq-desktop-none-")))).rejects.toThrow(/no UniQlaw daemon is running/);
});

test("the main agent's apps through the node: list, open, press, events, pin, a file, delete", async () => {
  const p = await pairedNode();
  const { AppStore } = await import("../../apps/src/store.ts");
  new AppStore({ projectDir: p.mainDir }).save("desk", {
    manifest: { name: "Desk", actions: { note: { type: "state", patch: [{ op: "add", path: "/notes/-", value: "{{params.text}}" }], toast: "Noted" } } },
    ui: [{ id: "root", component: "Column", children: ["add"] }, { id: "add", component: "Button", child: "add_t", action: { event: { name: "note" } } }, { id: "add_t", component: "Text", text: "Add" }],
    data: { notes: [] },
  });
  const client = await locateNode(p.nodeDir);
  const events: LiveEvent[] = [];
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  void client.events((e) => { if (e.type === "app") events.push(e); }, ac.signal, 200);
  await Bun.sleep(300);

  expect((await client.apps()).apps).toMatchObject([{ id: "desk", name: "Desk", pinned: false }]);
  const open = await client.appOpen("desk");
  expect(open).toMatchObject({ sub: expect.any(String), app: { id: "desk", seq: 1, data: { notes: [] } } });
  expect((await client.appOpen("desk", open.sub)).sub).toBe(open.sub);
  expect(await client.appAction("desk", "note", { text: "hi" })).toMatchObject({ run: expect.any(String), toast: "Noted" });
  await waitFor(() => events.some((e) => e.op === "data"), 5000, "the change, live");
  expect(events.find((e) => e.op === "data")).toMatchObject({ app: "desk", link: expect.any(String) });
  expect((await client.appGet("desk")).app.data).toEqual({ notes: ["hi"] });
  // A run that fails is an error with what the daemon said.
  expect(client.appAction("desk", "nope", {})).rejects.toThrow(/nope|no action|unknown/i);
  expect(client.appGet("gone")).rejects.toThrow(/no app/);
  expect(client.appImage("desk", "https://example.invalid/x.png")).rejects.toThrow();

  const file = join(p.nodeDir, "bill.txt");
  writeFileSync(file, "a bill");
  expect(await client.appFile("desk", file)).toMatchObject({ name: "bill.txt", size: 6, file: expect.any(String) });
  expect((await client.appPin("desk", true)).pinned).toBe(true);
  expect((await client.apps()).apps[0]!.pinned).toBe(true);
  await client.appClose("desk", open.sub);
  await client.appDelete("desk");
  expect((await client.apps()).apps).toEqual([]);
});
