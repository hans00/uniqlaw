// Project rules (docs §8.6.1) for ACP agents: which agent runs (and what it loads by itself) is not known, so core
// gives every file; steered when the agent takes concurrent prompts, else in front of the next turn.
import { deliverThroughCore, projectRulesMatrix } from "@uniqlaw/testkit";
import { capabilitiesFor } from "../src/mapping.ts";

projectRulesMatrix({
  name: "acp (steer)",
  native: () => [],
  deliver: deliverThroughCore(capabilitiesFor({ steer: true, modelSwitch: "live", shareProcess: false })),
});

projectRulesMatrix({
  name: "acp (no steer: next turn)",
  native: () => [],
  deliver: deliverThroughCore(capabilitiesFor({ steer: false, modelSwitch: "live", shareProcess: false })),
});
