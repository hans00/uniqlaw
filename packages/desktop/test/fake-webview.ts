// A stand-in for `uniqlaw-webview` (webview/src/main.rs) in tests: the same lines on stdin and stdout, no window.
// The "page" is a script, FAKE_WEBVIEW_PAGE: a JSON list of what it posts, one after the other; a request (with an
// id) waits for its answer first. Entries with `$` are not posts: {"$":"refused","url":…}, {"$":"closed"} (the
// person closed the window), {"$":"crash"} (it ends without a word), {"$":"wait"} (until a line that is not for the page arrives: a title, say).
// FAKE_WEBVIEW_LOG: a file that gets the arguments and every line read. FAKE_WEBVIEW_MODE: "exit" ends at once
// (no WebKitGTK), "stuck" stays after `close` and the end of stdin, "deaf" also ignores SIGTERM.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_WEBVIEW_MODE ?? "", logFile = process.env.FAKE_WEBVIEW_LOG;
const log = (o: unknown) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(o)}\n`); };
const say = (o: unknown) => { process.stdout.write(`${JSON.stringify(o)}\n`); };
log({ pid: process.pid, args: process.argv.slice(2) });
if (mode === "exit") process.exit(3);
if (mode === "deaf") process.on("SIGTERM", () => { log({ signal: "SIGTERM" }); });
type Step = { $?: string; url?: string; id?: number; [k: string]: unknown };
const page = JSON.parse(process.env.FAKE_WEBVIEW_PAGE ?? "[]") as Step[];
let waiting: number | "line" | undefined, started = false;
const run = () => {
  while (waiting === undefined && page.length) {
    const step = page.shift()!;
    if (step.$ === "refused") say({ t: "refused", url: step.url });
    else if (step.$ === "closed") { say({ t: "closed" }); process.exit(0); }
    else if (step.$ === "crash") process.exit(1);
    else if (step.$ === "wait") waiting = "line";
    else { say({ t: "message", data: step }); if (typeof step.id === "number") waiting = step.id; }
  }
};
const keep = setInterval(() => undefined, 1000);
let buf = "";
const line = (text: string) => {
  let m: { t?: string; script?: string; data?: { id?: number } };
  try { m = JSON.parse(text) as typeof m; } catch { return; }
  log(m);
  if (!started) {
    // As the real one: the first line carries the script, or there is nothing to show.
    if (m.t !== "init" || typeof m.script !== "string" || !m.script.includes("__uniqlawDeliver")) process.exit(2);
    started = true;
    say({ t: "ready" });
    run();
    return;
  }
  if (m.t === "close" && mode !== "stuck" && mode !== "deaf") process.exit(0);
  if ((waiting === "line" && m.t !== "deliver") || (m.t === "deliver" && m.data?.id !== undefined && m.data.id === waiting)) { waiting = undefined; run(); }
};
process.stdin.on("data", (d: Buffer) => {
  buf += d.toString();
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) { const text = buf.slice(0, nl); buf = buf.slice(nl + 1); if (text.trim()) line(text); }
});
process.stdin.on("end", () => { log({ stdin: "end" }); if (mode !== "stuck" && mode !== "deaf") { clearInterval(keep); process.exit(0); } });
