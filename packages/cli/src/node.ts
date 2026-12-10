// `uniqlaw node …` (on the computer being paired) and `uniqlaw computers …` (on the main daemon), docs §18.
import { existsSync, rmSync } from "node:fs";
import { awaitPairing, nodeConfigPath, prettyCode, readNodeConfig, requestPairing } from "@uniqlaw/daemon";

/** Ask the main daemon at `url` to pair this computer; wait for the operator; write .uniqlaw/node.json. */
export async function pairNode(stateDir: string, url: string, o: { name?: string; allowInsecure?: boolean; log?: (s: string) => void; pollMs?: number } = {}) {
  const log = o.log ?? console.log;
  const req = await requestPairing(url, o);
  log(`Pairing code: ${prettyCode(req.code)}`);
  log(`Approve it on the main agent: /pair approve ${prettyCode(req.code)} in an operator chat, or \`uniqlaw computers approve ${prettyCode(req.code)}\` there.`);
  log("Waiting for approval…");
  const cfg = await awaitPairing(stateDir, req, o.pollMs ? { pollMs: o.pollMs } : {});
  return { computer: cfg.computer, path: nodeConfigPath(stateDir) };
}

export function nodeStatus(stateDir: string): string {
  const c = readNodeConfig(stateDir);
  if (!c) return "not paired: this instance is not a computer node (`uniqlaw node pair <main-url>`)";
  return [`main daemon: ${c.main}`, `computer:    ${c.computer ?? "(named by the main daemon on first connect)"}`, `token:       ${c.token.slice(0, 21)}… (in ${nodeConfigPath(stateDir)})`].join("\n");
}

export function unpairNode(stateDir: string): boolean {
  const p = nodeConfigPath(stateDir);
  if (!existsSync(p)) return false;
  rmSync(p);
  return true;
}

export interface LiveStatus {
  main: string; computer?: string; linked: boolean; access: "connected" | "disconnected";
  workers: { name: string; state: string; cwd: string; heldBy?: string }[];
  approvals: { id: string; title: string; body?: string; options: string[]; createdAt: number }[];
}

export function liveStatus(r: LiveStatus): string {
  const state = r.access === "disconnected" ? "DISCONNECTED (the main agent can't act here)" : r.linked ? "connected" : "connected, link down (reconnecting)";
  const lines = [`state: ${state}`, `workers: ${r.workers.length ? "" : "none"}`];
  for (const w of r.workers) lines.push(`  worker:${w.name}  ${w.state}${w.heldBy ? ` (held by ${w.heldBy})` : ""}  ${w.cwd}`);
  if (r.approvals.length) lines.push(`open approvals: ${r.approvals.length} (\`uniqlaw node approvals\`)`);
  return lines.join("\n");
}

export function approvalsText(r: LiveStatus): string {
  if (!r.approvals.length) return "no open approvals";
  return r.approvals.map((a) => [`${a.id}  ${a.title}  (${new Date(a.createdAt).toLocaleTimeString()})`, ...(a.body ? a.body.split("\n").map((l) => `    ${l}`) : []),
    `    options: ${a.options.map((o, i) => `${i + 1}. ${o}`).join("  ")}`, `    answer: uniqlaw node answer ${a.id} <${a.options.length > 2 ? "option#" : "allow|deny"}>`].join("\n")).join("\n\n");
}

/** "allow" / "deny" (first option that starts with it), or a 1-based option number. */
export function choiceIndex(options: string[], answer: string): number {
  const n = Number(answer);
  if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
  const want = answer.toLowerCase();
  const i = options.findIndex((o) => o.toLowerCase().startsWith(want));
  if (i < 0) throw new Error(`no option "${answer}" (options: ${options.map((o, k) => `${k + 1}. ${o}`).join(", ")})`);
  return i;
}
