// Unified permission model (docs §10). Adapters translate it to provider flags.
export type SecurityLevel = "locked" | "strict" | "moderate" | "unrestricted";

import type { SecretRef } from "./credentials.ts";
import type { ParsedRule } from "./rules.ts";

/** permissions.approval.judge (docs §10.4): a decision model scores requests before the operator is asked. */
export interface ApprovalJudgeConfig {
  /** Judge provider ("typesafe-jev"; tests register their own). */
  provider: string;
  /** off: no judge (behaviour as without this block). shadow: score and log, always ask the operator. enforce:
   *  auto-allow (once) at or above the threshold. */
  mode: "off" | "shadow" | "enforce";
  /** Backend settings (baseUrl, model, credential, authHeader, headers, …), validated by the backend. */
  options?: Record<string, unknown>;
  /** Shorthand for options.credential. */
  credential?: SecretRef;
  /** Shorthand for options.model. */
  model?: string;
  /** P(safe) needed to auto-allow, the same for every channel (A2A included). */
  allowAbove: number;
  /** Judge budget; on expiry the request goes to the operator. */
  timeoutMs: number;
  /** Write `<stateDir>/approvals/YYYY-MM.jsonl`. */
  audit: boolean;
  /** The operator's description of their environment, as prose entries the judge reads (trusted repos, hosts, buckets, sensitive places). */
  environment?: string[];
  /** Escalate when P(induced by content) reaches this (default 0.5). */
  inducedAbove?: number;
  /** Taint tracking (docs §10.4); defaults when absent. */
  taint?: {
    enabled: boolean;
    sticky: boolean;
    /** Turns after a tainted turn that keep its taint (default 3; sticky overrides: the whole session). */
    carryTurns?: number;
    trustRepoFiles: boolean;
    thirdPartyTools?: string[];
    /** MCP tool-name patterns that are local data (memory, notes): never third-party. Replaces the defaults. */
    localTools?: string[];
  };
}

/** One session's permissions, resolved from `.uniqlaw/permissions.json` (permissions-file.ts resolvePermissions). */
export interface PermissionPolicy {
  /** The level whose preset rules lead `rules`; providers also map it to their native mode / sandbox. */
  level: SecurityLevel;
  /** How long to wait for the operator before denying; 0 = wait indefinitely. */
  timeoutSec: number;
  /** The judge, for what no rule decided: `mode` enforce, or shadow (`judge.shadow`: scores only, the operator decides). */
  judge?: ApprovalJudgeConfig;
  /** Directories besides cwd that `:workspace` stands for. */
  dirScope?: string[];
  /** The level's preset, then the table rules that apply to this session, in order (the last match decides). */
  rules: ParsedRule[];
}
