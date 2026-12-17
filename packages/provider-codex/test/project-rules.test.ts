// Project rules (docs §8.6.1) for codex: core steers them into the running turn (turn/steer); codex loads
// AGENTS.override.md / AGENTS.md itself, never CLAUDE.md or GEMINI.md.
import { deliverThroughCore, projectRulesMatrix } from "@uniqlaw/testkit";
import { CODEX_CAPABILITIES } from "../src/session.ts";

projectRulesMatrix({
  name: "codex",
  native: (present) => present.filter((f) => f === "AGENTS.md"),
  deliver: deliverThroughCore(CODEX_CAPABILITIES),
});
