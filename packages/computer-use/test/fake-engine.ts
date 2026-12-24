// A stand-in for podman and docker (first argument): containers, images and volumes are names in <dir>/<engine>.json; `exec` runs the command
// here. Every call is appended to <dir>/calls.jsonl.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const kind = process.argv[2]!, dir = process.argv[3]!, a = process.argv.slice(4);
const file = join(dir, `${kind}.json`);
interface State { images: string[]; saved?: Record<string, string>; boxes?: Record<string, { running: boolean; labels: Record<string, string> }> }
const s: State = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { images: [] };
const boxes = s.boxes ??= {}, last = a.at(-1)!;
const save = () => writeFileSync(file, JSON.stringify(s));
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(a) + "\n");
const die = (m: string, code = 125): never => { console.error(m); process.exit(code); };

if (a.some((x) => x.endsWith("fake-driver.ts"))) writeFileSync(join(dir, "driver-host"), process.env.DOCKER_HOST ?? "");
if (a[0] === "info") {
  const f = join(dir, "docker-options");
  console.log(kind === "podman" ? String(!existsSync(join(dir, "rootful"))) : JSON.stringify(existsSync(f) ? readFileSync(f, "utf8").split(" ") : []));
} else if (a[0] === "image") {
  const base = s.saved?.[a.at(-1)!];
  if (base) console.log(base);
  process.exit(base || s.images.includes(a.at(-1)!) ? 0 : 1);
} else if (a[0] === "commit") { (s.saved ??= {})[a[2]!] = boxes[a[1]!]!.labels["uniqlaw.image"]!; save(); } else if (a[0] === "rmi") { delete s.saved![a[1]!]; save(); } else if (a[0] === "images") {
  const of = a[2]!.replace("reference=", "") + ":";
  for (const r of Object.keys(s.saved ?? {})) if (r.startsWith(of)) console.log(`${r.slice(of.length)}\t1 GB\t1 hour ago`);
}
else if (a[0] === "container") {
  const b = boxes[last] ?? die(`Error: no such container ${last}`);
  console.log(`${b.running} ${b.labels["uniqlaw.config"]} ${b.labels["uniqlaw.image"]}`);
} else if (a[0] === "ps") {
  const [k, v] = a[a.indexOf("--filter") + 1]!.replace("label=", "").split("=") as [string, string];
  for (const [n, b] of Object.entries(boxes)) if (b.labels[k] === v) console.log(`${n}\t${b.running ? "running" : "exited"}`);
} else if (a[0] === "build") {
  if (existsSync(join(dir, "slow-build"))) await Bun.sleep(60_000);
  s.images.push(a[2]!); save();
} else if (a[0] === "run" && a.includes("-d")) {
  const n = a[a.indexOf("--name") + 1]!;
  if (boxes[n]) die("name in use");
  boxes[n] = { running: true, labels: Object.fromEntries(a.flatMap((x, i) => (a[i - 1] === "--label" ? [x.split("=") as [string, string]] : []))) }; save();
} else if (a[0] === "start") { boxes[last]!.running = true; save(); } else if (a[0] === "stop") { boxes[last]!.running = false; save(); } else if (a[0] === "rm") { delete boxes[last]; save(); } else if (a[0] === "exec") {
  const i = a.findIndex((x) => x in boxes);
  if (i < 0 || !boxes[a[i]!]!.running) die("no such container, or it is stopped");
  const cmd = a.slice(i + 1);
  if (cmd[0] === "uq-session") {
    cmd.shift();
    // A session still starting: the command comes later, whatever happens to this process meanwhile (as in a container).
    if (existsSync(join(dir, "slow-session"))) process.exit(await Bun.spawn(["setsid", "-w", "sh", "-c", 'sleep 1; exec "$@"', "_", ...cmd], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited);
  }
  if (cmd[0] === "pkill") process.exit(0); // it would run on this machine, not in a container
  const w = a.indexOf("-w");
  process.exit(await Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit", ...(w > 0 && w < i ? { cwd: a[w + 1]! } : {}) }).exited);
}
