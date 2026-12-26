// `{{…}}` in an action's definition (docs/design/apps.md §4.5): `params.<name>` is what the client sent, `data.<path>`
// the app's data model, `env.<NAME>` the settings' env (only where the action allows it: the secrets stay in the
// daemon), and `now`, `today`, `id`. A string that is one `{{…}}` and nothing else becomes the value itself (a
// number stays a number); inside a longer string it is put in as text. `| url` encodes for a URL, `| json` writes
// JSON. Templates are filled into the parsed definition, value by value: what is put in is never parsed again.
import type { Json, Obj } from "@uniqlaw/console/apps-model";

export interface TemplateContext {
  params: Obj;
  data: Json;
  /** Absent: `env` is not allowed here. */
  env?: Record<string, string | undefined>;
  now: Date;
  /** A new id every time it is asked. */
  id: () => string;
}
export class TemplateError extends Error {}

const ONE = /^\{\{([^{}]+)\}\}$/;
const ANY = /\{\{([^{}]+)\}\}/g;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** The env names a definition uses, so only those are resolved. */
export function envNames(value: Json | undefined, into = new Set<string>()): Set<string> {
  if (typeof value === "string") for (const m of value.matchAll(ANY)) { const e = /^\s*env\.([A-Za-z_][A-Za-z0-9_]*)/.exec(m[1]!); if (e) into.add(e[1]!); }
  else if (Array.isArray(value)) for (const v of value) envNames(v, into);
  else if (isObj(value)) for (const v of Object.values(value)) envNames(v, into);
  return into;
}

function lookup(expr: string, ctx: TemplateContext): Json | undefined {
  const [head, ...filters] = expr.split("|").map((s) => s.trim());
  const [root, ...path] = head!.split(".");
  let v: Json | undefined;
  if (root === "now" && !path.length) v = ctx.now.toISOString();
  else if (root === "today" && !path.length) v = localDay(ctx.now);
  else if (root === "id" && !path.length) v = ctx.id();
  else if (root === "env") {
    if (!ctx.env) throw new TemplateError("{{env.…}} can only be used in an http action's url, headers and body");
    if (path.length !== 1) throw new TemplateError(`{{${head}}}: write {{env.NAME}}`);
    v = ctx.env[path[0]!];
    if (v === undefined) throw new TemplateError(`{{env.${path[0]}}} is not set: add "${path[0]}" to "env" in settings.json`);
  } else if (root === "params" || root === "data") {
    v = root === "params" ? ctx.params : ctx.data;
    for (const key of path) v = Array.isArray(v) ? v[Number(key)] : isObj(v) && Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
  } else throw new TemplateError(`{{${head}}} is not known: use params.…, data.…, env.NAME, now, today or id`);
  for (const f of filters) {
    if (f === "url") v = encodeURIComponent(text(v));
    else if (f === "json") v = JSON.stringify(v ?? null);
    else if (f === "number") v = Number(v);
    else if (f === "string") v = text(v);
    else throw new TemplateError(`"| ${f}" is not known: use url, json, number or string`);
  }
  return v;
}
const text = (v: Json | undefined): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));
const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** One string. `escape`: how a value put inside a longer string is written (a JSON Pointer's `/` and `~`). */
export function fillString(s: string, ctx: TemplateContext, escape: (s: string) => string = (x) => x): Json {
  const one = ONE.exec(s);
  if (one) { const v = lookup(one[1]!, ctx); return v === undefined ? null : v; }
  return s.replace(ANY, (_, expr: string) => escape(text(lookup(expr, ctx))));
}

/** A whole value, strings inside it filled; keys are left as they are. */
export function fill(value: Json, ctx: TemplateContext): Json {
  if (typeof value === "string") return fillString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => fill(v, ctx));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]));
  return value;
}

/** A JSON Pointer with values put in: each is one token, whatever it holds. */
export function fillPointer(pointer: string, ctx: TemplateContext): string {
  const v = fillString(pointer, ctx, (x) => x.replace(/~/g, "~0").replace(/\//g, "~1"));
  if (typeof v !== "string") throw new TemplateError(`the path "${pointer}" must be text`);
  return v;
}
