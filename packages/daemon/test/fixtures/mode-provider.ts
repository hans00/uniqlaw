// Fake provider for the native-mode tests (docs §10.5 "Levels and native modes"): every turn answers with what the
// real adapter of its profile's provider would launch the session in, worked out by that adapter's own mapping from
// the session it was opened with: Claude Code's permission mode (claude-tmux / claude-sdk), or codex's approval policy
// and sandbox. Loaded under the name of the real provider through `plugins.<name>.module`.
import { z } from "zod";
import { definePlugin, type SessionSpec } from "@uniqlaw/core";
import { permissionModeFor } from "../../../claude-common/src/index.ts";
import { policyFor } from "../../../provider-codex/src/index.ts";
import { FakeProvider, type FakeSession } from "../../../core/test/fakes.ts";

const opened = new WeakMap<FakeSession, string>();

function nativeMode(spec: SessionSpec): string {
  const o = spec.profile.options as { permissionMode?: string; approvalPolicy?: "untrusted" | "on-request" | "never" };
  const remote = spec.remote ? { remote: true } : {};
  if (spec.profile.provider === "codex") {
    const p = policyFor(spec.profile.permissions, spec.cwd, spec.toolPolicy, spec.pathRules?.compiled, { ...(o.approvalPolicy ? { approvalPolicy: o.approvalPolicy } : {}), ...remote });
    return `${String(p.approvalPolicy)} in ${p.sandbox}`;
  }
  return permissionModeFor(spec.profile.permissions, o.permissionMode, remote);
}

class ModeProvider extends FakeProvider {
  override async open(spec: SessionSpec) {
    const s = await super.open(spec);
    opened.set(s, `${spec.profile.name}: ${nativeMode(spec)}`);
    return s;
  }
}

export default definePlugin({
  kind: "provider", name: "mode-fake", configSchema: z.object({}).passthrough(),
  create: () => new ModeProvider(async (_input, s) => {
    s.emit({ type: "text", segmentId: "a", final: opened.get(s) ?? "?" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  }),
});
