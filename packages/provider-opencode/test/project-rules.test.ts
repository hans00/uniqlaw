// Project rules (docs §8.6.1) for opencode: core steers them into the running turn (prompt_async); opencode loads
// AGENTS.md, else CLAUDE.md, itself, never GEMINI.md.
import { deliverThroughCore, projectRulesMatrix } from "@uniqlaw/testkit";
import { OPENCODE_CAPABILITIES } from "../src/session.ts";

projectRulesMatrix({
  name: "opencode",
  native: (present) => [present.includes("AGENTS.md") ? "AGENTS.md" as const : present.includes("CLAUDE.md") ? "CLAUDE.md" as const : undefined].filter((f) => !!f),
  deliver: deliverThroughCore(OPENCODE_CAPABILITIES),
});
