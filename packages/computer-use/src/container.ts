// The agent's own desktop: one rootless podman container per instance (docs §18.3). It is kept: what was installed in
// it and its home (browser logins, settings) stay until `uniqlaw desktop reset`. The agent itself runs outside; it
// reaches the desktop through the driver (`podman exec … agent-desktop mcp`) and `desktop_exec`.
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "@uniqlaw/core";
import { imageFiles } from "./image.ts";

export interface DesktopSettings {
  /** Folders shared with the desktop, at the same path. */
  mounts: string[];
  /** Debian packages built into the image. */
  packages: string[];
  size: string;
  network: "internet" | "none";
}

export interface DesktopOptions {
  settings: DesktopSettings;
  projectDir: string;
  stateDir: string;
  instanceId: string;
  log: Logger;
  /** Default: `podman`. */
  podman?: string[];
  home?: string;
}

export interface DesktopStatus { state: "none" | "stopped" | "running"; container: string; image: boolean; /** Settings the container was made with are no longer the current ones. */ outdated?: "settings" | "image" }

const LABEL_CONFIG = "uniqlaw.config", LABEL_IMAGE = "uniqlaw.image";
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

export class DesktopContainer {
  readonly name: string;
  readonly volume: string;
  private readonly home: string;
  private readonly podman: string[];

  constructor(private o: DesktopOptions) {
    this.home = o.home ?? homedir();
    this.podman = o.podman ?? ["podman"];
    const slug = o.instanceId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "main";
    this.name = `uniqlaw-desktop-${slug}-${hash(resolve(o.stateDir)).slice(0, 6)}`;
    this.volume = `${this.name}-home`;
  }

  get image(): string { return `localhost/uniqlaw-desktop:${hash(imageFiles(this.o.settings.packages))}`; }

  /** What follows it runs in the desktop's session. */
  exec(cwd?: string): string[] { return [...this.podman, "exec", "-i", ...(cwd ? ["-w", cwd] : []), this.name, "uq-session"]; }

  /** The shared folders, checked. The desktop has a home of its own at the same path as the user's: sharing the real
   *  one (or anything around it) would hand over every login in it. */
  mounts(): string[] {
    const out = this.o.settings.mounts.map((m) => {
      const p = resolve(this.o.projectDir, m === "~" || m.startsWith("~/") ? join(this.home, m.slice(1)) : m);
      if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`computers.desktop.mounts: ${m} is not a folder`);
      if (/[,:\n]/.test(p)) throw new Error(`computers.desktop.mounts: ${m}: a path with "," or ":" can't be shared`);
      for (const q of [p, realpathSync(p)]) {
        if (inside(this.home, q) || inside(realpathSync(this.home), q)) throw new Error(`computers.desktop.mounts: ${m} contains the home directory; name the folders in it to share`);
        if (inside(q, this.o.stateDir)) throw new Error(`computers.desktop.mounts: ${m} is UniQlaw's own data`);
      }
      return p;
    });
    return [...new Set(out)].sort();
  }

  private config(): { args: string[]; hash: string } {
    const s = this.o.settings, mounts = this.mounts(), u = userInfo();
    // UniQlaw's settings, permissions and tokens in a shared project: an empty folder in their place. (Without
    // notmpcopyup podman would copy them into it.)
    const state = resolve(this.o.stateDir);
    const masked = mounts.some((m) => inside(state, m)) ? [state] : [];
    const args = ["--userns=keep-id", "--user", `${u.uid}:${u.gid}`, "--init", "--hostname", "desktop", "--shm-size=1g", "--pids-limit=4096", "--tz=local",
      "-e", `HOME=${this.home}`, "-e", `UQ_SIZE=${s.size}`, "-w", this.home, ...(s.network === "none" ? ["--network=none"] : []),
      "--mount", "type=tmpfs,destination=/run/uq,tmpfs-mode=1777,notmpcopyup", "-v", `${this.volume}:${this.home}`,
      ...mounts.flatMap((m) => ["-v", `${m}:${m}:z`]),
      ...masked.flatMap((m) => ["--mount", `type=tmpfs,destination=${m},ro=true,tmpfs-mode=0555,notmpcopyup`])];
    return { args, hash: hash(args) };
  }

  private async run(args: string[], o: { signal?: AbortSignal; onText?: (s: string) => void; cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> {
    let p;
    try { p = Bun.spawn([...this.podman, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.signal ? { signal: o.signal } : {}) }); } catch (e) {
      throw new Error(`the agent's desktop needs podman, which could not be started: ${e instanceof Error ? e.message : String(e)}`);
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
    const image = (await this.run(["image", "exists", this.image], { ...(signal ? { signal } : {}) })).code === 0;
    const r = await this.run(["container", "inspect", "--format", `{{.State.Running}} {{index .Config.Labels "${LABEL_CONFIG}"}} {{index .Config.Labels "${LABEL_IMAGE}"}}`, this.name], { ...(signal ? { signal } : {}) });
    if (r.code !== 0) {
      if (!/no such|not exist/i.test(r.err)) throw new Error(`podman: ${r.err.slice(-300)}`);
      return { state: "none", container: this.name, image };
    }
    const [running, config, img] = r.out.split(" ");
    const outdated = config !== this.config().hash ? "settings" : img !== this.image ? "image" : undefined;
    return { state: running === "true" ? "running" : "stopped", container: this.name, image, ...(outdated ? { outdated } : {}) };
  }

  async build(o: { signal?: AbortSignal; onText?: (s: string) => void } = {}): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "uq-image-"));
    try {
      for (const [n, text] of Object.entries(imageFiles(this.o.settings.packages))) writeFileSync(join(dir, n), text);
      this.o.log.info("building the agent's desktop (once; this takes minutes)", { image: this.image });
      await this.must("building the desktop image", ["build", "-t", this.image, dir], o);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  /** Have it running: build, create or start what is missing. A container made with other settings is not used (it may
   *  share folders that it shouldn't any more) and not replaced (it holds what was installed in it). */
  async ensure(o: { signal?: AbortSignal; onText?: (s: string) => void } = {}): Promise<void> {
    if (process.getuid?.() === 0) throw new Error("the agent's desktop needs rootless podman; UniQlaw runs as root");
    const s = await this.status(o.signal);
    if (s.outdated === "settings") throw new Error("computers.desktop changed since the desktop was made; `uniqlaw desktop reset` makes it anew (programs installed in it are gone then, its home stays)");
    if (s.outdated) this.o.log.info("the desktop is from another image than the current one; `uniqlaw desktop reset` makes it anew", { container: this.name });
    if (s.state === "running") return;
    const sig = o.signal ? { signal: o.signal } : {};
    if (s.state === "stopped") { await this.must("starting the desktop", ["start", this.name], sig); return; }
    if (!s.image) await this.build(o);
    const c = this.config();
    // The way to a shared folder inside the home: made by the user, else podman makes it as root's.
    const parents = [...new Set(this.mounts().map((m) => dirname(m)).filter((d) => inside(d, this.home)))];
    await this.must("preparing the desktop's home", ["run", "--rm", "--userns=keep-id", "--user", "0:0", "--network=none", "-v", `${this.volume}:/h`, "--entrypoint", "sh", this.image, "-c",
      'o=$1; shift; chown "$o" /h; chmod 700 /h; for d; do sudo -u "#${o%:*}" -g "#${o#*:}" mkdir -p "/h/$d"; done', "_", `${userInfo().uid}:${userInfo().gid}`, ...parents.map((d) => d.slice(this.home.length + 1)).filter(Boolean)], sig);
    await this.must("creating the desktop", ["run", "-d", "--name", this.name, "--label", `${LABEL_CONFIG}=${c.hash}`, "--label", `${LABEL_IMAGE}=${this.image}`, ...c.args, this.image], sig);
    this.o.log.info("the agent's desktop is running", { container: this.name });
  }

  async stop(): Promise<void> { if ((await this.status()).state === "running") await this.must("stopping the desktop", ["stop", "-t", "5", this.name]); }

  /** Remove the container (and its home, if asked). */
  async remove(o: { home?: boolean } = {}): Promise<void> {
    await this.must("removing the desktop", ["rm", "-f", "-i", "-t", "5", this.name]);
    if (o.home) await this.must("removing the desktop's home", ["volume", "rm", "-f", this.volume]);
  }

  /** Run a shell command in the desktop. Its end is `timeoutMs` away at most, enforced in the container too: killing
   *  `podman exec` alone leaves the command running. */
  async shell(cmd: string, o: { cwd?: string; background?: boolean; timeoutMs: number; signal?: AbortSignal }): Promise<{ code: number | undefined; out: string }> {
    const secs = Math.max(1, Math.floor(o.timeoutMs / 1000));
    const from = Math.floor(Date.now() / 1000);
    const inner = o.background
      ? ["bash", "-c", 'l=$(mktemp /tmp/exec-XXXXXX.log); setsid -f bash -lc "$1" >"$l" 2>&1 </dev/null; echo "Started. Its output goes to $l in the desktop."', "_", cmd]
      : ["timeout", "-k", "5", String(secs), "bash", "-lc", cmd];
    const [bin, ...rest] = this.exec(o.cwd ?? this.home);
    const p = Bun.spawn([bin!, ...rest.filter((a) => a !== "-i"), ...inner], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const out = clipped(p.stdout), err = clipped(p.stderr);
    const ended = await Promise.race([p.exited.then(() => true), Bun.sleep(secs * 1000 + 8000).then(() => false)]);
    if (!ended) p.kill();
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(1000)]);
    let text = [out.text().trim(), err.text().trim()].filter(Boolean).join("\n");
    const code = ended ? p.exitCode ?? undefined : undefined;
    if (!ended || code === 124 || code === 137) text += `\n(stopped after ${secs} s; for something that takes longer, or an app with a window, use background: true)`;
    if (/\bsudo\b/.test(cmd) && !o.background) text += await this.foreignFiles(from);
    return { code, out: text.trim() };
  }

  /** Files a `sudo` left in the shared folders belong to nobody the user knows on the host. */
  private async foreignFiles(from: number): Promise<string> {
    const mounts = this.mounts();
    if (!mounts.length) return "";
    const r = await this.run(["exec", this.name, "timeout", "5", "find", ...mounts, "-xdev", "-newerct", `@${from}`, "-not", "-uid", String(userInfo().uid), "-not", "-path", `${resolve(this.o.stateDir)}*`]);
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
        const r = await this.shell(String(a.cmd), { ...(typeof a.cwd === "string" ? { cwd: a.cwd } : {}), background: a.background === true, timeoutMs: Math.min(want, Math.max(1000, o.timeoutMs - 12_000)) });
        return { content: [{ type: "text", text: `${r.out || "(no output)"}${r.code ? `\nexit code ${r.code}` : ""}` }], ...(r.code !== 0 ? { isError: true } : {}) };
      },
    };
  }

  /** For the system prompt of a session that has this desktop. */
  prompt(driver: string): string {
    const m = this.mounts();
    return `You have a desktop of your own: a container with its own screen, home directory and programs (Firefox, app name \`firefox-esr\`, whose fields take \`desktop_type\` but not \`desktop_set_value\`; the text editor \`mousepad\`; the file manager \`pcmanfm\`). The user doesn't see it and it isn't their desktop. Its tools start with \`${DESKTOP_NAME}__\`. ${driver} Start apps with \`desktop_exec\` (\`background: true\`) or \`desktop_launch\`; software with a window is installed there too, with \`desktop_exec\`. Your own shell runs outside of it and can't open windows on it. ${m.length ? `These folders are shared, at the same path: ${m.join(", ")}. Don't use sudo on files in them.` : "No folder is shared with it."}`;
  }
}

/** The desktop's name as an MCP server: rules for it are `Mcp(container-desktop/<tool>)`, apart from those for a
 *  driver on the user's own desktop. */
export const DESKTOP_NAME = "container-desktop";
