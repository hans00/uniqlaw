// Loops in a tool's JSON Schema that Gemini refuses. Its API answers 400 to the whole request ("a ref loop of
// required fields was found at …") when a `$ref` comes back to a schema it is inside of without passing a place where
// a value may end: a property that is optional or may be null, or the items of an array that may be empty. The
// values of a map (`additionalProperties`) don't count as one, so zod's own JSON value (`z.json()`) is refused.
type Schema = Record<string, unknown>;

/** Keywords that hold a schema (or a list of them) a value must follow. `items` and `properties` are apart. */
const SUBSCHEMAS = ["additionalProperties", "unevaluatedProperties", "propertyNames", "additionalItems", "unevaluatedItems", "contains", "allOf", "anyOf", "oneOf", "not", "if", "then", "else"];
/** Keywords that hold schemas by name. */
const MAPS = ["patternProperties", "dependentSchemas"];
const DEFINITIONS = ["$defs", "definitions"];

const isSchema = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

function mayBeNull(s: Schema): boolean {
  const isNull = (x: unknown) => isSchema(x) && (x.type === "null" || (Array.isArray(x.type) && x.type.includes("null")) || x.nullable === true);
  return isNull(s) || [s.anyOf, s.oneOf].some((l) => Array.isArray(l) && l.some(isNull));
}

interface Child { schema: Schema; path: string; /** A value may end here: a loop through it is fine. */ ends: boolean }

function children(s: Schema, path: string): Child[] {
  const out: Child[] = [];
  const add = (v: unknown, at: string, ends = false) => {
    if (Array.isArray(v)) v.forEach((x, i) => { if (isSchema(x)) out.push({ schema: x, path: `${at}.${i}`, ends }); });
    else if (isSchema(v)) out.push({ schema: v, path: at, ends });
  };
  const at = (k: string) => (path ? `${path}.${k}` : k);
  const required = Array.isArray(s.required) ? s.required : [];
  if (isSchema(s.properties)) for (const [k, v] of Object.entries(s.properties)) if (isSchema(v)) add(v, `${at("properties")}.${k}`, !required.includes(k) || mayBeNull(v));
  const mayBeEmpty = !(typeof s.minItems === "number" && s.minItems > 0);
  for (const k of ["items", "prefixItems"]) add(s[k], at(k), mayBeEmpty);
  for (const k of SUBSCHEMAS) add(s[k], at(k));
  for (const k of MAPS) if (isSchema(s[k])) for (const [n, v] of Object.entries(s[k])) add(v, `${at(k)}.${n}`);
  return out;
}

/** What a `$ref` within the document names (a JSON Pointer; other references are left alone). */
function resolve(root: Schema, ref: unknown): Schema | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#")) return undefined;
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let pointer: string;
  try { pointer = decodeURIComponent(ref.slice(2)); } catch { return undefined; }
  let v: unknown = root;
  for (const part of pointer.split("/")) {
    const k = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof v !== "object" || v === null || !Object.hasOwn(v, k)) return undefined;
    v = (v as Schema)[k];
  }
  return isSchema(v) ? v : undefined;
}

/** Every schema of the document that has a `$ref`, with where it is. */
function refs(root: Schema): { schema: Schema; path: string }[] {
  const out: { schema: Schema; path: string }[] = [], seen = new Set<Schema>();
  const todo = [{ schema: root, path: "" }];
  for (let n = todo.pop(); n; n = todo.pop()) {
    if (seen.has(n.schema)) continue;
    seen.add(n.schema);
    if (n.schema.$ref !== undefined) out.push(n);
    todo.push(...children(n.schema, n.path));
    for (const k of DEFINITIONS) if (isSchema(n.schema[k])) for (const [name, v] of Object.entries(n.schema[k])) if (isSchema(v)) todo.push({ schema: v, path: `${n.path ? `${n.path}.` : ""}${k}.${name}` });
  }
  return out;
}

/** Whether following `$ref`s from here leads back to it with nowhere for a value to end. */
function loops(root: Schema, start: Schema): boolean {
  const first = resolve(root, start.$ref);
  if (!first) return false;
  const seen = new Set<Schema>(), todo = [first];
  for (let s = todo.pop(); s; s = todo.pop()) {
    if (s === start) return true;
    if (seen.has(s)) continue;
    seen.add(s);
    const to = resolve(root, s.$ref);
    if (to) todo.push(to);
    for (const c of children(s, "")) if (!c.ends) todo.push(c.schema);
  }
  return false;
}

/** Where a tool's schema has a `$ref` that is part of such a loop, e.g.
 *  `definitions.__schema0.anyOf.5.additionalProperties`. Empty: Gemini takes it, as far as loops go. */
export function requiredRefLoops(schema: unknown): string[] {
  return isSchema(schema) ? refs(schema).filter((r) => loops(schema, r.schema)).map((r) => r.path).sort() : [];
}

/** The schema with every such loop opened: the `$ref` that closes it is taken out, so any value is accepted at that
 *  depth (the tool still checks what it is given). A schema without one is returned as it is, the same object. */
export function openRefLoops<T>(schema: T): T {
  if (!requiredRefLoops(schema).length) return schema;
  const copy = structuredClone(schema) as Schema;
  // One at a time: taking one out may open the loops of others.
  for (const r of refs(copy)) if (loops(copy, r.schema)) delete r.schema.$ref;
  return copy as T;
}
