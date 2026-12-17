// Project rules (docs §8.6.1) for pi: core steers them into the running turn; pi loads the first of AGENTS.md /
// CLAUDE.md itself (contextFiles, on by default), never GEMINI.md; with contextFiles off, nothing.
import { deliverThroughCore, projectRulesMatrix } from "@uniqlaw/testkit";
import { PI_CAPABILITIES, piNativeProjectRules } from "../src/provider.ts";

projectRulesMatrix({
  name: "pi",
  native: (present) => [present.includes("AGENTS.md") ? "AGENTS.md" as const : present.includes("CLAUDE.md") ? "CLAUDE.md" as const : undefined].filter((f) => !!f),
  deliver: deliverThroughCore(PI_CAPABILITIES),
});

projectRulesMatrix({
  name: "pi with contextFiles off",
  native: () => [],
  deliver: deliverThroughCore({ ...PI_CAPABILITIES, nativeProjectRules: piNativeProjectRules({ contextFiles: false }) }),
});
