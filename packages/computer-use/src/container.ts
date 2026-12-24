// The agent's own desktop: one container per instance, in podman (rootless) or docker (docs §18.3). It is kept: what was installed in
// it and its home (browser logins, settings) stay until `uniqlaw desktop reset`. The agent itself runs outside; it
// reaches the desktop through the driver (`podman exec … agent-desktop mcp`) and `desktop_exec`.
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "@uniqlaw/core";
import { imageFiles, type ImageUser } from "./image.ts";
import { rfbPicture } from "./rfb-picture.ts";

export interface DesktopSettings {
  /** Folders shared with the desktop, at the same path. */
  mounts: string[];
  /** Debian packages built into the image. */
  packages: string[];
  size: string;
  network: "internet" | "none";
  /** auto: the one that has this desktop already, else podman, else docker. */
  engine: "auto" | "podman" | "docker";
  /** A worker's desktop is made from this snapshot of the shared one. */
  workersFrom?: string | undefined;
}

/** How the container gets the host user's ids, so that files in shared folders are the user's. keep-id: podman maps
 *  them. direct: root's docker, no mapping, the ids are the host's. root: rootless docker, where the container's root
 *  is the host user (and no other id is). */
type IdMode = "keep-id" | "direct" | "root";
interface Engine { kind: "podman" | "docker"; cmd: string[]; ids: IdMode; /** Docker's userns-remap is on: this container opts out. */ remap?: boolean }

export interface DesktopOptions {
  settings: DesktopSettings;
  projectDir: string;
  stateDir: string;
  instanceId: string;
  log: Logger;
  /** Tests: the program for an engine (default: its name). */
  programs?: Partial<Record<"podman" | "docker", string[]>>;
  home?: string;
  /** One of the instance's workers' own desktop. `created` tells it from an earlier worker of that name. */
  worker?: { name: string; created: number };
  /** The instance's desktop, for a worker's: it uses the same engine, which is also where it is looked after. */
  shared?: DesktopContainer;
}

export interface DesktopStatus { state: "none" | "stopped" | "running"; container: string; image: boolean; engine: "podman" | "docker"; /** Settings the container was made with are no longer the current ones. */ outdated?: "settings" | "image" }

const LABEL_OF = "uniqlaw.of", LABEL_CONFIG = "uniqlaw.config", LABEL_IMAGE = "uniqlaw.image";
const hash = (v: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 12);
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** The first and the last part of a stream; what an agent needs of a long output, and no more memory than that. */
function clipped(stream: ReadableStream<Uint8Array>, onText?: (s: string) => void, head = 8_000, tail = 20_000): { text(): string; done: Promise<void> } {
  let a = "", b = "", cut = 0;
  const dec = new TextDecoder();
  const add = (s: string) => {
    onText?.(s);
    const room = head - a.length;
    if (room > 0) { a += s.slice(0, room); s = s.slice(room); }
    b += s;
    if (b.length > tail) { cut += b.length - tail; b = b.slice(-tail); }
  };
  const done = (async () => { for await (const c of stream) add(dec.decode(c, { stream: true })); })().catch(() => undefined);
  return { text: () => (cut ? `${a}\n… ${cut} characters left out …\n${b}` : a + b), done };
}

/** Where a path really is, through links (as it is when it isn't there). */
const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

export class DesktopContainer {
  readonly name: string;
  readonly volume: string;
  /** The instance's desktop, which the workers' are named after. */
  private readonly shared: string;
  private readonly home: string;
  private engine?: Engine;
  private finding?: Promise<Engine>;

  constructor(private o: DesktopOptions) {
    this.home = o.home ?? homedir();
    const slug = o.instanceId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "main";
    this.shared = `uniqlaw-desktop-${slug}-${hash(resolve(o.stateDir)).slice(0, 6)}`;
    const w = o.worker;
    this.name = w ? `${this.shared}-w-${w.name.replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-${hash([w.name, w.created]).slice(0, 8)}` : this.shared;
    this.volume = `${this.name}-home`;
  }

  private user(ids: IdMode): ImageUser {
    const u = userInfo();
    return ids === "root" ? { name: "root", uid: 0, gid: 0, home: this.home } : { name: /^[a-z_][\w-]*$/i.test(u.username) ? u.username : "user", uid: u.uid, gid: u.gid, home: this.home };
  }
  private files(e: Engine) { return imageFiles(this.o.settings.packages, this.user(e.ids)); }
  private image(e: Engine): string { return `localhost/uniqlaw-desktop:${hash(this.files(e))}`; }

  /** The engine to use, found once. */
  private async find(): Promise<Engine> {
    if (this.o.shared) return this.o.shared.find();
    if (this.engine) return this.engine;
    return this.finding ??= this.choose().then((e) => (this.engine = e)).finally(() => { this.finding = undefined; });
  }

  private async choose(): Promise<Engine> {
    if (process.platform === "win32") throw new Error("the agent's desktop needs Linux or macOS (on Windows: UniQlaw inside WSL)");
    const want = this.o.settings.engine;
    const found: Engine[] = [], why: string[] = [];
    for (const kind of want === "auto" ? ["podman", "docker"] as const : [want]) {
      try { found.push(await this.probe(kind)); } catch (e) { why.push(`${kind}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (!found.length) throw new Error(`the agent's desktop needs podman or docker (${why.join("; ")})`);
    if (found.length > 1) for (const e of found) if ((await this.runIn(e, ["container", "inspect", "--format", "{{.State.Running}}", this.name])).code === 0) return e;
    return found[0]!;
  }

  private async probe(kind: "podman" | "docker"): Promise<Engine> {
    // Looked up here: spawn() goes by the PATH this process was started with, whatever it is now.
    const bin = this.o.programs?.[kind] ?? [Bun.which(kind, { PATH: process.env.PATH ?? "" }) ?? ""];
    if (!bin[0]) throw new Error("not installed");
    const e: Engine = { kind, cmd: bin, ids: "keep-id" };
    const r = await this.runIn(e, ["info", "--format", kind === "podman" ? "{{.Host.Security.Rootless}}" : "{{json .SecurityOptions}}"], { signal: AbortSignal.timeout(15_000) });
    if (r.code !== 0) throw new Error((r.err || r.out).slice(-300) || `exit code ${r.code}`);
    if (kind === "podman") {
      if (r.out !== "true") throw new Error("only rootless podman is supported");
      return e;
    }
    e.ids = /name=rootless/.test(r.out) ? "root" : "direct";
    if (/name=userns/.test(r.out)) e.remap = true;
    return e;
  }

  /** What follows it runs in the desktop's session. */
  async exec(cwd?: string): Promise<string[]> { return [...await this.inside(cwd), "uq-session"]; }

  /** The Guard's settings for a driver in here. The process it starts is the engine's program, which needs the daemon's
   *  environment (DOCKER_HOST, DOCKER_CONTEXT, CONTAINER_HOST, …) to reach the same engine as everything else here; none
   *  of it goes on into the container. */
  driver(...command: string[]) {
    return { command: async () => [...await this.exec(), ...command], headed: true, own: true, env: { ...process.env } as Record<string, string> };
  }
  private async inside(cwd?: string): Promise<string[]> { return [...(await this.find()).cmd, "exec", "-i", ...(cwd ? ["-w", cwd] : []), this.name]; }

  /** The shared folders, checked. The desktop has a home of its own at the same path as the user's: sharing the real
   *  one (or anything around it) would hand over every login in it. */
  mounts(): string[] {
    const out = this.o.settings.mounts.map((m) => {
      const p = resolve(this.o.projectDir, m === "~" || m.startsWith("~/") ? join(this.home, m.slice(1)) : m);
      if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`computers.desktop.mounts: ${m} is not a folder`);
      if (/[,:\n]/.test(p)) throw new Error(`computers.desktop.mounts: ${m}: a path with "," or ":" can't be shared`);
      for (const q of [p, realpathSync(p)]) {
        if (inside(this.home, q) || inside(realpathSync(this.home), q)) throw new Error(`computers.desktop.mounts: ${m} contains the home directory; name the folders in it to share`);
        if (inside(q, this.o.stateDir) || inside(q, real(this.o.stateDir))) throw new Error(`computers.desktop.mounts: ${m} is UniQlaw's own data`);
      }
      return p;
    });
    return [...new Set(out)].sort();
  }

  private config(e: Engine): { args: string[]; hash: string } {
    const s = this.o.settings, mounts = this.mounts(), u = this.user(e.ids);
    const keep = e.kind === "podman" ? ",notmpcopyup" : "";
    // UniQlaw's settings, permissions and tokens in a shared project: an empty folder in their place. (Without
    // notmpcopyup podman would copy them into it.)
    // A mount may be a link to the project, or .uniqlaw one itself: compared by where they really are, covered where
    // the container sees it.
    const state = real(this.o.stateDir);
    const masked = mounts.flatMap((m) => (inside(state, real(m)) ? [join(m, relative(real(m), state))] : []));
    const args = [...(e.ids === "keep-id" ? ["--userns=keep-id"] : e.remap ? ["--userns=host"] : []), "--user", `${u.uid}:${u.gid}`, "--init", "--hostname", "desktop", "--shm-size=1g", "--pids-limit=4096", "-e", `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
      "-e", `HOME=${this.home}`, "-e", `UQ_SIZE=${s.size}`, "-w", this.home, ...(s.network === "none" ? ["--network=none"] : []),
      "--mount", `type=tmpfs,destination=/run/uq,tmpfs-mode=1777${keep}`, "-v", `${this.volume}:${this.home}`,
      ...mounts.flatMap((m) => ["-v", `${m}:${m}:z`]),
      ...masked.flatMap((m) => ["--mount", `type=tmpfs,destination=${m},readonly,tmpfs-mode=0555${keep}`])];
    return { args, hash: hash(args) };
  }

  private async run(args: string[], o: Parameters<DesktopContainer["runIn"]>[2] = {}) { return this.runIn(await this.find(), args, o); }
  private async runIn(e: Engine, args: string[], o: { signal?: AbortSignal; onText?: (s: string) => void; cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> {
    let p;
    try { p = Bun.spawn([...e.cmd, ...args], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.signal ? { signal: o.signal } : {}) }); } catch (x) {
      throw new Error(`could not be started: ${x instanceof Error ? x.message : String(x)}`);
    }
    const out = clipped(p.stdout, o.onText), err = clipped(p.stderr, o.onText);
    const code = await p.exited;
    // (What a started container's helper keeps open must not hold this up.)
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(1000)]);
    if (o.signal?.aborted) throw new Error("stopped");
    return { code, out: out.text().trim(), err: err.text().trim() };
  }

  private async must(what: string, args: string[], o: Parameters<DesktopContainer["run"]>[1] = {}): Promise<string> {
    const r = await this.run(args, o);
    if (r.code !== 0) throw new Error(`${what} failed: ${(r.err || r.out).slice(-600)}`);
    return r.out;
  }

  async status(signal?: AbortSignal): Promise<DesktopStatus> {
    const e = await this.find(), ref = this.image(e);
    const image = (await this.run(["image", "inspect", "--format", "{{.Id}}", ref], { ...(signal ? { signal } : {}) })).code === 0;
    const r = await this.run(["container", "inspect", "--format", `{{.State.Running}} {{index .Config.Labels "${LABEL_CONFIG}"}} {{index .Config.Labels "${LABEL_IMAGE}"}}`, this.name], { ...(signal ? { signal } : {}) });
    if (r.code !== 0) {
      if (!/no such|not exist/i.test(r.err)) throw new Error(`${e.kind}: ${r.err.slice(-300)}`);
      return { state: "none", container: this.name, image, engine: e.kind };
    }
    const [running, config, img] = r.out.split(" ");
    const outdated = config !== this.config(e).hash ? "settings" : img !== ref ? "image" : undefined;
    return { state: running === "true" ? "running" : "stopped", container: this.name, image, engine: e.kind, ...(outdated ? { outdated } : {}) };
  }

  async build(o: { signal?: AbortSignal; onText?: (s: string) => void } = {}): Promise<void> {
    const e = await this.find(), ref = this.image(e);
    const dir = mkdtempSync(join(tmpdir(), "uq-image-"));
    try {
      for (const [n, text] of Object.entries(this.files(e))) writeFileSync(join(dir, n), text);
      this.o.log.info("building the agent's desktop (once; this takes minutes)", { image: ref, engine: e.kind });
      await this.must("building the desktop image", ["build", "-t", ref, dir], o);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  /** Have it running: build, create or start what is missing. A container made with other settings is not used (it may
   *  share folders that it shouldn't any more) and not replaced (it holds what was installed in it). */
  async ensure(o: { signal?: AbortSignal; onText?: (s: string) => void; /** A new one is made from this snapshot. */ from?: string } = {}): Promise<void> {
    const e = await this.find(), ref = this.image(e);
    let s = await this.status(o.signal);
    // A worker's is replaced: what it needs from then on it can install again, and nobody else has to tidy up after it.
    if (s.outdated === "settings" && this.o.worker) { await this.remove(); s = { ...s, state: "none" }; delete s.outdated; }
    if (s.outdated === "settings") throw new Error("computers.desktop changed since the desktop was made; `uniqlaw desktop reset` makes it anew: its home stays, programs installed in it are gone, unless you keep them (`uniqlaw desktop snapshot`, then `reset --from latest`)");
    if (s.outdated) this.o.log.info("the desktop is from another image than the current one; `uniqlaw desktop reset` makes it anew", { container: this.name });
    if (s.state === "running") return;
    const sig = o.signal ? { signal: o.signal } : {};
    if (s.state === "stopped") { await this.must("starting the desktop", ["start", this.name], sig); return; }
    // A worker's own snapshots there are none of: it starts from one of the shared desktop.
    const from = o.from ?? (this.o.shared && this.o.settings.workersFrom), of = this.o.shared ?? this;
    if (!from && !s.image) await this.build(o);
    // What a snapshot was made from stays known, so a newer image is still reported.
    const [image, base] = from ? [of.savedRef(from), await of.hasSaved(from)] : [ref, ref];
    if (from) this.o.log.info(`making the desktop from the snapshot "${from}"${e.ids === "keep-id" ? " (podman takes some minutes for the first use of one)" : ""}`);
    const c = this.config(e), u = this.user(e.ids);
    // The way to a shared folder inside the home: made by the user, else the engine makes it as root's.
    const parents = [...new Set(this.mounts().map((m) => dirname(m)).filter((d) => inside(d, this.home)))];
    await this.must("preparing the desktop's home", ["run", "--rm", ...c.args.filter((a) => a.startsWith("--userns=")), "--user", "0:0", "--network=none", "-v", `${this.volume}:/h`, "--entrypoint", "sh", image, "-c",
      'o=$1; shift; chown "$o" /h; chmod 700 /h; for d; do sudo -u "#${o%:*}" -g "#${o#*:}" mkdir -p "/h/$d"; done', "_", `${u.uid}:${u.gid}`, ...parents.map((d) => d.slice(this.home.length + 1)).filter(Boolean)], sig);
    await this.must("creating the desktop", ["run", "-d", "--name", this.name, ...(this.o.worker ? ["--label", `${LABEL_OF}=${this.shared}`] : []), "--label", `${LABEL_CONFIG}=${c.hash}`, "--label", `${LABEL_IMAGE}=${base}`, ...c.args, image], sig);
    this.o.log.info("the agent's desktop is running", { container: this.name, engine: e.kind });
  }

  private savedRef(name: string) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,40}$/.test(name)) throw new Error("a snapshot's name has only a-z, 0-9, - _ and . in it");
    return `localhost/uniqlaw-desktop-saved/${this.name}:${name}`;
  }
  /** Keep the desktop as it is, with what was installed in it; its home and the shared folders are not part of it. */
  async save(name: string): Promise<void> {
    const ref = this.savedRef(name);
    if ((await this.status()).state === "none") throw new Error("there is no desktop yet to keep (`uniqlaw desktop up`)");
    await this.must("keeping the desktop", ["commit", this.name, ref]);
  }
  async unsave(name: string): Promise<void> { const ref = this.savedRef(name); await this.hasSaved(name); await this.must("removing the snapshot", ["rmi", ref]); }
  /** The image a snapshot was made from; throws when there is no such snapshot. */
  async hasSaved(name: string): Promise<string> {
    const r = await this.run(["image", "inspect", "--format", `{{index .Config.Labels "${LABEL_IMAGE}"}}`, this.savedRef(name)]);
    if (r.code !== 0) throw new Error(`no snapshot "${name}" (${(await this.saved()).map((x) => x.name).join(", ") || "there is none yet: `uniqlaw desktop snapshot`"})`);
    return r.out;
  }
  async saved(): Promise<{ name: string; size: string; created: string }[]> {
    const out = await this.must("listing the snapshots", ["images", "--filter", `reference=${this.savedRef("x").slice(0, -2)}`, "--format", "{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}"]);
    return out.split("\n").filter(Boolean).map((l) => { const [name = "", size = "", created = ""] = l.split("\t"); return { name, size, created }; });
  }

  async stop(): Promise<void> { if ((await this.status()).state === "running") await this.must("stopping the desktop", ["stop", "-t", "5", this.name]); }

  /** Remove the container (and its home, if asked). */
  async remove(o: { home?: boolean } = {}): Promise<void> {
    if ((await this.status()).state === "running") await this.stop();
    if ((await this.status()).state !== "none") await this.must("removing the desktop", ["rm", "-f", this.name]);
    if (o.home) await this.must("removing the desktop's home", ["volume", "rm", "-f", this.volume]);
  }

  /** The workers' desktops there are, by container name. */
  async workers(): Promise<{ container: string; running: boolean }[]> {
    const out = await this.must("listing the workers' desktops", ["ps", "-a", "--filter", `label=${LABEL_OF}=${this.shared}`, "--format", "{{.Names}}\t{{.State}}"]);
    return out.split("\n").filter(Boolean).map((l) => { const [container = "", state = ""] = l.split("\t"); return { container, running: state === "running" }; });
  }
  async stopWorker(container: string): Promise<void> { await this.must("stopping a worker's desktop", ["stop", "-t", "5", this.workerName(container)]); }
  /** With its home. */
  async removeWorker(container: string): Promise<void> {
    await this.must("removing a worker's desktop", ["rm", "-f", this.workerName(container)]);
    await this.must("removing a worker's desktop's home", ["volume", "rm", "-f", `${container}-home`]);
  }
  private workerName(c: string) { if (!c.startsWith(`${this.shared}-w-`)) throw new Error(`${c} is no worker's desktop`); return c; }

  /** Run a shell command in the desktop. Its end is `timeoutMs` away at most, enforced in the container too: killing
   *  the `exec` alone leaves the command running. */
  async shell(cmd: string, o: { cwd?: string; background?: boolean; timeoutMs: number; signal?: AbortSignal }): Promise<{ code: number | undefined; out: string }> {
    const secs = Math.max(1, Math.floor(o.timeoutMs / 1000));
    const from = Math.floor(Date.now() / 1000);
    const mark = `/tmp/exec-${crypto.randomUUID()}.pid`;
    // Stopped before it began (the session may still be starting): "$1.stop" tells it not to. Its own number is written
    // before the last look, so whoever stops it finds either no command yet or one to end.
    const unless = '[ -e "$1.stop" ] && { rm -f "$1" "$1.stop"; exit 130; }';
    const inner = o.background
      ? ["bash", "-c", `${unless}; shift; `+'l=$(mktemp /tmp/exec-XXXXXX.log); setsid -f bash -lc "$1" >"$l" 2>&1 </dev/null; echo "Started. Its output goes to $l in the desktop."', "_", mark, cmd]
      : ["bash", "-c", `echo $$ >"$1"; ${unless}; shift; exec timeout -k 5 "$@"`, "_", mark, String(secs), "bash", "-lc", cmd];
    const p = Bun.spawn([...await this.exec(o.cwd ?? this.home), ...inner], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const out = clipped(p.stdout), err = clipped(p.stderr);
    let cut!: () => void;
    const aborted = new Promise<false>((r) => { cut = () => r(false); });
    o.signal?.addEventListener("abort", cut, { once: true });
    if (o.signal?.aborted) cut();
    const ended = await Promise.race([p.exited.then(() => true), Bun.sleep(secs * 1000 + 8000).then(() => false), aborted]);
    o.signal?.removeEventListener("abort", cut);
    // `timeout` leads a process group of its own: the command and what it started.
    void this.run(["exec", this.name, "bash", "-c", ended ? 'rm -f "$1"' : 'touch "$1.stop"; p=$(cat "$1" 2>/dev/null) && { kill -KILL -- "-$p" || kill -KILL "$p"; rm -f "$1" "$1.stop"; }', "_", mark]).catch(() => undefined);
    if (!ended) p.kill();
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(1000)]);
    let text = [out.text().trim(), err.text().trim()].filter(Boolean).join("\n");
    const code = ended ? p.exitCode ?? undefined : undefined;
    if (o.signal?.aborted) text += "\n(stopped before it ended)";
    else if (!ended || code === 124 || code === 137) text += `\n(stopped after ${secs} s; for something that takes longer, or an app with a window, use background: true)`;
    if (/\bsudo\b/.test(cmd) && !o.background) text += await this.foreignFiles(from);
    return { code, out: text.trim() };
  }

  /** End the driver in there: ending `exec` out here leaves it to finish what it was given. */
  async killDriver(): Promise<void> { await this.run(["exec", this.name, "pkill", "-KILL", "-x", "agent-desktop"]).catch(() => undefined); }

  /** A pipe to the desktop's screen (RFB, no password: only this container's user can open the socket). */
  async screen(): Promise<string[]> { return [...await this.inside(), "socat", "-", "UNIX-CONNECT:/run/uq/rfb.sock"]; }
  /** The whole screen as a PNG. Not through the driver: it takes none while a compositor runs, and one does. */
  async picture(): Promise<Buffer> { return rfbPicture(await this.screen()); }

  /** Files a `sudo` left in the shared folders belong to nobody the user knows on the host. */
  private async foreignFiles(from: number): Promise<string> {
    const mounts = this.mounts();
    if (!mounts.length) return "";
    const r = await this.run(["exec", this.name, "timeout", "5", "find", ...mounts, "-xdev", "-newerct", `@${from}`, "-not", "-uid", String(this.user((await this.find()).ids).uid), "-not", "-path", `${resolve(this.o.stateDir)}*`]);
    const files = r.out.split("\n").filter(Boolean);
    return files.length ? `\nThese files in shared folders now belong to root; give them back with \`sudo chown $(id -u):$(id -g) <file>\`:\n${files.slice(0, 20).join("\n")}${files.length > 20 ? `\n… and ${files.length - 20} more` : ""}` : "";
  }

  /** The tool the desktop has besides the driver's. */
  tool(): { tool: Tool; run(args: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal }): Promise<CallToolResult> } {
    return {
      tool: { name: "desktop_exec", description: "Run a shell command inside the desktop's container, as the user (sudo needs no password there): install software for the desktop (`sudo apt-get update && sudo apt-get install -y gimp`), or start an app on its screen (`background: true`). Command-line work on files belongs in your own shell, not here.",
        inputSchema: { type: "object", additionalProperties: false, required: ["cmd"], properties: {
          cmd: { type: "string", description: "Run with bash -lc" }, cwd: { type: "string", description: "Default: the home directory" },
          background: { type: "boolean", description: "Return at once and leave it running (apps with a window, long installs)" },
          timeout_s: { type: "integer", minimum: 1, maximum: 220, description: "Default 120" } } } },
      run: async (a, o) => {
        await this.ensure(o.signal ? { signal: o.signal } : {});
        const want = typeof a.timeout_s === "number" ? a.timeout_s * 1000 : 120_000;
        const r = await this.shell(String(a.cmd), { ...(typeof a.cwd === "string" ? { cwd: a.cwd } : {}), background: a.background === true, timeoutMs: Math.min(want, Math.max(1000, o.timeoutMs - 12_000)), ...(o.signal ? { signal: o.signal } : {}) });
        return { content: [{ type: "text", text: `${r.out || "(no output)"}${r.code ? `\nexit code ${r.code}` : ""}` }], ...(r.code !== 0 ? { isError: true } : {}) };
      },
    };
  }

  /** For the system prompt of a session that has this desktop. */
  prompt(driver: string): string {
    const m = this.mounts();
    return `You have a desktop of your own: a container with its own screen, home directory and programs (Firefox, app name \`firefox-esr\`, whose fields take \`desktop_type\` but not \`desktop_set_value\`; the text editor \`mousepad\`; the file manager \`pcmanfm\`; the terminal \`xfce4-terminal\`), with a bar at the bottom that starts them and lists the open windows. The user doesn't see it and it isn't their desktop. Its tools start with \`${DESKTOP_NAME}__\`. ${driver} Start apps with \`desktop_exec\` (\`background: true\`) or \`desktop_launch\`; software with a window is installed there too, with \`desktop_exec\`. Your own shell runs outside of it and can't open windows on it. ${m.length ? `These folders are shared, at the same path: ${m.join(", ")}. Don't use sudo on files in them.` : "No folder is shared with it."}`;
  }
}

/** The desktop's name as an MCP server: rules for it are `Mcp(container-desktop/<tool>)`, apart from those for a
 *  driver on the user's own desktop. */
export const DESKTOP_NAME = "container-desktop";
