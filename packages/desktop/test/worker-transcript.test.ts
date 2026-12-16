// The desktop app reads a worker's transcript on this computer with its own (local) credentials, and follows it
// live on /api/events by the worker's session key.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateNode, type LiveEvent } from "../src/client.ts";
import { cleanup, cleanups, pairedNode, waitFor } from "./pair.ts";

process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-desktop-xdg-"));
afterEach(cleanup);

test("a worker's transcript, read by the desktop's credentials; its live events carry the worker's session key", async () => {
  const p = await pairedNode();
  const client = await locateNode(p.nodeDir);
  const events: LiveEvent[] = [];
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  void client.events((e) => events.push(e), ac.signal, 200);
  await Bun.sleep(300);

  const r = await p.main.manager.startWorker("global", { name: "tw", profile: "main", computer: p.computer, task: "hello worker", wait: true });
  expect(r.result?.ok).toBe(true);
  const name = (await client.status()).workers.map((w) => w.name).find((n) => n.startsWith("tw"))!;
  const key = `worker:${name}`;
  const t = await client.sessionTranscript(key);
  expect(t.key).toBe(key);
  expect(t.entries.find((e) => e.kind === "assistant")?.text).toBe("echo: hello worker");
  // A peer's ask: its answer went to no chat.
  expect(t.entries.find((e) => e.kind === "assistant")?.meta).toEqual({ shown: false });
  // after: only newer entries.
  const last = t.entries.at(-1)!.id;
  expect((await client.sessionTranscript(key, last)).entries).toEqual([]);
  expect((await client.sessionTranscript(key, t.entries[0]!.id)).entries.length).toBe(t.entries.length - 1);

  await waitFor(() => events.some((e) => e.type === "turn_end" && e.channelKey === key), 5000, "turn_end event");
  const types = new Set(events.filter((e) => e.channelKey === key).map((e) => e.type));
  for (const ty of ["transcript", "turn_start", "turn_end", "state"]) expect(types.has(ty)).toBe(true);
}, 60_000);
