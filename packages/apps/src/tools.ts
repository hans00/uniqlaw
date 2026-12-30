// The tools agents make and change apps with (docs/design/apps.md §4.2), tool group `apps`. They go through the
// store, so every change is checked, kept as a revision, and shown at once on the screens that have the app open.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { GatewayTool } from "@uniqlaw/core";
import { getAt, type Json, type PatchOp } from "@uniqlaw/console/apps-model";
import { NOT_DRAWN, type AppClient } from "@uniqlaw/console/apps-catalog";
import { AppError, NO_NEW_HTML, MAX_FILE_BYTES, MAX_HTML_BYTES, type AppStore, type SaveLimits } from "./store.ts";
import { LOGIC_FILE, type Scripts } from "./scripts.ts";

const id = z.string().describe("the app's id: lower-case letters, digits and \"-\"");
// Any JSON value. Not `z.json()`: its schema refers to itself in a way Gemini refuses, and with it every request that
// lists the tool (core's schema-loops.ts). What comes over MCP is JSON already, and the store checks what it means.
const json = z.unknown();
const ops = z.array(z.object({ op: z.enum(["add", "remove", "replace", "move", "copy", "test"]), path: z.string(), from: z.string().optional(), value: json.optional() }))
  .min(1).max(500).describe("JSON Patch (RFC 6902) operations");

/** The shape of a value, not the value: what an agent needs to write bindings, without the whole data model. */
export function shapeOf(v: Json | undefined, depth = 4): Json {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return depth <= 0 ? `array(${v.length})` : { [`array(${v.length})`]: v.length ? shapeOf(v[0], depth - 1) : "empty" };
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (depth <= 0) return `object(${keys.length})`;
    return Object.fromEntries([...keys.slice(0, 40).map((k): [string, Json] => [k, shapeOf(v[k], depth - 1)]), ...(keys.length > 40 ? [["…", `${keys.length - 40} more`] as [string, Json]] : [])]);
  }
  return typeof v;
}

const DATA_INLINE = 4000;
const HTML_INLINE = 60_000;

/** `mayRunCommands`: whether the chat that calls may run programs on this machine at all (its channel has the
 *  `bash` tool group). One that may not can't add or change an app's commands either. */
export function appTools(store: AppStore, o: { mayRunCommands?: (caller: string) => boolean; /** Where apps' scripts run: with it, a save reads logic.js first. */ scripts?: () => Scripts } = {}): GatewayTool[] {
  // What is wrong with an app's logic.js for the script actions that use it: it can't be read at all, or a
  // function an action names is not in it. Asked of the sandbox itself (nothing here reads JavaScript).
  const logicIssues = async (code: string | undefined, manifest: unknown): Promise<{ path: string; message: string }[]> => {
    const actions = typeof manifest === "object" && manifest !== null && !Array.isArray(manifest) ? (manifest as { actions?: unknown }).actions : undefined;
    const uses = Object.entries(typeof actions === "object" && actions !== null && !Array.isArray(actions) ? actions as Record<string, unknown> : {})
      .flatMap(([name, a]) => { const x = a as { type?: unknown; function?: unknown } | null; return x && x.type === "script" && typeof x.function === "string" ? [{ name, fn: x.function }] : []; });
    // Only a file that script actions run is the sandbox's to read: an HTML app may have a logic.js of its own,
    // written for the browser, which would not run here and need not.
    if (code === undefined || !o.scripts || !uses.length) return [];
    const r = await o.scripts().check(code, [...new Set(uses.map((u) => u.fn))]);
    if (!r.ok) return [{ path: `/files/${LOGIC_FILE}`, message: r.error }];
    return uses.filter((u) => r.missing.includes(u.fn)).map((u) => ({ path: `/manifest/actions/${u.name}/function`, message: `${LOGIC_FILE} has no function "${u.fn}" (write it as \`function ${u.fn}(data, context) { … }\` at the top of the file)` }));
  };
  const logicWarnings = async (id: string): Promise<{ path: string; message: string }[]> => {
    const app = store.load(id);
    return app ? logicIssues(store.logic(id), app.manifest).catch(() => []) : [];
  };
  const limits = (caller: string): SaveLimits => (o.mayRunCommands && !o.mayRunCommands(caller)
    ? { noCommands: "this chat may not run programs on this machine (its channel lacks the bash tool group), so it can't add or change an app's commands or the files they run. Use an \"http\" action, or ask the owner" } : {});
  const warn = (w: { path: string; message: string }[]) => (w.length ? { warnings: w.map((i) => `${i.path}: ${i.message}`) } : {});
  return [
    { name: "app_list", description: "The owner's apps (Apps tab of the console, the phone and the desktop app): id, name, description, tier, rev.", inputSchema: {},
      handler: async () => store.list().map(({ pinned, order: _o, ...a }) => ({ ...a, ...(pinned ? { pinned } : {}) })) },
    { name: "app_get", description: "Read an app: its manifest (actions, sources), its components (ui) or its page (html), the other files of its folder, and its data model. Large data comes as its shape and size; pass `path` (a JSON Pointer, e.g. \"/bills/0\") for the value at one place.",
      inputSchema: { id, path: z.string().optional().describe("a JSON Pointer into the data model: return the value there") },
      handler: async (a) => {
        const app = store.load(String(a.id));
        if (!app) throw new Error(`There is no app "${a.id}"${store.ids().length ? ` (there are: ${store.ids().join(", ")})` : ". Make one with app_save."}`);
        if (typeof a.path === "string") {
          const v = getAt(app.data, a.path);
          if (v === undefined) throw new Error(`The data of "${a.id}" has nothing at ${a.path}`);
          const text = JSON.stringify(v);
          return text.length > 20_000 ? { path: a.path, bytes: text.length, shape: shapeOf(v), note: "too large to return whole: ask for a part" } : { path: a.path, value: v };
        }
        const text = JSON.stringify(app.data);
        const page = app.manifest.tier === "html" ? store.html(String(a.id)) : undefined;
        const others = store.otherFiles(String(a.id));
        return { manifest: app.manifest, ...(app.manifest.tier === "html" ? { html: page !== undefined && page.length > HTML_INLINE ? `${page.slice(0, HTML_INLINE)}\n… (${page.length} characters in all)` : page ?? null } : { ui: app.ui }),
          ...(others.length ? { files: others } : {}), ...(text.length <= DATA_INLINE ? { data: app.data } : { dataBytes: text.length, dataShape: shapeOf(app.data) }),
          ...(app.error ? { error: app.error } : {}) };
      } },
    { name: "app_save",
      description: "Create an app or replace its definition. manifest: {name, icon?, description?, session?, actions?, sources?}. ui: the list of components (catalog uniqlaw:apps/v1), one with id \"root\". data: the data model to start with, or to replace the current one (left as it is when omitted). An HTML app that exists (manifest.tier \"html\") is changed with html (its page) in place of ui; new ones are not made. files: other text files of its folder. Everything is checked first, and nothing is saved if anything is wrong: the answer lists every problem. Read the uniqlaw-apps skill before the first app.",
      inputSchema: { id, manifest: z.record(z.string(), json), ui: json.optional().describe("the components: a list, each {id, component, …}. Not for an HTML app"),
        html: z.string().max(MAX_HTML_BYTES).optional().describe("the page (index.html) of an HTML app that exists already; a new app is made of components (ui)"),
        files: z.record(z.string(), z.string().max(MAX_FILE_BYTES).nullable()).optional().describe("other text files of the app's folder, by path: the functions its script actions run (\"logic.js\"), a script a command runs (\"actions/read.ts\"), a stylesheet or script of an HTML app (\"app.js\"). null removes one. Files not named stay"),
        data: json.optional() },
      handler: async (a, caller) => {
        // No new HTML apps, and none made out of an app of components: the page tier is kept for the ones that
        // exist and for other servers' MCP Apps. Checked here, at the agents' tool: the store still takes one
        // (a revision of an HTML app brought back, what the daemon itself keeps).
        if ((a.manifest as { tier?: unknown } | null)?.tier === "html" && store.load(String(a.id))?.manifest.tier !== "html") throw new AppError(`The app "${String(a.id)}" was not saved:`, [{ path: "/manifest/tier", message: NO_NEW_HTML }]);
        // The logic as it will be after this save: the one sent, or the one the app has.
        const sent = (a.files as Record<string, string | null> | undefined)?.[LOGIC_FILE];
        const wrong = await logicIssues(sent === null ? undefined : sent ?? store.logic(String(a.id)), a.manifest);
        if (wrong.length) throw new AppError(`The app "${String(a.id)}" was not saved:`, wrong);
        const r = store.save(String(a.id), { manifest: a.manifest, ...(a.ui !== undefined ? { ui: a.ui } : {}), ...(typeof a.html === "string" ? { html: a.html } : {}),
          ...(a.files !== undefined ? { files: a.files as Record<string, string | null> } : {}), ...(a.data !== undefined ? { data: a.data as Json } : {}) }, caller, limits(caller));
        return { saved: a.id, rev: r.rev, created: r.created, ...warn(r.warnings) };
      } },
    { name: "app_patch",
      description: "Change part of an app's definition with JSON Patch, instead of sending it all again. file \"ui.json\": paths may start with a component's id (\"/temp/label\"; add \"/newId\" with the component as value puts one in; remove \"/oldId\"). file \"app.json\": the manifest (\"/actions/refresh\", \"/name\"). Checked and saved like app_save.",
      inputSchema: { id, file: z.enum(["app.json", "ui.json"]), ops },
      handler: async (a, caller) => { const r = store.patch(String(a.id), a.file as "app.json" | "ui.json", a.ops as PatchOp[], caller, limits(caller)); return { saved: a.id, rev: r.rev, ...warn([...r.warnings, ...(a.file === "app.json" ? await logicWarnings(String(a.id)) : [])]) }; } },
    { name: "app_data",
      description: "Change an app's data model with JSON Patch; every screen showing the app updates at once. To set a value, `add` at its path (it replaces what is there); \"/list/-\" appends to a list. This is how you (or a cron job of yours) put new information into an app.",
      inputSchema: { id, ops },
      handler: async (a) => { const r = store.data(String(a.id), a.ops as PatchOp[]); return { app: a.id, seq: r.seq, bytes: r.bytes, ...(r.changed ? {} : { note: "nothing changed" }) }; } },
    { name: "app_history", description: "The earlier revisions of an app's definition that can be brought back (the last 20), newest first.", inputSchema: { id },
      handler: async (a) => ({ app: a.id, rev: store.load(String(a.id))?.manifest.rev, kept: store.history(String(a.id)) }) },
    { name: "app_rollback", description: "Bring back an earlier revision of an app's definition (from app_history) as a new revision. The data model is not touched.",
      inputSchema: { id, rev: z.number().int().nonnegative() },
      handler: async (a, caller) => { const r = store.rollback(String(a.id), Number(a.rev), caller, limits(caller)); return { app: a.id, rev: r.rev, restored: r.from, ...warn([...r.warnings, ...await logicWarnings(String(a.id))]) }; } },
    { name: "app_delete", description: "Remove an app from the owner's apps. Its folder is kept under apps/.history/, so it can be put back by hand.", inputSchema: { id },
      handler: async (a) => ({ deleted: a.id, keptAt: store.delete(String(a.id)).movedTo }) },
  ];
}

/** For the session's system prompt, when it has the tools. */
/** Where the uniqlaw-apps skill is in this install, for an agent whose provider has no skills: it reads the file. */
export const APPS_SKILL_FILE = join(import.meta.dir, "..", "..", "..", "skills", "uniqlaw-apps", "SKILL.md");

const CLIENT_NAMES: Record<AppClient, string> = { web: "The web console", phone: "The phone app", desktop: "The desktop app" };
const notDrawnLines = (): string[] => (Object.keys(NOT_DRAWN) as AppClient[]).filter((c) => NOT_DRAWN[c].length).map((c) => `${CLIENT_NAMES[c]} shows a placeholder for: ${NOT_DRAWN[c].join(", ")}.`);

export function appsPromptFragment(toolNames: string[], skillFile: string | undefined = existsSync(APPS_SKILL_FILE) ? APPS_SKILL_FILE : undefined): string | undefined {
  if (!toolNames.includes("app_save")) return undefined;
  return ["## Apps",
    "You can make small apps for the owner: a remote for their devices, a list of bills, a dashboard, a form. They open them in the Apps tab of the web console, the phone app and the desktop app; an app's buttons run actions you defined (an HTTP request, a program on this machine, a change of its data, a function of its own script, one of your tools, or a prompt handed to you). An app is made of ready components; what they can't draw (a board, a dial, a plan) is drawn on a canvas, and an app with rules of its own (a game, a simulation) has them in a small script that runs in a sandbox. `app_list`, `app_get`, `app_save`, `app_patch`, `app_data`, `app_history`, `app_rollback`, `app_delete`: use them, never write the files under `apps/` yourself. Read the `uniqlaw-apps` skill before making or changing an app: it has the components and how actions are written." + (skillFile ? ` If you have no such skill, read the file ${skillFile}.` : ""),
    ...notDrawnLines()].join("\n");
}
