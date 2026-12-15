// `uniqlaw node …` (on the computer being paired) and `uniqlaw computers …` (on the main daemon), docs §18.
import { awaitPairing, nodeConfigPath, prettyCode, readNodeLinks, removeNodeLink, requestPairing } from "@uniqlaw/daemon";

const approveHint = (code: string) => `Approve it on the main agent: /pair approve ${code} in an operator chat, \`uniqlaw computers approve ${code}\` there, or on its console's Computers page.`;

/** Ask the main daemon at `url` to pair this computer; wait for the operator; add it to .uniqlaw/node.json. */
export async function pairNode(stateDir: string, url: string, o: { name?: string; allowInsecure?: boolean; log?: (s: string) => void; pollMs?: number } = {}) {
  const log = o.log ?? console.log;
  const req = await requestPairing(url, { ...o, stateDir });
  log(`Pairing code: ${prettyCode(req.code)}`);
  log(approveHint(prettyCode(req.code)));
  log("Waiting for approval…");
  const cfg = await awaitPairing(stateDir, req, o.pollMs ? { pollMs: o.pollMs } : {});
  return { computer: cfg.computer, path: nodeConfigPath(stateDir) };
}

type Pairing = { state: string; code?: string; error?: string; computer?: string };
/** Pair through the running daemon (`/api/node` action "pair"), which links up as soon as it is approved. */
export async function pairThroughDaemon(call: (body?: unknown) => Promise<Record<string, unknown>>, url: string, o: { name?: string; allowInsecure?: boolean; log?: (s: string) => void; pollMs?: number } = {}) {
  const log = o.log ?? console.log;
  const started = await call({ action: "pair", main: url, ...(o.name ? { name: o.name } : {}), ...(o.allowInsecure ? { allowInsecure: true } : {}) });
  if (!started.ok) throw new Error(String(started.error));
  let p = started.pairing as Pairing;
  if (p.state === "failed") throw new Error(p.error ?? "pairing failed");
  if (p.state !== "waiting" || !p.code) throw new Error(`pairing did not start (${p.state})`);
  log(`Pairing code: ${p.code}`);
  log(approveHint(p.code));
  log("Waiting for approval…");
  for (;;) {
    await Bun.sleep(o.pollMs ?? 1000);
    const r = await call();
    p = r.pairing as Pairing;
    if (p.state === "paired") return { computer: p.computer ?? "" };
    if (p.state !== "waiting") throw new Error(p.error ?? `pairing ${p.state}`);
  }
}

export const nodeLinks = (stateDir: string) => readNodeLinks(stateDir).links;

export function nodeStatus(stateDir: string): string {
  const links = nodeLinks(stateDir);
  if (!links.length) return "not paired: this instance is not a computer node (`uniqlaw node pair <main-url>`)";
  return links.map((c) => [`main daemon: ${c.main}`, `  computer:  ${c.computer ?? "(named by the main daemon on first connect)"}`,
    `  token:     ${c.token.slice(0, 21)}…`].join("\n")).join("\n") + `\n(in ${nodeConfigPath(stateDir)})`;
}

/** Forget a main daemon in node.json (the daemon not running); by URL or this computer's name there. */
export function unpairNode(stateDir: string, which: string) { return removeNodeLink(stateDir, which); }

export interface LiveStatus {
  main: string; computer?: string; linked: boolean; access: "connected" | "disconnected";
  links?: { id: string; main: string; computer?: string; linked: boolean; access?: "connected" | "disconnected" }[];
  workers: { name: string; state: string; cwd: string; heldBy?: string; link?: string }[];
  approvals: { id: string; title: string; body?: string; options: string[]; createdAt: number }[];
}

export function liveStatus(r: LiveStatus): string {
  const links = r.links ?? [{ id: "", main: r.main, linked: r.linked }];
  const several = links.length > 1;
  const off = links.filter((l) => "access" in l && l.access === "disconnected").length;
  const state = r.access === "disconnected" ? "DISCONNECTED (the main agents can't act here)" : `${off ? `connected, ${off} of ${links.length} disconnected` : "connected"}${r.linked ? "" : ", link down (reconnecting)"}`;
  const lines = [`state: ${state}`];
  if (several || r.links) for (const l of links) lines.push(`  ${l.linked ? "linked   " : "link down"}  ${l.main}${l.computer ? `  (as "${l.computer}")` : ""}${"access" in l && l.access === "disconnected" ? "  DISCONNECTED" : ""}`);
  lines.push(`workers: ${r.workers.length ? "" : "none"}`);
  const mainOf = (id?: string) => links.find((l) => l.id === id)?.main;
  for (const w of r.workers) lines.push(`  worker:${w.name}  ${w.state}${w.heldBy ? ` (held by ${w.heldBy})` : ""}  ${w.cwd}${several && mainOf(w.link) ? `  [${mainOf(w.link)}]` : ""}`);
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
