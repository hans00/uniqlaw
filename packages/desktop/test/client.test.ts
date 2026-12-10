// The desktop app's API client against a real node and main daemon (fake provider and platform; no window).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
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
