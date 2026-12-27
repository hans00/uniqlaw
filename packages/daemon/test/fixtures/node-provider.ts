// Fake provider for computer-node tests. The last prompt line decides:
//   "perm <x>"  → asks permission for tool "Bash", then answers "allowed <x>" / "denied <x>";
//   "slow <ms> <x>" → answers "done <x>" after <ms>;
//   "bg <ms> <x>" → answers "started <x>" at once (the turn, and so the task, ends there), and <ms> later goes on in a
//                    turn of its own (as a coding agent does when its background work comes back): "finished <x>",
//                    or nothing to tell (NO_REPLY) when <x> is "quiet";
//   "hang <x>"  → says "partial <x>" and stays in the turn (until it is interrupted);
//   "files"     → "files: <kind>:<name>=<content>, …" of the attachments;
//   "markdown"  → a reply with a table, inline code and addresses (markdown-sample.ts);
//   anything else → "echo: <line>".
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { definePlugin } from "@uniqlaw/core";
import { FakeProvider } from "../../../core/test/fakes.ts";
import { MARKDOWN_SAMPLE } from "./markdown-sample.ts";

export default definePlugin({
  kind: "provider", name: "node-fake", configSchema: z.object({}).passthrough(),
  create: () => new FakeProvider(async (input, s) => {
    const line = (input.text.split("\n").at(-1) ?? "").replace(/^Message: /, "");
    const say = (t: string) => s.emit({ type: "text", segmentId: "a", final: t }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
    let m = /^perm (.*)$/.exec(line);
    if (m) {
      const id = `perm-${s.turnId()}`;
      s.emit({ type: "permission_request", id, tool: "Bash", input: { command: "rm -rf build" }, title: "Run a command" });
      const end = Date.now() + 20_000;
      while (!s.permissions.some((p) => p.id === id) && Date.now() < end) await Bun.sleep(20);
      const p = s.permissions.find((x) => x.id === id);
      say(`${p?.d.behavior === "allow" ? "allowed" : "denied"} ${m[1]}`);
      return;
    }
    m = /^slow (\d+) (.*)$/.exec(line);
    if (m) { const [, ms, x] = m; setTimeout(() => say(`done ${x}`), Number(ms)); return; }
    m = /^hang (.*)$/.exec(line);
    if (m) { s.emit({ type: "text", segmentId: "a", final: `partial ${m[1]}` }); return; }
    m = /^bg (\d+) (.*)$/.exec(line);
    if (m) {
      const [, ms, x] = m;
      say(`started ${x}`);
      setTimeout(() => s.emit({ type: "unsolicited_turn", source: "background" }, { type: "turn_start", turnId: `bg-${s.turnId()}` },
        { type: "text", segmentId: "b", final: x === "quiet" ? "NO_REPLY" : `finished ${x}` }, { type: "turn_end", turnId: `bg-${s.turnId()}`, reason: "done" }), Number(ms));
      return;
    }
    if (line === "markdown") { say(MARKDOWN_SAMPLE); return; }
    if (line === "files") { say(`files: ${input.attachments.map((a) => `${a.kind}:${a.name}=${statSync(a.path).size > 64 ? `<${statSync(a.path).size} bytes>` : readFileSync(a.path, "utf8")}`).join(", ")}`); return; }
    say(`echo: ${line}`);
  }),
});
