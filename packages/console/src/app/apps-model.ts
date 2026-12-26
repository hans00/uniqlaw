// What the three ends share for an app's declarative tier (docs/design/apps.md §4.3), with no import at all: the
// console, the phone app and the desktop app's view.ts each take it by a relative path, as they take chat-model.ts.
//
//   JSON Pointer (RFC 6901) with A2UI's normalization and scopes · JSON Patch (RFC 6902) ·
//   a JSON Schema (2020-12) checker for the keywords A2UI's schemas and catalogs use ·
//   A2UI v1.0 messages -> surfaces -> a tree (templates, scopes, cycles, missing ids) -> rows to a depth.
//
// The catalog (uniqlaw:apps/v1), what an app must satisfy and the composite components are in apps-catalog.ts; the
// drawing of charts, gauges and dials in apps-geometry.ts. Not here: the regex dialect's safety check, several
// catalogs on one surface (@catalogId on a component).

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Obj = { [key: string]: Json };
export interface Issue { path: string; message: string; code?: string }

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

export function equal(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => own(b, k) && equal(a[k], b[k]));
  }
  return false;
}

export const clone = <T extends Json>(v: T): T => (Array.isArray(v) ? v.map(clone) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v) as T;

// ---------------------------------------------------------------------------------------------------------------
// JSON Pointer

const unescape = (s: string): string => s.replace(/~1/g, "/").replace(/~0/g, "~");
const escape = (s: string): string => s.replace(/~/g, "~0").replace(/\//g, "~1");

/** A2UI's normalization: runs of slashes are one, no slash at the end. The tokens of an absolute pointer. */
export function tokens(pointer: string): string[] {
  return pointer.split("/").filter((t) => t !== "").map(unescape);
}
export const pointerOf = (toks: string[]): string => (toks.length ? "/" + toks.map(escape).join("/") : "/");

/** A binding's path as an absolute pointer: "/x" is from the root, "x" from the scope (a template's item),
 *  "" and "." are the scope itself. */
export function absolute(path: string, scope = "/"): string {
  if (path.startsWith("/")) return pointerOf(tokens(path));
  if (path === "" || path === ".") return pointerOf(tokens(scope));
  return pointerOf([...tokens(scope), ...tokens(path)]);
}

export function getAt(doc: Json | undefined, pointer: string): Json | undefined {
  let at: Json | undefined = doc;
  for (const t of tokens(pointer)) {
    if (Array.isArray(at)) at = /^(0|[1-9]\d*)$/.test(t) ? at[Number(t)] : undefined;
    else if (isObj(at)) at = own(at, t) ? at[t] : undefined;
    else return undefined;
  }
  return at;
}

/** A2UI's updateDataModel and an input's write: the value is put at the path, what is missing on the way is made,
 *  null takes the key away. Returns the new document; the old one is not changed. */
export function setAt(doc: Json | undefined, pointer: string, value: Json): Json {
  const toks = tokens(pointer);
  if (!toks.length) return value;
  const put = (at: Json | undefined, i: number): Json => {
    const t = toks[i]!, last = i === toks.length - 1;
    if (Array.isArray(at) && (/^(0|[1-9]\d*)$/.test(t) || t === "-")) {
      const copy = at.slice(), n = t === "-" ? copy.length : Number(t);
      if (last && value === null) { if (n < copy.length) copy.splice(n, 1); }
      else { while (copy.length < n) copy.push(null); copy[n] = last ? value : put(copy[n], i + 1); }
      return copy;
    }
    const copy: Obj = isObj(at) ? { ...at } : {};
    if (last && value === null) delete copy[t];
    else copy[t] = last ? value : put(copy[t], i + 1);
    return copy;
  };
  return put(doc, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// JSON Patch (RFC 6902): what app_data and the `app` data event carry. Not part of A2UI.

export type PatchOp =
  | { op: "add" | "replace" | "test"; path: string; value: Json }
  | { op: "remove"; path: string }
  | { op: "move" | "copy"; path: string; from: string };

export class PatchError extends Error {
  constructor(public index: number, message: string) { super(`op ${index}: ${message}`); }
}

/** RFC 6901 tokens, strictly: no normalization ("" is the whole document, "/" is the key ""). */
function strictTokens(pointer: string, index: number): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new PatchError(index, `"${pointer}" is not a JSON Pointer`);
  return pointer.slice(1).split("/").map(unescape);
}

/** All the operations or none: the result is a new document, the old one is not changed. */
export function applyPatch(doc: Json, ops: PatchOp[]): Json {
  let out = clone(doc);
  ops.forEach((op, index) => {
    const fail = (m: string): never => { throw new PatchError(index, m); };
    const read = (pointer: string): Json => {
      let at: Json = out;
      for (const t of strictTokens(pointer, index)) {
        if (Array.isArray(at)) { if (!/^(0|[1-9]\d*)$/.test(t) || Number(t) >= at.length) fail(`nothing at ${pointer}`); at = at[Number(t)]!; }
        else if (isObj(at) && own(at, t)) at = at[t]!;
        else fail(`nothing at ${pointer}`);
      }
      return at;
    };
    const parent = (pointer: string): [Obj | Json[], string] => {
      const toks = strictTokens(pointer, index);
      if (!toks.length) return fail("the whole document has no parent");
      const p = read(toks.slice(0, -1).map((t) => "/" + escape(t)).join(""));
      if (!isObj(p) && !Array.isArray(p)) return fail(`${pointer}: its parent is not an object or a list`);
      return [p, toks[toks.length - 1]!];
    };
    const add = (pointer: string, value: Json): void => {
      if (pointer === "") { out = value; return; }
      const [p, key] = parent(pointer);
      if (Array.isArray(p)) {
        if (key === "-") p.push(value);
        else if (/^(0|[1-9]\d*)$/.test(key) && Number(key) <= p.length) p.splice(Number(key), 0, value);
        else fail(`${pointer}: not a place in the list`);
      } else p[key] = value;
    };
    const remove = (pointer: string): void => {
      const [p, key] = parent(pointer);
      if (Array.isArray(p)) { if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= p.length) fail(`nothing at ${pointer}`); p.splice(Number(key), 1); }
      else { if (!own(p, key)) fail(`nothing at ${pointer}`); delete p[key]; }
    };
    switch (op.op) {
      case "add": add(op.path, clone(op.value)); break;
      case "remove": remove(op.path); break;
      case "replace": read(op.path); if (op.path === "") out = clone(op.value); else { const [p, key] = parent(op.path); (p as Obj)[key] = clone(op.value); } break;
      case "test": if (!equal(read(op.path), op.value)) fail(`test failed at ${op.path}`); break;
      case "copy": add(op.path, clone(read(op.from))); break;
      case "move": {
        if (op.path !== op.from && op.path.startsWith(op.from + "/")) fail("a value cannot move into itself");
        const v = read(op.from); remove(op.from); add(op.path, v); break;
      }
      default: fail(`unknown op ${(op as { op: string }).op}`);
    }
  });
  return out;
}

/** A2UI's updateDataModel (a path and a value: put there, null takes the key away, what is missing on the way is
 *  made) as a JSON Patch that does the same to `doc`. Events and tools carry JSON Patch only (design §4.6). The
 *  patch is as small as it can be through objects; a change inside a list replaces that list. */
export function updateToPatch(doc: Json | undefined, pointer: string, value: Json): PatchOp[] {
  const after = setAt(doc, pointer, value);
  let before: Json | undefined = doc, now: Json = after, path = "";
  for (const t of tokens(pointer)) {
    if (!isObj(before) || !isObj(now)) break;
    const had = own(before, t), has = own(now, t), at = `${path}/${escape(t)}`;
    if (had && has) { before = before[t]; now = now[t]!; path = at; continue; }
    return has ? [{ op: "add", path: at, value: now[t]! }] : had ? [{ op: "remove", path: at }] : [];
  }
  return equal(before, now) ? [] : [{ op: "replace", path, value: now }];
}

// ---------------------------------------------------------------------------------------------------------------
// JSON Schema 2020-12, the part A2UI uses

type Schema = Obj | boolean;

function typeIs(type: string, v: Json): boolean {
  switch (type) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number";
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return isObj(v);
    case "null": return v === null;
    default: return false;
  }
}

const FORMATS: Record<string, (s: string) => boolean> = {
  uri: (s) => /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]*$/.test(s),
  "date-time": (s) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(s) && !Number.isNaN(Date.parse(s)),
  date: (s) => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(Date.parse(s)),
  time: (s) => /^\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/i.test(s),
};

/** A set of schema documents that refer to each other by file name ("common_types.json#/$defs/Child"). */
export class Schemas {
  private docs = new Map<string, Obj>();
  private patterns = new Map<string, RegExp>();

  add(name: string, doc: Obj): this { this.docs.set(name, doc); return this; }
  get(name: string): Obj | undefined { return this.docs.get(name); }

  /** The issues of `data` against the schema at `ref` ("agent_to_renderer.json" or "x.json#/$defs/Y"). None = valid. */
  validate(ref: string, data: Json): Issue[] {
    const [doc, schema] = this.resolve(ref, "");
    const issues: Issue[] = [];
    this.check(schema, data, "", doc, issues, null);
    return issues;
  }

  private resolve(ref: string, from: string): [string, Schema] {
    const hash = ref.indexOf("#");
    const file = (hash < 0 ? ref : ref.slice(0, hash)).split("/").pop()!;
    const name = file || from;
    // JSON Schema's own schema (a catalog's components are schemas): only that it is a schema's shape.
    if (ref.startsWith("https://json-schema.org/")) return [from, { type: ["object", "boolean"] }];
    const doc = this.docs.get(name);
    if (!doc) throw new Error(`schema ${name} is not loaded (from ${ref})`);
    let at: Json | undefined = doc;
    if (hash >= 0) for (const t of ref.slice(hash + 1).split("/").filter(Boolean).map(unescape)) at = isObj(at) ? at[t] : undefined;
    if (at === undefined || (!isObj(at) && typeof at !== "boolean")) throw new Error(`nothing at ${ref}`);
    return [name, at];
  }

  private regex(source: string): RegExp {
    let r = this.patterns.get(source);
    if (!r) this.patterns.set(source, (r = new RegExp(source, "u")));
    return r;
  }

  /** `seen`: the properties of `data` this schema looked at, for an enclosing unevaluatedProperties. */
  private check(schema: Schema, data: Json, path: string, doc: string, issues: Issue[], seen: Set<string> | null): boolean {
    if (schema === true) { if (seen && isObj(data)) for (const k of Object.keys(data)) seen.add(k); return true; }
    if (schema === false) { issues.push({ path, message: "is not allowed" }); return false; }
    const before = issues.length;
    const say = (message: string, at = path): void => { issues.push({ path: at, message }); };
    const mine = new Set<string>();
    /** A subschema whose issues are kept only if the caller wants them. */
    const quiet = (s: Schema, v: Json, at: string, d: string, into: Set<string> | null): { ok: boolean; issues: Issue[] } => {
      const found: Issue[] = [];
      return { ok: this.check(s, v, at, d, found, into), issues: found };
    };

    if (typeof schema.$ref === "string") {
      const [d, s] = this.resolve(schema.$ref, doc);
      this.check(s, data, path, d, issues, mine);
    }
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some((t) => typeIs(String(t), data))) say(`must be ${types.join(" or ")}`);
    }
    if (own(schema, "const") && !equal(schema.const, data)) say(`must be ${JSON.stringify(schema.const)}`);
    if (Array.isArray(schema.enum) && !schema.enum.some((e) => equal(e, data))) say(`must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);

    if (typeof data === "number") {
      if (typeof schema.minimum === "number" && data < schema.minimum) say(`must be at least ${schema.minimum}`);
      if (typeof schema.maximum === "number" && data > schema.maximum) say(`must be at most ${schema.maximum}`);
      if (typeof schema.exclusiveMinimum === "number" && data <= schema.exclusiveMinimum) say(`must be more than ${schema.exclusiveMinimum}`);
      if (typeof schema.exclusiveMaximum === "number" && data >= schema.exclusiveMaximum) say(`must be less than ${schema.exclusiveMaximum}`);
    }
    if (typeof data === "string") {
      const length = [...data].length;
      if (typeof schema.minLength === "number" && length < schema.minLength) say(`must have at least ${schema.minLength} characters`);
      if (typeof schema.maxLength === "number" && length > schema.maxLength) say(`must have at most ${schema.maxLength} characters`);
      if (typeof schema.pattern === "string" && !this.regex(schema.pattern).test(data)) say(`must match ${schema.pattern}`);
      if (typeof schema.format === "string" && FORMATS[schema.format] && !FORMATS[schema.format]!(data)) say(`must be a ${schema.format}`);
    }
    if (Array.isArray(data)) {
      if (typeof schema.minItems === "number" && data.length < schema.minItems) say(`must have at least ${schema.minItems} items`);
      if (typeof schema.maxItems === "number" && data.length > schema.maxItems) say(`must have at most ${schema.maxItems} items`);
      if (schema.uniqueItems === true && data.some((x, i) => data.findIndex((y) => equal(x, y)) !== i)) say("must not repeat an item");
      const prefix = Array.isArray(schema.prefixItems) ? (schema.prefixItems as Schema[]) : [];
      prefix.forEach((s, i) => { if (i < data.length) this.check(s, data[i]!, `${path}/${i}`, doc, issues, null); });
      if (schema.items !== undefined) for (let i = prefix.length; i < data.length; i++) this.check(schema.items as Schema, data[i]!, `${path}/${i}`, doc, issues, null);
      if (schema.contains !== undefined && !data.some((x, i) => quiet(schema.contains as Schema, x, `${path}/${i}`, doc, null).ok)) say("has no item of the kind it must contain");
    }
    if (isObj(data)) {
      if (Array.isArray(schema.required)) for (const k of schema.required) if (typeof k === "string" && !own(data, k)) say(`"${k}" is missing`);
      const props = isObj(schema.properties) ? schema.properties : {};
      const patterns = isObj(schema.patternProperties) ? schema.patternProperties : {};
      for (const [k, v] of Object.entries(data)) {
        let known = false;
        if (own(props, k)) { known = true; this.check(props[k] as Schema, v, `${path}/${escape(k)}`, doc, issues, null); }
        for (const [source, s] of Object.entries(patterns)) if (this.regex(source).test(k)) { known = true; this.check(s as Schema, v, `${path}/${escape(k)}`, doc, issues, null); }
        if (!known && schema.additionalProperties !== undefined) {
          known = true;
          if (schema.additionalProperties === false) say(`"${k}" is not a property of this`);
          else this.check(schema.additionalProperties as Schema, v, `${path}/${escape(k)}`, doc, issues, null);
        }
        if (known) mine.add(k);
        if (schema.propertyNames !== undefined && !quiet(schema.propertyNames as Schema, k, path, doc, null).ok) say(`"${k}" is not a name allowed here`);
      }
    }

    if (Array.isArray(schema.allOf)) for (const s of schema.allOf) this.check(s as Schema, data, path, doc, issues, mine);
    if (Array.isArray(schema.anyOf)) {
      const tries = schema.anyOf.map((s) => { const into = new Set<string>(); return { ...(this.other(s as Schema, data, path, doc) ?? quiet(s as Schema, data, path, doc, into)), into }; });
      const good = tries.filter((t) => t.ok);
      if (!good.length) issues.push(...closest(real(tries), path));
      for (const t of good) for (const k of t.into) mine.add(k);
    }
    if (Array.isArray(schema.oneOf)) {
      // A discriminator names the property that picks the branch: then the issues are that branch's alone.
      const by = isObj(schema.discriminator) && typeof schema.discriminator.propertyName === "string" ? schema.discriminator.propertyName : undefined;
      let branches = schema.oneOf as Schema[];
      let picked = false;
      if (by && isObj(data) && own(data, by)) {
        const match = branches.filter((s) => equal(this.constOf(s, by, doc), data[by]));
        if (match.length === 1) { branches = match; picked = true; }
        else if (!match.length) { say(`"${String(data[by])}" is not a known ${by}`, `${path}/${by}`); branches = []; picked = true; }
      }
      if (branches.length) {
        const tries = branches.map((s) => { const into = new Set<string>(); return { ...(this.other(s, data, path, doc) ?? quiet(s, data, path, doc, into)), into }; });
        const good = tries.filter((t) => t.ok);
        if (good.length === 1) for (const k of good[0]!.into) mine.add(k);
        else if (good.length > 1) say(`matches ${good.length} of the forms it may take, must match one`);
        else if (picked) issues.push(...tries[0]!.issues);
        else issues.push(...closest(real(tries), path));
      }
    }
    if (schema.not !== undefined && quiet(schema.not as Schema, data, path, doc, null).ok) say("has a form that is not allowed here");
    if (schema.if !== undefined) {
      const into = new Set<string>();
      if (quiet(schema.if as Schema, data, path, doc, into).ok) {
        for (const k of into) mine.add(k);
        if (schema.then !== undefined) this.check(schema.then as Schema, data, path, doc, issues, mine);
      } else if (schema.else !== undefined) this.check(schema.else as Schema, data, path, doc, issues, mine);
    }
    // Only when the rest holds: a branch that failed has looked at no property, and every one would be named again.
    if (schema.unevaluatedProperties !== undefined && isObj(data) && issues.length === before) {
      for (const [k, v] of Object.entries(data)) {
        if (mine.has(k)) continue;
        if (schema.unevaluatedProperties === false) say(`"${k}" is not a property of this`);
        else this.check(schema.unevaluatedProperties as Schema, v, `${path}/${escape(k)}`, doc, issues, null);
        mine.add(k);
      }
    }
    const ok = issues.length === before;
    if (ok && seen) for (const k of mine) seen.add(k);
    return ok;
  }

  /** A form that is plainly another one: it fixes a property (`"@call": {"const": "add"}`) that the value has with
   *  another value. It fails whatever else is in it, so nothing below it is looked at. Without this, forms that
   *  hold values of the same forms again (a function call whose arguments are function calls) are checked once per
   *  form at every level: twenty functions, five deep, is millions of checks. */
  private other(schema: Schema, data: Json, path: string, doc: string): { ok: false; issues: Issue[]; other: true } | undefined {
    if (!isObj(data) || !isObj(schema)) return undefined;
    for (const [k, v] of this.fixed(schema, doc)) if (own(data, k) && !equal(data[k]!, v)) return { ok: false, other: true, issues: [{ path: `${path}/${escape(k)}`, message: `must be ${JSON.stringify(v)}` }] };
    return undefined;
  }
  private readonly consts = new WeakMap<object, [string, Json][]>();
  /** The properties a schema fixes the value of (through $ref and allOf). */
  private fixed(schema: Obj, doc: string, depth = 0): [string, Json][] {
    const known = this.consts.get(schema);
    if (known) return known;
    const out: [string, Json][] = [];
    if (depth <= 8) {
      if (isObj(schema.properties)) for (const [k, v] of Object.entries(schema.properties)) if (isObj(v) && own(v, "const")) out.push([k, v.const as Json]);
      if (typeof schema.$ref === "string") { const [d, s] = this.resolve(schema.$ref, doc); if (isObj(s)) out.push(...this.fixed(s, d, depth + 1)); }
      if (Array.isArray(schema.allOf)) for (const s of schema.allOf) if (isObj(s)) out.push(...this.fixed(s, doc, depth + 1));
    }
    if (depth === 0) this.consts.set(schema, out);
    return out;
  }

  /** The value a schema fixes for one property (through $ref and allOf), for a discriminator. */
  private constOf(schema: Schema, prop: string, doc: string, depth = 0): Json | undefined {
    if (!isObj(schema) || depth > 8) return undefined;
    if (isObj(schema.properties) && isObj(schema.properties[prop]) && own(schema.properties[prop] as Obj, "const")) return (schema.properties[prop] as Obj).const;
    if (typeof schema.$ref === "string") { const [d, s] = this.resolve(schema.$ref, doc); const c = this.constOf(s, prop, d, depth + 1); if (c !== undefined) return c; }
    if (Array.isArray(schema.allOf)) for (const s of schema.allOf) { const c = this.constOf(s as Schema, prop, doc, depth + 1); if (c !== undefined) return c; }
    return undefined;
  }
}

/** What each form that was tried said; the forms that were plainly other ones (`Schemas.other`) only when there is none. */
function real(tries: { issues: Issue[]; other?: boolean }[]): Issue[][] {
  const looked = tries.filter((t) => !t.other);
  return (looked.length ? looked : tries).map((t) => t.issues);
}

/** Of several forms that all failed, the issues of the one that came closest (the deepest path, then the fewest). */
function closest(tries: Issue[][], path: string): Issue[] {
  if (!tries.length) return [{ path, message: "matches none of the forms it may take" }];
  const depth = (list: Issue[]): number => Math.max(0, ...list.map((i) => i.path.split("/").length));
  return tries.slice().sort((a, b) => depth(b) - depth(a) || a.length - b.length)[0]!;
}

// ---------------------------------------------------------------------------------------------------------------
// A2UI v1.0

export type Catalog = Obj & { catalogId: string; components: Obj };
export interface Spec { common: Obj; agentToRenderer: Obj; rendererToAgent: Obj; catalogDefinition?: Obj }

/** The spec's schemas with one catalog put in, the way the spec's own test runner composes them: a component must
 *  be one of the catalog's and have no other property; a function call must be @index or one of the catalog's. */
export function a2uiSchemas(spec: Spec, catalog: Catalog): Schemas {
  const a2r = clone(spec.agentToRenderer), common = clone(spec.common);
  const defs = a2r.$defs as Obj, cdefs = common.$defs as Obj;
  defs.Component = { allOf: [defs.Component!, { $ref: "catalog.json#/$defs/anyComponent" }], unevaluatedProperties: false };
  const hasFunctions = isObj(catalog.$defs) && own(catalog.$defs, "anyFunction");
  cdefs.FunctionCall = { allOf: [cdefs.FunctionCall!, { oneOf: [{ $ref: "#/$defs/IndexSystemFunction" }, ...(hasFunctions ? [{ $ref: "catalog.json#/$defs/anyFunction" }] : [])] }] };
  const s = new Schemas().add("agent_to_renderer.json", a2r).add("common_types.json", common).add("catalog.json", catalog).add("renderer_to_agent.json", clone(spec.rendererToAgent));
  if (spec.catalogDefinition) s.add("catalog_definition.json", spec.catalogDefinition);
  return s;
}

export interface Component extends Obj { id: string; component: string }
export interface Surface { id: string; catalogId?: string; components: Map<string, Component>; data: Json; sendDataModel: boolean }
export type Surfaces = Map<string, Surface>;

/** One agent-to-renderer message applied. Messages are checked against the schemas first when `schemas` is given;
 *  a message with issues changes nothing. */
export function applyMessage(surfaces: Surfaces, message: Json, schemas?: Schemas): Issue[] {
  if (schemas) { const issues = schemas.validate("agent_to_renderer.json", message); if (issues.length) return issues.map((i) => ({ ...i, code: "VALIDATION_FAILED" })); }
  if (!isObj(message)) return [{ path: "", message: "must be an object", code: "VALIDATION_FAILED" }];
  const put = (s: Surface, list: Json | undefined): void => { if (Array.isArray(list)) for (const c of list) if (isObj(c) && typeof c.id === "string") s.components.set(c.id, c as Component); };
  if (isObj(message.createSurface)) {
    const m = message.createSurface, id = String(m.surfaceId);
    if (surfaces.has(id)) return [{ path: "/createSurface/surfaceId", message: `surface ${id} is already there`, code: "VALIDATION_FAILED" }];
    const s: Surface = { id, catalogId: typeof m.catalogId === "string" ? m.catalogId : undefined, components: new Map(), data: isObj(m.dataModel) ? clone(m.dataModel) : {}, sendDataModel: m.sendDataModel === true };
    put(s, m.components);
    surfaces.set(id, s);
  } else if (isObj(message.updateComponents)) {
    const s = surfaces.get(String(message.updateComponents.surfaceId));
    if (!s) return [{ path: "/updateComponents/surfaceId", message: "no such surface", code: "VALIDATION_FAILED" }];
    put(s, message.updateComponents.components);
  } else if (isObj(message.updateDataModel)) {
    const m = message.updateDataModel, s = surfaces.get(String(m.surfaceId));
    if (!s) return [{ path: "/updateDataModel/surfaceId", message: "no such surface", code: "VALIDATION_FAILED" }];
    s.data = setAt(s.data, typeof m.path === "string" ? m.path : "/", m.value === undefined ? null : clone(m.value));
  } else if (isObj(message.deleteSurface)) surfaces.delete(String(message.deleteSurface.surfaceId));
  return [];
}

// ---- the tree

/** Where a component names its children, read from its catalog schema: Child (one id) and ChildList (ids, or a
 *  template over a list in the data). Works for any catalog, not only the basic one. */
interface Slot { prop: string; ids?: string[]; template?: { componentId: string; path: string } }

function slots(schemas: Schemas | undefined, type: string, comp: Obj): Slot[] {
  const out: Slot[] = [];
  const schema = schemas?.get("catalog.json");
  const def = schema && isObj(schema.components) ? schema.components[type] : undefined;
  const walk = (s: Json | undefined, v: Json | undefined, prop: string, depth: number): void => {
    if (!isObj(s) || v === undefined || depth > 6) return;
    if (typeof s.$ref === "string") {
      if (s.$ref.endsWith("#/$defs/Child")) { if (typeof v === "string") out.push({ prop, ids: [v] }); return; }
      if (s.$ref.endsWith("#/$defs/ChildList")) {
        if (Array.isArray(v)) out.push({ prop, ids: v.filter((x): x is string => typeof x === "string") });
        else if (isObj(v) && typeof v.componentId === "string" && typeof v.path === "string") out.push({ prop, template: { componentId: v.componentId, path: v.path } });
        return;
      }
    }
    if (Array.isArray(s.allOf)) for (const part of s.allOf) walk(part, v, prop, depth + 1);
    if (isObj(s.properties) && isObj(v)) for (const [k, ps] of Object.entries(s.properties)) walk(ps, v[k], prop ? `${prop}/${k}` : k, depth + 1);
    if (isObj(s.items) && Array.isArray(v)) v.forEach((item, i) => walk(s.items as Obj, item, `${prop}/${i}`, depth + 1));
  };
  if (def) walk(def, comp, "", 0);
  else {
    // No catalog at hand: the two names every catalog uses.
    if (typeof comp.child === "string") out.push({ prop: "child", ids: [comp.child] });
    if (Array.isArray(comp.children)) out.push({ prop: "children", ids: comp.children.filter((x): x is string => typeof x === "string") });
    else if (isObj(comp.children) && typeof comp.children.componentId === "string" && typeof comp.children.path === "string") out.push({ prop: "children", template: { componentId: comp.children.componentId, path: comp.children.path } });
  }
  return out;
}

export interface TreeNode {
  /** One for each drawn thing: the component's id, plus the item numbers of the templates it is inside. */
  key: string; id: string; type: string; component: Component; depth: number;
  /** The pointer relative paths start from (a template's item), "/" outside a template. */
  scope: string;
  /** The item number in the innermost template, for @index. */
  index?: number;
  /** The property the parent named this child in ("children", "trigger", "tabs/0/child"). */
  slot?: string;
  children: TreeNode[];
}

/** The components as a tree from "root". Ids that are not defined (yet) are left out and reported, as are loops;
 *  the rest is drawn. With `schemas`, the catalog's allowedParents / allowedChildren are checked too. */
export function buildTree(surface: Surface, schemas?: Schemas, maxNodes = 5000): { root?: TreeNode; issues: Issue[]; unused: string[] } {
  const issues: Issue[] = [], used = new Set<string>();
  const catalog = schemas?.get("catalog.json");
  const rule = (type: string, name: "allowedParents" | "allowedChildren"): string[] | undefined => {
    const def = catalog && isObj(catalog.components) ? catalog.components[type] : undefined;
    return isObj(def) && Array.isArray(def[name]) ? (def[name] as string[]) : undefined;
  };
  let count = 0;
  const make = (id: string, key: string, depth: number, scope: string, index: number | undefined, above: string[], parentType: string, slot?: string): TreeNode | undefined => {
    const component = surface.components.get(id);
    if (!component) { issues.push({ path: `/components/${id}`, message: `"${id}" is not defined` }); return undefined; }
    if (above.includes(id)) { issues.push({ path: `/components/${id}`, message: `"${id}" is inside itself (${[...above, id].join(" > ")})` }); return undefined; }
    if (++count > maxNodes) { if (count === maxNodes + 1) issues.push({ path: `/components/${id}`, message: `more than ${maxNodes} things to draw` }); return undefined; }
    used.add(id);
    const type = component.component;
    const parents = rule(type, "allowedParents"), kids = rule(parentType, "allowedChildren");
    if (parents && !parents.includes(parentType)) issues.push({ path: `/components/${id}`, message: `${type} cannot be inside ${parentType}`, code: "UNALLOWED_PARENT" });
    if (kids && !kids.includes(type)) issues.push({ path: `/components/${id}`, message: `${parentType} cannot hold ${type}`, code: "UNALLOWED_CHILD" });
    const node: TreeNode = { key, id, type, component, depth, scope, index, slot, children: [] };
    for (const s of slots(schemas, type, component)) {
      if (s.ids) for (const child of s.ids) { const n = make(child, key.includes("[") ? `${child}@${key.slice(key.indexOf("["))}` : child, depth + 1, scope, index, [...above, id], type, s.prop); if (n) node.children.push(n); }
      else if (s.template) {
        const at = absolute(s.template.path, scope), list = getAt(surface.data, at);
        if (Array.isArray(list)) list.forEach((_, i) => {
          const suffix = `${key.includes("[") ? key.slice(key.indexOf("[")) : ""}[${i}]`;
          const n = make(s.template!.componentId, `${s.template!.componentId}@${suffix}`, depth + 1, `${at === "/" ? "" : at}/${i}`, i, [...above, id], type, s.prop);
          if (n) node.children.push(n);
        });
      }
    }
    return node;
  };
  const root = surface.components.has("root") ? make("root", "root", 0, "/", undefined, [], "Surface") : undefined;
  return { root, issues, unused: [...surface.components.keys()].filter((id) => !used.has(id)) };
}

/** The tree as rows, parents first, for an end that draws a list (Slint). Past `maxDepth` a node's children are
 *  dropped and it is marked, so the end can say so. */
export interface Row { key: string; id: string; type: string; depth: number; parent: number; children: number[]; cut: boolean }
export function flatten(root: TreeNode, maxDepth = Infinity): Row[] {
  const rows: Row[] = [];
  const add = (n: TreeNode, parent: number): number => {
    const at = rows.length, cut = n.depth >= maxDepth && n.children.length > 0;
    const row: Row = { key: n.key, id: n.id, type: n.type, depth: n.depth, parent, children: [], cut };
    rows.push(row);
    if (!cut) row.children = n.children.map((c) => add(c, at));
    return at;
  };
  add(root, -1);
  return rows;
}

export const depthOf = (n: TreeNode): number => Math.max(n.depth, ...n.children.map(depthOf));

// ---- values

export type Fn = (args: Record<string, Json | undefined>, ctx: Ctx) => Json | undefined;
export interface Ctx { data: Json; scope: string; index?: number; functions?: Record<string, Fn> }

const text = (v: Json | undefined): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));
const truthy = (v: Json | undefined): boolean => (isObj(v) && typeof v.valid === "boolean" ? v.valid : v === true);

/** The functions of the basic catalog that need nothing from the platform. */
export const BASIC_FUNCTIONS: Record<string, Fn> = {
  required: ({ value }) => !(value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)),
  email: ({ value }) => typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  length: ({ value, min, max }) => { const n = typeof value === "string" ? [...value].length : Array.isArray(value) ? value.length : 0; return (typeof min !== "number" || n >= min) && (typeof max !== "number" || n <= max); },
  numeric: ({ value, min, max }) => typeof value === "number" && (typeof min !== "number" || value >= min) && (typeof max !== "number" || value <= max),
  and: ({ values }) => Array.isArray(values) && values.every(truthy),
  or: ({ values }) => Array.isArray(values) && values.some(truthy),
  not: ({ value }) => !truthy(value),
  formatString: ({ value }, ctx) => formatString(text(value), ctx),
  regex: ({ value, pattern }) => { try { return typeof value === "string" && typeof pattern === "string" && new RegExp(pattern, "u").test(value); } catch { return false; } },
  formatNumber: ({ value, decimals, grouping }) => formatNumber(value, decimals, grouping),
  formatCurrency: ({ value, currency, decimals, grouping }) => formatNumber(value, decimals, grouping, typeof currency === "string" ? currency : undefined),
  formatDate: ({ value, format }) => formatDate(value, typeof format === "string" ? format : "yyyy-MM-dd"),
  pluralize: (a) => {
    const n = typeof a.value === "number" ? a.value : Number(a.value);
    const exact = n === 0 ? a.zero : n === 1 ? a.one : n === 2 ? a.two : undefined;
    if (typeof exact === "string") return exact;
    let category = "other";
    try { if (typeof Intl !== "undefined" && Intl.PluralRules) category = new Intl.PluralRules(LOCALE.tag).select(n); } catch { /* "other" */ }
    return text(a[category] ?? a.other);
  },
  // A2UI's Foundation catalog (docs/design/apps.md §4.12): arithmetic and choosing, with no loop. What is not a
  // number counts as 0, as a missing place in the data does.
  add: ({ a, b }) => n(a) + n(b),
  subtract: ({ a, b }) => n(a) - n(b),
  multiply: ({ a, b }) => n(a) * n(b),
  divide: ({ a, b }) => (n(b) === 0 ? 0 : n(a) / n(b)),
  round: ({ value, decimals }) => { const k = 10 ** Math.max(0, Math.min(12, Math.floor(n(decimals)))); return Math.round(n(value) * k) / k; },
  clamp: ({ value, min, max }) => Math.min(typeof max === "number" ? max : Infinity, Math.max(typeof min === "number" ? min : -Infinity, n(value))),
  aggregate: ({ items, op, field, weightField }) => {
    const list = Array.isArray(items) ? items : [], at = (item: Json, key: Json | undefined): Json | undefined => (typeof key === "string" ? getAt(item, absolute(key)) : item);
    if (op === "count") return list.filter((item) => (typeof field === "string" ? !!at(item, field) : true)).length;
    const values = list.map((item) => n(at(item, field)) * (typeof weightField === "string" ? n(at(item, weightField)) : 1));
    if (!values.length) return 0;
    const sum = values.reduce((x, y) => x + y, 0);
    return op === "sum" ? sum : op === "avg" ? sum / values.length : op === "min" ? Math.min(...values) : op === "max" ? Math.max(...values) : 0;
  },
  equals: ({ a, b }) => equal(a ?? null, b ?? null),
  compare: ({ a, b, op }) => { const x = n(a), y = n(b); return op === "gt" ? x > y : op === "gte" ? x >= y : op === "lt" ? x < y : op === "lte" ? x <= y : op === "eq" ? x === y : op === "neq" ? x !== y : false; },
  select: (a) => (truthy(a.condition) ? a.then : a.else),
};
/** A number for arithmetic: a number, true as 1, a text that is a number; anything else 0. */
function n(v: Json | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : v === true ? 1 : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0;
}

/** The language numbers and dates are written in (an end sets it once; undefined = the platform's own). */
export const LOCALE: { tag: string | undefined } = { tag: undefined };

function formatNumber(value: Json | undefined, decimals: Json | undefined, grouping: Json | undefined, currency?: string): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return text(value);
  const d = typeof decimals === "number" && decimals >= 0 ? Math.min(20, Math.floor(decimals)) : undefined;
  try {
    if (typeof Intl !== "undefined" && Intl.NumberFormat) {
      return new Intl.NumberFormat(LOCALE.tag, { useGrouping: grouping !== false, ...(d !== undefined ? { minimumFractionDigits: d, maximumFractionDigits: d } : {}),
        ...(currency ? { style: "currency", currency } : {}) }).format(n);
    }
  } catch { /* an unknown currency code: plain digits below */ }
  return `${currency ? `${currency} ` : ""}${d !== undefined ? n.toFixed(d) : String(n)}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** A date by a Unicode TR35 pattern, the tokens A2UI names (yy yyyy M MM MMM MMMM d dd E EEEE h hh H HH mm ss a);
 *  text in single quotes is kept as it is. Month and day names are English: the pattern, not the locale, is asked for. */
export function formatDate(value: Json | undefined, pattern: string): string {
  const d = new Date(typeof value === "number" || typeof value === "string" ? value : NaN);
  if (Number.isNaN(d.getTime())) return text(value);
  const two = (n: number): string => String(n).padStart(2, "0");
  return pattern.replace(/'([^']*)'|yyyy|YYYY|yy|MMMM|MMM|MM|M|dd|d|EEEE|E+|hh|h|HH|H|mm|ss|a/g, (m, quoted: string | undefined) => {
    if (quoted !== undefined) return quoted;
    switch (m) {
      case "yyyy": case "YYYY": return String(d.getFullYear());
      case "yy": return two(d.getFullYear() % 100);
      case "MMMM": return MONTHS[d.getMonth()]!;
      case "MMM": return MONTHS[d.getMonth()]!.slice(0, 3);
      case "MM": return two(d.getMonth() + 1);
      case "M": return String(d.getMonth() + 1);
      case "dd": return two(d.getDate());
      case "d": return String(d.getDate());
      case "EEEE": return DAYS[d.getDay()]!;
      case "hh": return two(d.getHours() % 12 || 12);
      case "h": return String(d.getHours() % 12 || 12);
      case "HH": return two(d.getHours());
      case "H": return String(d.getHours());
      case "mm": return two(d.getMinutes());
      case "ss": return two(d.getSeconds());
      case "a": return d.getHours() < 12 ? "AM" : "PM";
      default: return DAYS[d.getDay()]!.slice(0, 3);
    }
  });
}

/** `${/path}`, `${relative}`, `${@index(offset: 1)}`, `${fn(name: value)}`; `\${` is a literal. */
export function formatString(template: string, ctx: Ctx): string {
  let out = "";
  for (let i = 0; i < template.length; i++) {
    if (template[i] === "\\" && template.startsWith("${", i + 1)) { out += "${"; i += 2; continue; }
    if (!template.startsWith("${", i)) { out += template[i]; continue; }
    let depth = 1, j = i + 2;
    for (; j < template.length && depth; j++) { if (template.startsWith("${", j)) depth++; else if (template[j] === "}") depth--; }
    out += text(expression(template.slice(i + 2, j - 1).trim(), ctx));
    i = j - 1;
  }
  return out;
}

function expression(source: string, ctx: Ctx): Json | undefined {
  if (source.startsWith("${") && source.endsWith("}")) return expression(source.slice(2, -1).trim(), ctx);
  const call = /^(@?[\p{L}_][\p{L}\p{N}_]*)\s*\(([\s\S]*)\)$/u.exec(source);
  if (!call) {
    if (/^'.*'$|^".*"$/s.test(source)) return source.slice(1, -1);
    if (/^-?\d+(\.\d+)?$/.test(source)) return Number(source);
    if (source === "true" || source === "false") return source === "true";
    if (source === "null") return null;
    return getAt(ctx.data, absolute(source, ctx.scope));
  }
  const args: Record<string, Json | undefined> = {};
  // name: value pairs, split at the commas that are not inside quotes, brackets or ${}.
  let part = "", depth = 0, quote = "";
  const parts: string[] = [];
  for (const c of call[2]!) {
    if (quote) { if (c === quote) quote = ""; part += c; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(" || c === "{") depth++;
    else if (c === ")" || c === "}") depth--;
    if (c === "," && !depth) { parts.push(part); part = ""; } else part += c;
  }
  if (part.trim()) parts.push(part);
  for (const p of parts) { const colon = p.indexOf(":"); if (colon > 0) args[p.slice(0, colon).trim()] = expression(p.slice(colon + 1).trim(), ctx); }
  return callFunction(call[1]!, args, ctx);
}

function callFunction(name: string, args: Record<string, Json | undefined>, ctx: Ctx): Json | undefined {
  if (name === "@index") return ctx.index === undefined ? undefined : ctx.index + (typeof args.offset === "number" ? args.offset : 0);
  return (ctx.functions ?? BASIC_FUNCTIONS)[name]?.(args, ctx);
}

/** A property's value for drawing: a binding read from the data, a function called, anything else as it is
 *  (inside lists and objects too). `@@name` is the literal key `@name`. */
export function resolve(value: Json | undefined, ctx: Ctx): Json | undefined {
  if (Array.isArray(value)) return value.map((v) => resolve(v, ctx) ?? null);
  if (!isObj(value)) return value;
  if (typeof value["@path"] === "string") return getAt(ctx.data, absolute(value["@path"], ctx.scope));
  if (typeof value["@call"] === "string") {
    const args: Record<string, Json | undefined> = {};
    if (isObj(value.args)) for (const [k, v] of Object.entries(value.args)) args[k] = resolve(v, ctx);
    return callFunction(value["@call"], args, ctx);
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(value)) { const r = resolve(v, ctx); if (r !== undefined) out[k.startsWith("@@") ? k.slice(1) : k] = r; }
  return out;
}

export const ctxOf = (surface: Surface, node: TreeNode, functions?: Record<string, Fn>): Ctx => ({ data: surface.data, scope: node.scope, index: node.index, functions });

/** An input's write: the value goes to the path its property is bound to (made if it is not there). Returns
 *  whether the property was a binding. */
export function writeBinding(surface: Surface, node: TreeNode, prop: string, value: Json): boolean {
  const bound = node.component[prop];
  if (!isObj(bound) || typeof bound["@path"] !== "string") return false;
  surface.data = setAt(surface.data, absolute(bound["@path"], node.scope), value);
  return true;
}

/** The failed checks of an input or a button (@checks), as their messages. */
export function failedChecks(surface: Surface, node: TreeNode, functions?: Record<string, Fn>): string[] {
  const checks = node.component["@checks"];
  if (!Array.isArray(checks)) return [];
  const out: string[] = [];
  for (const c of checks) {
    if (!isObj(c)) continue;
    const r = resolve(c.condition, ctxOf(surface, node, functions));
    if (!truthy(r)) out.push(typeof c.message === "string" ? c.message : isObj(r) && typeof r.message === "string" ? r.message : "invalid");
  }
  return out;
}

/** The renderer-to-agent message for an event action ({"event": {name, context}}), its context resolved. */
export function actionMessage(surface: Surface, node: TreeNode, action: Json | undefined, now: Date, functions?: Record<string, Fn>): Obj | undefined {
  if (!isObj(action) || !isObj(action.event) || typeof action.event.name !== "string") return undefined;
  const ctx = ctxOf(surface, node, functions), context: Obj = {};
  if (isObj(action.event.context)) for (const [k, v] of Object.entries(action.event.context)) context[k] = resolve(v, ctx) ?? null;
  const body: Obj = { name: action.event.name, surfaceId: surface.id, sourceComponentId: node.id, timestamp: now.toISOString(), context };
  const said = resolve(action.event.userMessage, ctx);
  if (typeof said === "string") body.userMessage = said;
  return { version: "1.0", action: body };
}
