// Apps on disk (docs/design/apps.md §4.2): one folder an app under `<projectDir>/apps/`, the only place an app is
// kept. Tools write through here (checked, a copy kept, rev + 1); files changed by hand are read again by mtime.
//
//   apps/<id>/app.json    the manifest            apps/<id>/.history/<time>-r<rev>/   what it was before a save
//   apps/<id>/ui.json     the components          apps/.history/<time>-<id>/         a deleted app
//   apps/<id>/data.json   the data model
//   apps/<id>/index.html  an HTML app's page (tier "html"), with its other files beside it; actions/ holds scripts
//   apps/<id>/logic.js    the functions its "script" actions run, in a sandbox (kept with each revision)
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { PatchError, applyPatch, clone, equal, getAt, type Component, type Issue, type Json, type Obj, type PatchOp } from "@uniqlaw/console/apps-model";
import { CATALOG_ID, MAX_DATA_BYTES, checkApp, componentsOf } from "@uniqlaw/console/apps-catalog";
import { TemplateError, fillString } from "./template.ts";
import { LOGIC_FILE, SCRIPT_MAX_MS } from "./scripts.ts";

export const APP_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const ACTION_NAME = /^[A-Za-z][\w-]{0,63}$/;
/** Copies of an app's definition kept in its `.history/`. */
/** Not an app: the session `app:new` is where the owner asks for one before there is any (docs/design/apps.md §5.1). */
export const NEW_APP = "new";
export const HISTORY_KEEP = 20;
/** The shortest a poll source may wait between two runs, in seconds. */
export const MIN_POLL_SECONDS = 2;
/** The shortest time between two runs of a `tick` source (design appendix C). */
export const MIN_TICK_MS = 50;
const SCRIPT_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
/** The longest a command action may run. */
export const MAX_COMMAND_MS = 300_000;
/** An HTML app's page, and each other file a tool writes into an app's folder. */
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_FILES = 64;
/** Under every HTML app's address, the daemon's own files (the bridge's library): not a name an app may use. */
export const RESERVED_DIR = "_uniqlaw";

const pointer = z.string().regex(/^(\/([^~]|~[01])*)?$|^\/$/, "must be a JSON Pointer, like /lights/kitchen");
const common = {
  /** Leave a line for the agent of the app's session: the owner did this. */
  tell: z.boolean().optional(),
  /** A line shown to whoever pressed, when it worked. */
  toast: z.string().max(200).optional(),
};
const patchOp = z.object({ op: z.enum(["add", "remove", "replace", "move", "copy", "test"]), path: z.string(), from: z.string().optional(), value: z.json().optional() }).strict();

const stateAction = z.object({ type: z.literal("state"), patch: z.array(patchOp).min(1).max(100), ...common }).strict();
const httpAction = z.object({
  type: z.literal("http"), method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"), url: z.string().min(1).max(4000),
  headers: z.record(z.string(), z.string()).optional(), body: z.json().optional(),
  /** Where the answer goes in the data model; `pick`: only this part of the answer. */
  into: pointer.optional(), pick: pointer.optional(), timeoutMs: z.number().int().min(100).max(60_000).optional(), ...common,
}).strict();
const toolAction = z.object({ type: z.literal("tool"), tool: z.string().regex(/^[a-z][a-z0-9_]*$/), args: z.record(z.string(), z.json()).optional(), into: pointer.optional(), pick: pointer.optional(), ...common }).strict();
const agentAction = z.object({
  type: z.literal("agent"), prompt: z.string().min(1).max(4000),
  /** Who runs it: "app" (the app's own session) or a session key. Default: the manifest's. */
  session: z.string().min(1).max(200).optional(),
  /** Parts of the data model sent along, as JSON Pointers. */
  data: z.array(pointer).max(20).optional(),
}).strict();
/** A program of this machine, started as it is written (no shell), in the app's folder. Its standard input is
 *  `{params, data}` as JSON; what it prints, as JSON, goes `into` the data. `env`: names of the settings' env it
 *  gets as environment variables. */
const argv = z.array(z.string().max(4000)).min(1).max(64).refine((a) => a[0] !== "", "the name of the program is empty");
const envList = z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(32);
const commandAction = z.object({
  type: z.literal("command"), argv, env: envList.optional(), into: pointer.optional(), pick: pointer.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_COMMAND_MS).optional(), ...common,
}).strict();
/** A function of the app's logic.js, run in a sandbox (design §4.12): it gets the data model and a context, and
 *  answers the data as it is now. */
const scriptAction = z.object({
  type: z.literal("script"), function: z.string().regex(SCRIPT_NAME, "a function's name: letters, digits, _ and $"),
  timeoutMs: z.number().int().min(10).max(SCRIPT_MAX_MS).optional(), ...common,
}).strict();
const action = z.discriminatedUnion("type", [stateAction, httpAction, commandAction, toolAction, scriptAction, agentAction]);
export type AppAction = z.infer<typeof action>;

const pollSource = z.object({ type: z.literal("poll"), every: z.number().min(MIN_POLL_SECONDS).max(86_400), action: z.string(), into: pointer.optional() }).strict();
/** A program that keeps running while a screen shows the app: each line it prints is JSON, a patch on the data
 *  (one operation or a list), or with `into` a value put there. Started again when it ends. */
const commandSource = z.object({ type: z.literal("command"), argv, env: envList.optional(), into: pointer.optional(), restart: z.number().min(1).max(3600).optional() }).strict();
/** A clock for the app's logic: a script (or state) action run every so many milliseconds while a screen shows
 *  the app. */
const tickSource = z.object({ type: z.literal("tick"), every: z.number().int().min(MIN_TICK_MS).max(3_600_000), action: z.string() }).strict();
const source = z.discriminatedUnion("type", [pollSource, commandSource, tickSource]);
export type AppSource = z.infer<typeof source>;

/** The path of a file in an app's folder as a tool or a screen may name it, or what is wrong with it. `own`: a
 *  tool's write, which may not touch the files the store keeps. */
export function appFilePath(raw: string, own = false): { path: string } | { error: string } {
  const parts = raw.split("/");
  if (!raw || raw.length > 200 || parts.length > 6) return { error: "is not a file's path in the app's folder" };
  for (const part of parts) if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(part) || part.endsWith(".")) return { error: 'has a part that is not a plain name (letters, digits, ".", "_", "-", not starting with ".")' };
  if (parts[0] === RESERVED_DIR) return { error: `"${RESERVED_DIR}" is the daemon's own` };
  if (own && parts.length === 1 && ["app.json", "ui.json", "data.json", "index.html"].includes(raw)) return { error: "is kept by the app's own tools: use manifest, ui, html and app_data" };
  return { path: parts.join("/") };
}
/** The command actions and sources of a manifest, as text: two manifests that run the same programs give the same. */
export function commandsOf(m: { actions: Record<string, AppAction>; sources: Record<string, AppSource> } | undefined): string[] {
  if (!m) return [];
  return [...Object.entries(m.actions).filter(([, a]) => a.type === "command").map(([k, a]) => `action ${k} ${JSON.stringify(a)}`),
    ...Object.entries(m.sources).filter(([, v]) => v.type === "command").map(([k, v]) => `source ${k} ${JSON.stringify(v)}`)].sort();
}
/** What a save may not do, said by who asks for it. */
export interface SaveLimits {
  /** Set when the caller may not run programs on this machine: it can neither add nor change a command, nor write
   *  files into an app that has one. The text is what it is told. */
  noCommands?: string;
}

const LATER_ACTIONS: Record<string, string> = { mcp: "actions are not available yet: use \"http\" or \"tool\"" };
const LATER_SOURCES: Record<string, string> = { ws: "sources are not available yet: use \"poll\"", sse: "sources are not available yet: use \"poll\"" };

/** What a tool may set. `id`, `rev`, `createdBy` are the store's; `pinned` and `order` are the owner's. */
const manifestInput = z.object({
  name: z.string().trim().min(1).max(80), icon: z.string().max(16).optional(), description: z.string().max(300).optional(),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour as #rrggbb").optional(), status: z.string().max(200).optional(),
  tier: z.enum(["ui", "html"]).default("ui"), catalog: z.literal(CATALOG_ID).default(CATALOG_ID),
  session: z.string().min(1).max(200).default("app"),
  actions: z.record(z.string().regex(ACTION_NAME, "action names are letters, digits, _ and -, starting with a letter"), z.unknown()).default({}),
  sources: z.record(z.string().regex(ACTION_NAME), z.unknown()).default({}),
}).strict();

export interface Manifest {
  id: string; name: string; icon?: string; description?: string; tier: "ui" | "html"; catalog: string; session: string;
  /** The app's own colour, and one line about how things are now: a template over its data. */
  accent?: string; status?: string;
  actions: Record<string, AppAction>; sources: Record<string, AppSource>;
  pinned?: boolean; order?: number; createdBy?: string; rev: number;
}
/** The line of a manifest's `status` as it reads now: its `{{data…}}` filled in from the app's data. */
export function statusLine(template: string | undefined, data: Json): string | undefined {
  if (!template) return undefined;
  try { const s = fillString(template, { params: {}, data, now: new Date(), id: () => "" }); return (typeof s === "string" ? s : JSON.stringify(s)).replace(/\s+/g, " ").trim().slice(0, 200) || undefined; }
  catch { return undefined; }
}
/** What a list of apps and an app's document say about how it looks. */
export const looksOf = (m: Manifest, data: Json): { accent?: string; status?: string } => { const status = statusLine(m.status, data); return { ...(m.accent ? { accent: m.accent.toLowerCase() } : {}), ...(status ? { status } : {}) }; };

export interface AppSummary { id: string; name: string; icon?: string; description?: string; accent?: string; status?: string; tier: "ui" | "html"; rev: number; pinned: boolean; order?: number; error?: string }
export interface LoadedApp { manifest: Manifest; ui: Component[]; data: Json; seq: number;
  /** The files are there but can't be used as they are (changed by hand): what is wrong. Drawn as an error. */
  error?: string }
export interface Snapshot { rev: number; at: string; name: string }

/** What was wrong with what a tool sent: every issue, so the agent can fix them in one go. */
/** Said to an agent that asks for a new HTML app (design §4.4, §7): our own apps are drawn natively. */
export const NO_NEW_HTML = "HTML apps are no longer made (the ones that exist stay, and can be changed). Make it of components (tier \"ui\"): draw what they can't with a Canvas, and put rules of its own (a game, a simulation) in logic.js, run by \"script\" actions. The uniqlaw-apps skill has both, with examples";

export class AppError extends Error {
  constructor(message: string, readonly issues: Issue[] = []) {
    super(issues.length ? `${message}\n${issues.map((i) => `- ${i.path || "/"}: ${i.message}`).join("\n")}` : message);
  }
}

export type AppChange =
  | { op: "data"; app: string; seq: number; patch: PatchOp[] }
  | { op: "def" | "removed"; app: string; rev: number };

interface Cached { app: LoadedApp; stamps: string }

const readJson = (file: string): Json | undefined => { try { return JSON.parse(readFileSync(file, "utf8")) as Json; } catch { return undefined; } };
const stamp = (file: string): string => { try { const s = statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } };
function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}
const zodIssues = (e: z.ZodError, at: string): Issue[] => e.issues.map((i) => ({ path: `${at}${i.path.length ? `/${i.path.join("/")}` : ""}`, message: i.message }));

export class AppStore {
  readonly dir: string;
  private cache = new Map<string, Cached>();
  /** The data's sequence number an app, kept across reloads of its files (in memory only: clients fetch again
   *  after a restart). */
  private seqs = new Map<string, number>();
  private listeners = new Set<(c: AppChange) => void>();

  constructor(private o: { projectDir: string; now?: () => Date }) { this.dir = join(o.projectDir, "apps"); }

  onChange(f: (c: AppChange) => void): () => void { this.listeners.add(f); return () => this.listeners.delete(f); }
  private emit(c: AppChange): void { for (const f of this.listeners) { try { f(c); } catch { /* a listener's own trouble */ } } }
  private now(): Date { return this.o.now?.() ?? new Date(); }
  private folder(id: string): string {
    if (!APP_ID.test(id)) throw new AppError(`"${id}" is not an app id: lower-case letters, digits and "-", at most 64`);
    if (id === NEW_APP) throw new AppError(`"${NEW_APP}" is taken (it is where the owner asks for a new app): pick an id that says what the app is`);
    return join(this.dir, id);
  }
  private files(id: string) { const d = this.folder(id); return { dir: d, manifest: join(d, "app.json"), ui: join(d, "ui.json"), html: join(d, "index.html"), data: join(d, "data.json"), history: join(d, ".history") }; }
  /** The app's folder: where its commands run and its HTML files are. */
  dirOf(id: string): string { return this.folder(id); }
  /** An HTML app's page, or undefined when it has none. */
  html(id: string): string | undefined { try { return readFileSync(this.files(id).html, "utf8"); } catch { return undefined; } }
  /** The app's logic.js, when it has one. */
  logic(id: string): string | undefined { try { return readFileSync(join(this.files(id).dir, LOGIC_FILE), "utf8"); } catch { return undefined; } }
  /** The other files of an app's folder (not the store's own, not hidden ones), with their sizes. */
  otherFiles(id: string): { path: string; bytes: number }[] {
    const out: { path: string; bytes: number }[] = [], root = this.files(id).dir;
    const walk = (rel: string, depth: number): void => {
      let names: string[];
      try { names = readdirSync(join(root, rel)).sort(); } catch { return; }
      for (const name of names) {
        if (out.length >= 500) return;
        const path = rel ? `${rel}/${name}` : name;
        if (name.startsWith(".") || (!rel && ["app.json", "ui.json", "data.json", "index.html"].includes(name))) continue;
        let st; try { st = statSync(join(root, path)); } catch { continue; }
        if (st.isDirectory()) { if (depth < 5) walk(path, depth + 1); } else if (st.isFile()) out.push({ path, bytes: st.size });
      }
    };
    walk("", 0);
    return out;
  }
  has(id: string): boolean { return APP_ID.test(id) && id !== NEW_APP && existsSync(join(this.dir, id, "app.json")); }

  ids(): string[] {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return []; }
    return names.filter((n) => this.has(n)).sort();
  }

  /** Every app, pinned ones first, then by name. One that can't be read is listed with what is wrong. */
  list(): AppSummary[] {
    const out: AppSummary[] = [];
    for (const id of this.ids()) {
      const a = this.load(id);
      if (!a) continue;
      const m = a.manifest;
      out.push({ id, name: m.name, ...(m.icon ? { icon: m.icon } : {}), ...(m.description ? { description: m.description } : {}), ...looksOf(m, a.data), tier: m.tier, rev: m.rev, pinned: !!m.pinned,
        ...(m.order !== undefined ? { order: m.order } : {}), ...(a.error ? { error: a.error } : {}) });
    }
    return out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (a.order ?? 1e9) - (b.order ?? 1e9) || a.name.localeCompare(b.name));
  }

  /** The app as its files have it now. Read again when a file's time or size changed; a change made by hand is
   *  announced like one made by a tool. */
  load(id: string): LoadedApp | undefined {
    if (!this.has(id)) { this.cache.delete(id); return undefined; }
    const f = this.files(id);
    const stamps = [f.manifest, f.ui, f.data, f.html].map(stamp).join("|");
    const had = this.cache.get(id);
    if (had?.stamps === stamps) return had.app;
    const app = this.read(id);
    this.cache.set(id, { app, stamps });
    if (had) {
      if (!equal(had.app.data, app.data)) { app.seq = this.bump(id); this.emit({ op: "data", app: id, seq: app.seq, patch: [{ op: "replace", path: "", value: app.data }] }); }
      if (!equal(had.app.manifest as unknown as Json, app.manifest as unknown as Json) || !equal(had.app.ui, app.ui) || had.stamps.split("|")[3] !== stamps.split("|")[3]) this.emit({ op: "def", app: id, rev: app.manifest.rev });
    }
    return app;
  }

  private bump(id: string): number { const n = (this.seqs.get(id) ?? 0) + 1; this.seqs.set(id, n); return n; }

  /** Read leniently: whatever can be used is, and the rest is said in `error`. */
  private read(id: string): LoadedApp {
    const f = this.files(id);
    const problems: string[] = [];
    const raw = readJson(f.manifest);
    const base: Manifest = { id, name: id, tier: "ui", catalog: CATALOG_ID, session: "app", actions: {}, sources: {}, rev: 0 };
    let manifest = base;
    if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) problems.push("app.json is not a JSON object");
    else {
      const { id: _id, rev, pinned, order, createdBy, ...rest } = raw as Obj;
      const parsed = this.parseManifest(rest);
      if (parsed.issues.length) problems.push(`app.json: ${parsed.issues.slice(0, 3).map((i) => `${i.path} ${i.message}`).join("; ")}`);
      manifest = { ...base, ...(parsed.manifest ?? { name: typeof rest.name === "string" && rest.name ? rest.name : id, ...(typeof rest.icon === "string" ? { icon: rest.icon } : {}) }),
        id, rev: typeof rev === "number" && rev >= 0 ? Math.floor(rev) : 0, ...(pinned === true ? { pinned: true } : {}), ...(typeof order === "number" ? { order } : {}),
        ...(typeof createdBy === "string" ? { createdBy } : {}) };
    }
    const data = existsSync(f.data) ? readJson(f.data) : {};
    if (data === undefined) problems.push("data.json is not JSON");
    let ui: Component[] = [];
    if (manifest.tier === "ui") {
      const got = componentsOf(readJson(f.ui));
      if (got.issues.length) problems.push(`ui.json ${got.issues[0]!.message}`);
      else {
        ui = got.components;
        const check = checkApp(ui, Object.keys(manifest.actions), data ?? {});
        if (check.errors.length) problems.push(`ui.json: ${check.errors.slice(0, 3).map((i) => `${i.path} ${i.message}`).join("; ")}`);
      }
    } else if (!existsSync(f.html)) problems.push("index.html is missing");
    return { manifest, ui, data: data ?? {}, seq: this.seqs.get(id) ?? this.bump(id), ...(problems.length ? { error: problems.join(" · ") } : {}) };
  }

  /** The manifest a tool or a file gives, checked: its own fields, each action and each source. */
  private parseManifest(input: unknown): { manifest?: Omit<Manifest, "id" | "rev">; issues: Issue[] } {
    const top = manifestInput.safeParse(input);
    if (!top.success) return { issues: zodIssues(top.error, "/manifest") };
    const issues: Issue[] = [];
    const actions: Record<string, AppAction> = {};
    for (const [name, raw] of Object.entries(top.data.actions)) {
      const type = typeof raw === "object" && raw !== null ? (raw as Obj).type : undefined;
      if (typeof type === "string" && LATER_ACTIONS[type]) { issues.push({ path: `/manifest/actions/${name}`, message: `"${type}" ${LATER_ACTIONS[type]}` }); continue; }
      const p = action.safeParse(raw);
      if (!p.success) { issues.push(...zodIssues(p.error, `/manifest/actions/${name}`).map((i) => i.path.endsWith("/type") ? { ...i, message: 'must be "state", "http", "command", "tool", "script" or "agent"' } : i)); continue; }
      actions[name] = p.data;
    }
    const sources: Record<string, AppSource> = {};
    for (const [name, raw] of Object.entries(top.data.sources)) {
      const type = typeof raw === "object" && raw !== null ? (raw as Obj).type : undefined;
      if (typeof type === "string" && LATER_SOURCES[type]) { issues.push({ path: `/manifest/sources/${name}`, message: `"${type}" ${LATER_SOURCES[type]}` }); continue; }
      const p = source.safeParse(raw);
      if (!p.success) { issues.push(...zodIssues(p.error, `/manifest/sources/${name}`).map((i) => i.path.endsWith("/type") ? { ...i, message: 'must be "poll", "tick" or "command"' } : i)); continue; }
      if (p.data.type === "command") { sources[name] = p.data; continue; }
      const target = actions[p.data.action];
      if (!target) issues.push({ path: `/manifest/sources/${name}/action`, message: `the action "${p.data.action}" is not defined` });
      else if (p.data.type === "tick") { if (target.type !== "script" && target.type !== "state") issues.push({ path: `/manifest/sources/${name}/action`, message: `a tick runs a "script" or a "state" action; "${p.data.action}" is "${target.type}" (for a request every few seconds use a "poll" source)` }); }
      else if (target.type === "agent") issues.push({ path: `/manifest/sources/${name}/action`, message: "a source can't run an \"agent\" action: use a cron job, whose agent calls app_data" });
      else if (!p.data.into && !("into" in target && target.into) && target.type !== "state" && target.type !== "script") issues.push({ path: `/manifest/sources/${name}`, message: "has nowhere to put the result: give \"into\" here or on the action" });
      sources[name] = p.data;
    }
    const { actions: _a, sources: _s, ...rest } = top.data;
    return { ...(issues.length ? {} : { manifest: { ...rest, actions, sources } as Omit<Manifest, "id" | "rev"> }), issues };
  }

  /** Create an app or replace its definition: checked first, then a copy of what was there, then written.
   *  `data`: the data model to start with (a new app's is `{}`); left alone when not given. */
  save(id: string, input: { manifest: unknown; ui?: unknown; html?: string; files?: Record<string, string | null>; data?: Json }, by?: string, limits: SaveLimits = {}): { rev: number; created: boolean; warnings: Issue[] } {
    const f = this.files(id);
    const had = this.load(id);
    const { id: _id, rev: _rev, pinned: _p, order: _o, createdBy: _c, ...given } = (typeof input.manifest === "object" && input.manifest !== null && !Array.isArray(input.manifest) ? input.manifest : {}) as Obj;
    if (typeof _id === "string" && _id !== id) throw new AppError(`the manifest's id "${_id}" is not the app's, "${id}"`);
    const parsed = this.parseManifest(given);
    const issues = [...parsed.issues];
    const html = given.tier === "html";
    const got = html ? { components: [] as Component[], issues: [] as Issue[], data: undefined } : componentsOf(input.ui as Json);
    issues.push(...got.issues.map((i) => ({ path: `/ui${i.path}`, message: i.message })));
    if (html) {
      if (input.ui !== undefined) issues.push({ path: "/ui", message: "an HTML app has no components: give html, or make it tier \"ui\"" });
      if (input.html === undefined && !existsSync(f.html)) issues.push({ path: "/html", message: "is missing: an HTML app needs its page" });
      else if (input.html !== undefined && Buffer.byteLength(input.html) > MAX_HTML_BYTES) issues.push({ path: "/html", message: `is ${Buffer.byteLength(input.html)} bytes; the most is ${MAX_HTML_BYTES}. Put scripts and styles in files beside it` });
    } else if (input.html !== undefined) issues.push({ path: "/html", message: "is for an HTML app: set the manifest's tier to \"html\"" });
    const files: [string, string | null][] = [];
    const named = Object.entries(input.files ?? {});
    if (named.length > MAX_FILES) issues.push({ path: "/files", message: `has ${named.length} files; the most in one save is ${MAX_FILES}` });
    for (const [raw, text] of named) {
      const at = appFilePath(raw, true);
      if ("error" in at) issues.push({ path: `/files/${raw}`, message: at.error });
      else if (text !== null && Buffer.byteLength(text) > MAX_FILE_BYTES) issues.push({ path: `/files/${raw}`, message: `is ${Buffer.byteLength(text)} bytes; the most is ${MAX_FILE_BYTES}` });
      else files.push([at.path, text]);
    }
    // Who may not run programs here can't get one run through an app either: not by a new command, and not by
    // rewriting a file that an existing command runs. The page is such a file too (`sh index.html`).
    if (limits.noCommands && parsed.manifest) {
      const before = new Set(commandsOf(had?.manifest)), now = commandsOf(parsed.manifest);
      if (now.some((c) => !before.has(c))) issues.push({ path: "/manifest", message: limits.noCommands });
      else if (now.length && files.length) issues.push({ path: "/files", message: `this app runs commands: ${limits.noCommands}` });
      else if (now.length && input.html !== undefined && input.html !== this.html(id)) issues.push({ path: "/html", message: `this app runs commands: ${limits.noCommands}` });
    }
    // A script action runs a function of logic.js: the file has to be there once this is saved.
    const scripted = Object.entries(parsed.manifest?.actions ?? {}).filter(([, a]) => a.type === "script").map(([k]) => k);
    const logic = files.find(([path]) => path === LOGIC_FILE);
    if (scripted.length && (logic ? logic[1] === null : !existsSync(join(f.dir, LOGIC_FILE))))
      issues.push({ path: `/files/${LOGIC_FILE}`, message: `is missing: the action "${scripted[0]}" runs a function of it. Send it in files: {"${LOGIC_FILE}": "function …"}` });
    const data = input.data ?? (had ? had.data : got.data ?? {});
    const bytes = Buffer.byteLength(JSON.stringify(data));
    if (bytes > MAX_DATA_BYTES) issues.push({ path: "/data", message: `is ${bytes} bytes; the most is ${MAX_DATA_BYTES}. Keep large data in a file of the app's folder` });
    // The status line is shown to every screen: the app's data may be in it, the settings' env may not.
    if (typeof given.status === "string") try { fillString(given.status, { params: {}, data: data as Json, now: new Date(), id: () => "" }); } catch (e) { issues.push({ path: "/manifest/status", message: e instanceof TemplateError ? e.message : String(e) }); }
    const actions = Object.keys((given.actions as Obj | undefined) ?? {});
    const check = got.issues.length || html ? undefined : checkApp(got.components, actions, data);
    if (check) issues.push(...check.errors);
    if (issues.length || !parsed.manifest) throw new AppError(`The app "${id}" was not saved:`, issues);

    const rev = (had?.manifest.rev ?? 0) + 1;
    if (had) this.snapshot(id, had.manifest.rev);
    mkdirSync(f.dir, { recursive: true });
    const m = had?.manifest;
    const manifest: Manifest = { id, ...parsed.manifest, ...(m?.pinned ? { pinned: true } : {}), ...(m?.order !== undefined ? { order: m.order } : {}),
      ...(m?.createdBy ?? by ? { createdBy: m?.createdBy ?? by } : {}), rev };
    if (html) { if (input.html !== undefined) writeFileSync(f.html, input.html); }
    else writeJson(f.ui, got.components);
    for (const [path, text] of files) {
      const file = join(f.dir, path);
      if (text === null) rmSync(file, { force: true });
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
        // A script says what runs it in its first line: a command can then name it as its program.
        chmodSync(file, text.startsWith("#!") ? 0o755 : 0o644);
      }
    }
    if (input.data !== undefined || !existsSync(f.data)) writeJson(f.data, data);
    writeJson(f.manifest, manifest);
    const before = had?.data;
    this.cache.delete(id);
    const now = this.load(id)!;
    if (before !== undefined && !equal(before, now.data)) { now.seq = this.bump(id); this.emit({ op: "data", app: id, seq: now.seq, patch: [{ op: "replace", path: "", value: now.data }] }); }
    this.emit({ op: "def", app: id, rev });
    return { rev, created: !had, warnings: check?.warnings ?? [] };
  }

  /** A JSON Patch on the manifest or the components, then saved like any other change. In `ui.json` a path may
   *  name a component by its id instead of its place in the list: `/temp/label`, and `add /newId` puts one in. */
  patch(id: string, file: "app.json" | "ui.json", ops: PatchOp[], by?: string, limits: SaveLimits = {}): { rev: number; warnings: Issue[] } {
    const had = this.need(id);
    const { id: _i, rev: _r, pinned: _p, order: _o, createdBy: _c, ...manifest } = had.manifest;
    let next: { manifest: unknown; ui?: unknown };
    const html = had.manifest.tier === "html";
    if (html && file === "ui.json") throw new AppError(`"${id}" is an HTML app and has no ui.json: send its page again with app_save`);
    try {
      if (file === "app.json") next = { manifest: applyPatch(manifest as unknown as Json, ops), ...(html ? {} : { ui: had.ui }) };
      else {
        let ui: Json = clone(had.ui);
        for (const op of ops) ui = applyPatch(ui, [byId(ui as Component[], op)]);
        next = { manifest, ui };
      }
    } catch (e) {
      if (e instanceof PatchError) throw new AppError(`The patch on ${file} of "${id}" did not apply: ${e.message}`);
      throw e;
    }
    // Made an HTML app into one of components, or the other way: that needs the other half, so a whole save.
    const tier = (next.manifest as Obj | null)?.tier ?? "ui";
    if (tier === "html" && !html) throw new AppError(`The app "${id}" was not changed:`, [{ path: "/manifest/tier", message: NO_NEW_HTML }]);
    if ((tier === "html") !== html) throw new AppError(`Changing the tier of "${id}" needs the other kind of content: save it whole with app_save`);
    const r = this.save(id, next, by, limits);
    return { rev: r.rev, warnings: r.warnings };
  }

  /** A JSON Patch on the data model: written, and told to whoever has the app open. */
  data(id: string, ops: PatchOp[]): { seq: number; bytes: number; changed: boolean } {
    const had = this.need(id, true);
    let next: Json;
    try { next = applyPatch(had.data, ops); }
    catch (e) { if (e instanceof PatchError) throw new AppError(`The patch on the data of "${id}" did not apply: ${e.message}`); throw e; }
    const text = JSON.stringify(next, null, 2);
    const bytes = Buffer.byteLength(text);
    if (equal(had.data, next)) return { seq: had.seq, bytes, changed: false };
    if (bytes > MAX_DATA_BYTES) throw new AppError(`The data of "${id}" would be ${bytes} bytes; the most is ${MAX_DATA_BYTES}. Keep large data in a file of the app's folder.`);
    const f = this.files(id);
    writeJson(f.data, next);
    had.data = next;
    had.seq = this.bump(id);
    const c = this.cache.get(id);
    if (c) c.stamps = [f.manifest, f.ui, f.data, f.html].map(stamp).join("|");
    this.emit({ op: "data", app: id, seq: had.seq, patch: ops });
    return { seq: had.seq, bytes, changed: true };
  }

  /** The owner's own marks: pinned, and the place among the pinned. Not a new revision. */
  pin(id: string, o: { pinned?: boolean; order?: number | null }): Manifest {
    const had = this.need(id, true);
    const m: Manifest = { ...had.manifest };
    if (o.pinned !== undefined) { if (o.pinned) m.pinned = true; else delete m.pinned; }
    if (o.order !== undefined) { if (o.order === null) delete m.order; else m.order = o.order; }
    writeJson(this.files(id).manifest, m);
    this.cache.delete(id);
    this.emit({ op: "def", app: id, rev: m.rev });
    return this.load(id)!.manifest;
  }

  private need(id: string, broken = false): LoadedApp {
    const a = this.load(id);
    if (!a) throw new AppError(`There is no app "${id}"${this.ids().length ? ` (there are: ${this.ids().join(", ")})` : ""}`);
    if (a.error && !broken) throw new AppError(`The app "${id}" can't be changed in parts as it is (${a.error}): save it whole with app_save`);
    return a;
  }

  private snapshot(id: string, rev: number): void {
    const f = this.files(id);
    const to = join(f.history, `${this.now().toISOString().replace(/[:.]/g, "-")}-r${rev}`);
    mkdirSync(to, { recursive: true });
    for (const name of ["app.json", "ui.json", "index.html", "data.json", LOGIC_FILE]) if (existsSync(join(f.dir, name))) cpSync(join(f.dir, name), join(to, name));
    const all = this.snapshots(id);
    for (const old of all.slice(0, Math.max(0, all.length - HISTORY_KEEP))) rmSync(join(f.history, old.name), { recursive: true, force: true });
  }

  /** Oldest first. */
  private snapshots(id: string): Snapshot[] {
    let names: string[];
    try { names = readdirSync(this.files(id).history); } catch { return []; }
    return names.map((name) => /^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)-(\d+)Z-r(\d+)$/.exec(name)).filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ name: m[0], rev: Number(m[3]), at: `${m[1]!.slice(0, 13)}:${m[1]!.slice(14, 16)}:${m[1]!.slice(17)}.${m[2]}Z` })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The revisions that can be brought back, newest first, with what each one was called. */
  history(id: string): { rev: number; at: string; name?: string; components?: number }[] {
    this.need(id, true);
    const f = this.files(id);
    return this.snapshots(id).reverse().map((s) => {
      const m = readJson(join(f.history, s.name, "app.json")), ui = readJson(join(f.history, s.name, "ui.json"));
      return { rev: s.rev, at: s.at, ...(m && typeof m === "object" && !Array.isArray(m) && typeof m.name === "string" ? { name: m.name } : {}), ...(Array.isArray(ui) ? { components: ui.length } : {}) };
    });
  }

  /** Bring a kept revision back as a new one (so going back can itself be undone). The data stays as it is. */
  rollback(id: string, rev: number, by?: string, limits: SaveLimits = {}): { rev: number; from: number; warnings: Issue[] } {
    this.need(id, true);
    const snap = this.snapshots(id).reverse().find((s) => s.rev === rev);
    if (!snap) throw new AppError(`"${id}" has no kept revision ${rev} (kept: ${this.snapshots(id).map((s) => s.rev).join(", ") || "none"})`);
    const from = join(this.files(id).history, snap.name);
    const manifest = readJson(join(from, "app.json"));
    const wasHtml = typeof manifest === "object" && manifest !== null && !Array.isArray(manifest) && manifest.tier === "html";
    let page: string | undefined;
    if (wasHtml) try { page = readFileSync(join(from, "index.html"), "utf8"); } catch { throw new AppError(`revision ${rev} of "${id}" has no index.html kept`); }
    // The logic belongs to the definition: the revision's own comes back with it, or goes when it had none.
    let logic: string | null = null;
    try { logic = readFileSync(join(from, LOGIC_FILE), "utf8"); } catch { /* it had none */ }
    const files = logic !== null || existsSync(join(this.files(id).dir, LOGIC_FILE)) ? { files: { [LOGIC_FILE]: logic } } : {};
    const r = this.save(id, wasHtml ? { manifest, html: page!, ...files } : { manifest, ui: readJson(join(from, "ui.json")), ...files }, by, limits);
    return { rev: r.rev, from: rev, warnings: r.warnings };
  }

  /** Not really deleted: the folder goes to `apps/.history/`. */
  delete(id: string): { movedTo: string } {
    const had = this.need(id, true);
    const to = join(this.dir, ".history", `${this.now().toISOString().replace(/[:.]/g, "-")}-${id}`);
    mkdirSync(join(this.dir, ".history"), { recursive: true });
    renameSync(this.files(id).dir, to);
    this.cache.delete(id);
    this.seqs.delete(id);
    this.emit({ op: "removed", app: id, rev: had.manifest.rev });
    return { movedTo: to };
  }

  /** The value at a pointer of the data model. */
  dataAt(id: string, path: string): Json | undefined { return getAt(this.need(id, true).data, path); }
}

/** A patch operation on the list of components whose path starts with a component's id, as one by its place. */
function byId(ui: Component[], op: PatchOp): PatchOp {
  const fix = (path: string, adding: boolean): { path: string; id?: string } => {
    const m = /^\/([^/]+)(\/.*)?$/.exec(path);
    if (!m || /^(\d+|-)$/.test(m[1]!)) return { path };
    const at = ui.findIndex((c) => c?.id === m[1]);
    if (at >= 0) return { path: `/${at}${m[2] ?? ""}` };
    if (adding && !m[2]) return { path: "/-", id: m[1]! };
    throw new PatchError(0, `there is no component "${m[1]}"`);
  };
  const to = fix(op.path, op.op === "add");
  const value = to.id !== undefined && "value" in op && typeof op.value === "object" && op.value !== null && !Array.isArray(op.value) ? { id: to.id, ...op.value } : (op as { value?: Json }).value;
  return { ...op, path: to.path, ...("from" in op && typeof op.from === "string" ? { from: fix(op.from, false).path } : {}), ...(value !== undefined ? { value } : {}) } as PatchOp;
}
