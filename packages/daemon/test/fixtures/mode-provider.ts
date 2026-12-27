// Fake provider for the permission-mode tests (docs §18.4a): every turn answers with the permission mode its session
// was opened with (`profile.options.permissionMode`, what claude-tmux / claude-sdk launch Claude Code in) and the
// profile's name. Loaded under the name of a real provider ("claude-tmux", "codex") through `plugins.<name>.module`.
import { z } from "zod";
import { definePlugin, type SessionSpec } from "@uniqlaw/core";
import { FakeProvider, type FakeSession } from "../../../core/test/fakes.ts";

const opened = new WeakMap<FakeSession, string>();

class ModeProvider extends FakeProvider {
  override async open(spec: SessionSpec) {
    const s = await super.open(spec);
    opened.set(s, `${spec.profile.name}: ${String(spec.profile.options.permissionMode ?? "none")}`);
    return s;
  }
}

export default definePlugin({
  kind: "provider", name: "mode-fake", configSchema: z.object({}).passthrough(),
  create: () => new ModeProvider(async (_input, s) => {
    s.emit({ type: "text", segmentId: "a", final: opened.get(s) ?? "?" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  }),
});
