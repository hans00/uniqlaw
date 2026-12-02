// Field descriptions for the console's settings form (docs §17 M10), taken from the JSDoc comments in
// packages/core/src/config.ts and written to packages/core/src/settings-docs.json ("queue.debounceMs",
// "profiles.*.permissions.level", …; "*" = any key of a record). A test fails when the JSON is out of date:
//   bun scripts/settings-docs.ts
// It reads the schema's own shapes: z.object({...}), .extend({...}), z.record(k, v), z.array(x), consts used by
// name, and `fields.key` references into a const object literal.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
export const CONFIG = join(ROOT, "packages/core/src/config.ts");
export const OUT = join(ROOT, "packages/core/src/settings-docs.json");

const clean = (doc: string) => doc.replace(/^\/\*\*|\*\/$/g, "").split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).join(" ").replace(/\s+/g, " ").trim();

/** Index just after the bracket that closes the one at `open`, skipping strings, regexes are rare enough to ignore. */
function matchClose(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"' || c === "'" || c === "`") { const q = c; i++; while (i < s.length && s[i] !== q) { if (s[i] === "\\") i++; i++; } continue; }
    if (c === "/" && s[i + 1] === "*") { i = s.indexOf("*/", i + 2) + 1; continue; }
    if (c === "/" && s[i + 1] === "/") { i = s.indexOf("\n", i); continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) return i + 1; }
  }
  return s.length;
}

/** Top-level comma-separated parts of a bracket body. */
function splitTop(body: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"' || c === "'" || c === "`") { const q = c; i++; while (i < body.length && body[i] !== q) { if (body[i] === "\\") i++; i++; } continue; }
    if (c === "/" && body[i + 1] === "*") { i = body.indexOf("*/", i + 2) + 1; continue; }
    if (c === "/" && body[i + 1] === "/") { i = body.indexOf("\n", i); continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (c === "," && depth === 0) { out.push(body.slice(start, i)); start = i + 1; }
  }
  out.push(body.slice(start));
  return out.filter((p) => p.trim());
}

export function extractDocs(src: string): Record<string, string> {
  const decls = new Map<string, { expr: string; doc?: string }>();
  for (const m of src.matchAll(/(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?^(?:export )?const (\w+)\s*=\s*/gm)) {
    const start = m.index! + m[0].length;
    let end = start, depth = 0;
    for (; end < src.length; end++) {
      const c = src[end]!;
      if (c === "(" || c === "{" || c === "[") { end = matchClose(src, end) - 1; continue; }
      if (c === ";" && depth === 0) break;
    }
    decls.set(m[2]!, { expr: src.slice(start, end), ...(m[1] ? { doc: clean(m[1].trim()) } : {}) });
  }
  const docs: Record<string, string> = {};
  const seen = new Set<string>();

  const objectBody = (props: string, path: string) => {
    for (const part of splitTop(props)) {
      const m = part.match(/^\s*((?:\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?)(?:\/\/[^\n]*\n\s*)*(\w+)\s*:\s*([\s\S]*)$/);
      if (!m) continue;
      const key = `${path}${path ? "." : ""}${m[2]}`;
      if (m[1]) docs[key] = clean(m[1].trim());
      walk(m[3]!, key);
    }
  };

  function walk(expr: string, path: string) {
    const e = expr.trim();
    // `fields.key…`: the doc of that key in a const object literal.
    const ref = e.match(/^(\w+)\.(\w+)\b/);
    if (ref && decls.get(ref[1]!)?.expr.trim().startsWith("{")) {
      const lit = decls.get(ref[1]!)!.expr.trim();
      const tmp: Record<string, string> = {};
      const save = Object.assign({}, docs);
      objectBody(lit.slice(1, matchClose(lit, 0) - 1), "\u0000");
      for (const [k, v] of Object.entries(docs)) if (k.startsWith("\u0000.")) { tmp[k.slice(2)] = v; delete docs[k]; }
      Object.assign(docs, save);
      if (tmp[ref[2]!] && !docs[path]) docs[path] = tmp[ref[2]!]!;
    }
    for (const call of e.matchAll(/(?:z\.object|\.extend)\(\s*(\{|\w+)/g)) {
      const at = call.index! + call[0].length - call[1]!.length;
      if (call[1] === "{") objectBody(e.slice(at + 1, matchClose(e, at) - 1), path);
      else { const d = decls.get(call[1]!); if (d?.expr.trim().startsWith("{")) objectBody(d.expr.trim().slice(1, -1), path); }
      break; // nested objects are reached through their keys
    }
    const rec = e.match(/^z\.record\(/);
    if (rec) {
      const open = e.indexOf("(");
      const args = splitTop(e.slice(open + 1, matchClose(e, open) - 1));
      if (args[1]) walk(args[1], `${path}.*`);
    }
    const arr = e.match(/^z\.array\(/);
    if (arr) { const open = e.indexOf("("); walk(e.slice(open + 1, matchClose(e, open) - 1), `${path}[]`); }
    const ident = e.match(/^(\w+)(?=\s*(?:\.|$))/);
    if (ident && ident[1] !== "z" && decls.has(ident[1]!) && !seen.has(`${ident[1]}@${path}`)) {
      seen.add(`${ident[1]}@${path}`);
      const d = decls.get(ident[1]!)!;
      if (d.doc && path && !docs[path]) docs[path] = d.doc;
      if (!d.expr.trim().startsWith("{")) walk(d.expr, path);
    }
  }

  walk(decls.get("settingsSchema")!.expr, "");
  return Object.fromEntries(Object.entries(docs).filter(([k]) => k && !k.includes("\u0000")).sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) {
  const docs = extractDocs(readFileSync(CONFIG, "utf8"));
  writeFileSync(OUT, JSON.stringify(docs, null, 2) + "\n");
  console.log(`${Object.keys(docs).length} field descriptions → ${OUT}`);
}
