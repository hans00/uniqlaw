// opencode plugin for sessions with settings.pathRules (docs §20.7), loaded through the config's `plugin` list. It
// drops grep / glob results inside paths a `none` rule closes: opencode matches grep's and glob's permission rules
// against the search pattern, not the files found, so the permission patterns (mapping.ts) can't. The rules come in
// UNIQLAW_PATH_RULES ({ cwd, rules }), set by serveEnv. A throw here fails the tool call (fail closed). Checked on
// opencode 1.19: `tool.execute.after` gets { tool } and a mutable { output }.
import { pathAccess, type PathRule } from "@uniqlaw/core";

const cfg = JSON.parse(process.env.UNIQLAW_PATH_RULES ?? "null") as { cwd: string; rules: PathRule[] } | null;
const hidden = (p: string) => !!cfg && pathAccess(cfg.rules, p, cfg.cwd) === "none";

/** grep output: "Found N matches", then per file "<path>:" and "  Line N: …" lines, blocks separated by a blank line. */
export function filterGrep(out: string, isHidden = hidden): string {
  const kept: string[] = [];
  let skip = false;
  for (const line of out.split("\n")) {
    const header = /^(\S.*):$/.exec(line);
    if (header && !line.startsWith("Found ")) skip = isHidden(header[1]!);
    else if (line === "" && skip) { skip = false; continue; } // the dropped block's separator goes with it
    if (!skip) kept.push(line);
  }
  const matches = kept.filter((l) => /^ {2}Line \d+/.test(l)).length;
  return kept.join("\n").replace(/^Found \d+ match(es)?/m, matches ? `Found ${matches} matches` : "No files found");
}

/** glob output: one path per line. */
export function filterGlob(out: string, isHidden = hidden): string {
  return out.split("\n").filter((l) => !l.trim() || !isHidden(l.trim())).join("\n");
}

export const UniqlawPathRules = async () => ({
  "tool.execute.after": async (input: { tool: string }, output: { output: unknown }) => {
    if (!cfg || typeof output.output !== "string") return;
    if (input.tool === "grep") output.output = filterGrep(output.output);
    else if (input.tool === "glob") output.output = filterGlob(output.output);
  },
});
