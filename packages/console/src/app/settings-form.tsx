/** @jsxImportSource preact */
// A form for any JSON Schema (docs §17 M10): the settings page renders settings.json and each plugin's config
// with it. It edits a plain object and only writes keys the user sets: an untouched field keeps its default
// (shown as the placeholder) and "reset" removes the key again. Shapes it has no widget for get a small JSON box.
import { useEffect, useState } from "preact/hooks";
import { t } from "./i18n.ts";
import { Md } from "./md.tsx";

export interface Schema {
  type?: string | string[]; properties?: Record<string, Schema>; additionalProperties?: Schema | boolean; items?: Schema;
  enum?: unknown[]; const?: unknown; anyOf?: Schema[]; oneOf?: Schema[]; default?: unknown; description?: string;
  minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number; pattern?: string; required?: string[];
}
export type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Immutable set; `undefined` removes the key, and objects left empty by that are removed too. */
export function setIn(root: unknown, path: string[], v: unknown): unknown {
  if (!path.length) return v;
  const [k, ...rest] = path as [string, ...string[]];
  const base: Obj = isObj(root) ? { ...root } : {};
  const next = setIn(base[k], rest, v);
  if (next === undefined || (rest.length && isObj(next) && !Object.keys(next).length)) delete base[k];
  else base[k] = next;
  return base;
}

/** "debounceMs" → "Debounce ms", "maxMB" → "Max MB", "mcpGateway" → "MCP gateway". */
const ACRONYMS: Record<string, string> = { mcp: "MCP", api: "API", id: "ID", url: "URL", mb: "MB", dm: "DM", a2a: "A2A", llm: "LLM", tz: "TZ", ttl: "TTL", ip: "IP" };
export const humanize = (k: string) => {
  const words = k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[\s_-]+/).filter(Boolean);
  return words.map((w, i) => {
    const lower = w.toLowerCase();
    if (ACRONYMS[lower]) return ACRONYMS[lower];
    if (w.length > 1 && w === w.toUpperCase() && /[A-Z]/.test(w)) return w;
    return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  }).join(" ");
};

const types = (s: Schema) => (Array.isArray(s.type) ? s.type : s.type ? [s.type] : []);
const variantsOf = (s: Schema) => s.anyOf ?? s.oneOf;
const isRecord = (s: Schema) => types(s).includes("object") && !s.properties && isObj(s.additionalProperties) && Object.keys(s.additionalProperties).length > 0;
const isFreeObject = (s: Schema) => types(s).includes("object") && !s.properties && !isRecord(s);
const show = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** Label for one variant of a union: its const, its single required key, or its type. */
function variantLabel(s: Schema): string {
  if (s.const !== undefined) return String(s.const);
  const constProp = Object.entries(s.properties ?? {}).find(([, p]) => p.const !== undefined);
  if (constProp) return String(constProp[1].const);
  if (s.required?.length === 1 && Object.keys(s.properties ?? {}).length === 1) return s.required[0]!;
  if (s.enum) return s.enum.map(String).join(" | ");
  const ty = types(s)[0] ?? "value";
  return ty === "string" ? t("text") : ty === "boolean" ? t("on / off") : ty === "number" || ty === "integer" ? t("number") : ty === "array" ? t("list") : ty;
}
/** Which variant a value is. */
function variantOf(vs: Schema[], v: unknown): number {
  if (v === undefined) return -1;
  const i = vs.findIndex((s) => {
    if (s.const !== undefined) return s.const === v;
    if (s.enum) return s.enum.includes(v);
    const ty = types(s);
    if (isObj(v)) {
      if (!ty.includes("object")) return false;
      const c = Object.entries(s.properties ?? {}).find(([, p]) => p.const !== undefined);
      if (c) return v[c[0]] === c[1].const;
      return (s.required ?? []).every((k) => k in v);
    }
    if (Array.isArray(v)) return ty.includes("array");
    if (typeof v === "number") return ty.includes("number") || ty.includes("integer");
    return ty.includes(typeof v);
  });
  return i;
}
/** A fresh value for a variant (its const, its required keys empty, or the type's empty value). */
function blank(s: Schema): unknown {
  if (s.const !== undefined) return s.const;
  if (s.default !== undefined) return structuredClone(s.default);
  if (s.enum) return s.enum[0];
  const ty = types(s)[0];
  if (ty === "object") {
    const o: Obj = {};
    for (const [k, p] of Object.entries(s.properties ?? {})) if (p.const !== undefined) o[k] = p.const; else if (s.required?.includes(k)) o[k] = blank(p);
    return o;
  }
  return ty === "array" ? [] : ty === "boolean" ? false : ty === "number" || ty === "integer" ? 0 : "";
}

export interface FieldProps { schema: Schema; value: unknown; onChange: (v: unknown) => void; path: string; mask?: string; depth?: number }

/** One labelled field: label, the key, its description and default, the control, and "reset" once set. */
export function Field({ name, required, ...p }: FieldProps & { name: string; required?: boolean }) {
  const s = p.schema;
  const set = p.value !== undefined;
  const nested = (types(s).includes("object") && (s.properties || isRecord(s))) || (types(s).includes("array") && s.items && types(s.items).includes("object"));
  const head = (
    <div class="f-head">
      <span class="f-label">{humanize(name)}</span><code class="f-key">{name}</code>
      {required && <span class="f-req" title={t("required")}>*</span>}
      {set && !required && <button type="button" class="linkish f-reset" onClick={() => p.onChange(undefined)} title={s.default !== undefined ? t("Back to the default: {v}", { v: show(s.default) }) : t("Remove this setting")}>↺ {t("reset")}</button>}
    </div>
  );
  if (nested) {
    return (
      <details class={`f-group depth-${p.depth ?? 0}`} open={(p.depth ?? 0) < 1} data-path={p.path}>
        <summary>{head}</summary>
        {s.description && <Md class="f-desc" text={s.description} />}
        <Control {...p} depth={(p.depth ?? 0) + 1} />
      </details>
    );
  }
  return (
    <div class="f-row" data-path={p.path}>
      {head}
      <Control {...p} />
      {s.description && <Md class="f-desc" text={s.description} />}
    </div>
  );
}

export function Control(p: FieldProps) {
  const s = p.schema;
  const vs = variantsOf(s);
  if (vs) return <Union {...p} variants={vs} />;
  const ty = types(s);
  if (s.enum) {
    return (
      <select value={p.value === undefined ? "" : String(p.value)} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; p.onChange(v === "" ? undefined : s.enum!.find((x) => String(x) === v)); }}>
        <option value="">{s.default !== undefined ? t("default ({v})", { v: show(s.default) }) : t("(not set)")}</option>
        {s.enum.map((o) => <option value={String(o)}>{String(o)}</option>)}
      </select>
    );
  }
  if (ty.includes("boolean")) {
    const eff = p.value === undefined ? s.default === true : p.value === true;
    return (
      <label class="switch">
        <input type="checkbox" role="switch" checked={eff} onChange={(e) => p.onChange((e.target as HTMLInputElement).checked)} />
        <span>{eff ? t("on") : t("off")}</span>{p.value === undefined && s.default !== undefined && <span class="muted small">({t("default")})</span>}
      </label>
    );
  }
  if (ty.includes("integer") || ty.includes("number")) {
    const min = s.minimum ?? (s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + (ty.includes("integer") ? 1 : 0) : undefined);
    const max = s.maximum !== undefined && s.maximum < 1e15 ? s.maximum : undefined;
    return <input type="number" class="f-num" value={p.value === undefined ? "" : String(p.value)} placeholder={s.default !== undefined ? String(s.default) : ""}
      min={min} max={max} step={ty.includes("integer") ? 1 : "any"}
      onInput={(e) => { const raw = (e.target as HTMLInputElement).value; p.onChange(raw === "" ? undefined : Number(raw)); }} />;
  }
  if (ty.includes("string")) {
    const secret = p.mask !== undefined && p.value === p.mask;
    return <input value={p.value === undefined ? "" : String(p.value)} placeholder={s.default !== undefined ? String(s.default) : ""} pattern={s.pattern}
      class={secret ? "f-secret" : ""} title={secret ? t("Hidden secret: leave it to keep the value, type over it to change it.") : undefined}
      onInput={(e) => { const v = (e.target as HTMLInputElement).value; p.onChange(v === "" ? undefined : v); }} />;
  }
  if (ty.includes("array") && s.items) return <ArrayControl {...p} items={s.items} />;
  if (isRecord(s)) return <RecordControl {...p} item={s.additionalProperties as Schema} />;
  if (ty.includes("object") && s.properties) return <ObjectFields {...p} />;
  return <JsonControl {...p} />;
}

export function ObjectFields({ schema, value, onChange, path, mask, depth = 0 }: FieldProps) {
  const v = isObj(value) ? value : {};
  const props = Object.entries(schema.properties ?? {});
  return (
    <div class="f-fields">
      {props.map(([k, ps]) => (
        <Field key={k} name={k} required={schema.required?.includes(k) && ps.default === undefined} schema={ps} value={v[k]} path={path ? `${path}.${k}` : k} mask={mask} depth={depth}
          onChange={(nv) => onChange(setIn(v, [k], nv))} />
      ))}
      {Object.keys(v).filter((k) => !schema.properties?.[k]).map((k) => (
        <div class="f-row" data-path={`${path}.${k}`}><div class="f-head"><span class="f-label">{k}</span><span class="muted small">{t("(not in the schema)")}</span>
          <button type="button" class="linkish f-reset" onClick={() => onChange(setIn(v, [k], undefined))}>✕ {t("remove")}</button></div>
          <JsonControl schema={{}} value={v[k]} path={`${path}.${k}`} onChange={(nv) => onChange(setIn(v, [k], nv))} /></div>
      ))}
    </div>
  );
}

function Union(p: FieldProps & { variants: Schema[] }) {
  const cur = variantOf(p.variants, p.value);
  const [picked, setPicked] = useState(cur);
  useEffect(() => { if (cur >= 0) setPicked(cur); }, [cur]);
  const i = cur >= 0 ? cur : picked;
  const v = i >= 0 ? p.variants[i]! : undefined;
  // A variant that is only a constant needs no control of its own.
  const needsControl = v && v.const === undefined && !(types(v).includes("object") && Object.values(v.properties ?? {}).every((x) => x.const !== undefined) && !isRecord(v));
  return (
    <div class="f-union">
      <select value={i} onChange={(e) => { const n = Number((e.target as HTMLSelectElement).value); setPicked(n); p.onChange(n < 0 ? undefined : blank(p.variants[n]!)); }}>
        <option value={-1}>{p.schema.default !== undefined ? t("default ({v})", { v: show(p.schema.default) }) : t("(not set)")}</option>
        {p.variants.map((vs, n) => <option value={n}>{variantLabel(vs)}</option>)}
      </select>
      {needsControl && (types(v!).includes("object") && v!.properties
        ? <ObjectFields {...p} schema={{ ...v!, properties: Object.fromEntries(Object.entries(v!.properties).filter(([, x]) => x.const === undefined)) }}
            onChange={(nv) => p.onChange({ ...(isObj(nv) ? nv : {}), ...Object.fromEntries(Object.entries(v!.properties!).filter(([, x]) => x.const !== undefined).map(([k, x]) => [k, x.const])) })} />
        : <Control {...p} schema={v!} />)}
    </div>
  );
}

function ArrayControl(p: FieldProps & { items: Schema }) {
  const list = Array.isArray(p.value) ? p.value : [];
  const it = p.items;
  if (it.enum) {
    const on = new Set(p.value === undefined && Array.isArray(p.schema.default) ? p.schema.default : list);
    return (
      <div class="f-checks">
        {it.enum.map((o) => <label class="inline"><input type="checkbox" checked={on.has(o)} onChange={(e) => {
          const next = (e.target as HTMLInputElement).checked ? [...on, o] : [...on].filter((x) => x !== o);
          p.onChange(it.enum!.filter((x) => next.includes(x)));
        }} />{String(o)}</label>)}
      </div>
    );
  }
  if (types(it).some((x) => x === "string" || x === "number" || x === "integer")) return <TagList {...p} list={list} numeric={!types(it).includes("string")} />;
  return (
    <div class="f-list">
      {list.map((x, n) => (
        <div class="f-item card">
          <div class="f-item-head"><span class="muted small">#{n + 1}</span><span class="spacer" />
            <button type="button" class="linkish f-reset" onClick={() => p.onChange(list.filter((_, k) => k !== n))}>✕ {t("remove")}</button></div>
          <Control {...p} schema={it} value={x} path={`${p.path}[${n}]`} onChange={(nv) => p.onChange(list.map((y, k) => (k === n ? nv : y)))} />
        </div>
      ))}
      <button type="button" class="small" onClick={() => p.onChange([...list, blank(it)])}>+ {t("Add")}</button>
    </div>
  );
}

function TagList(p: FieldProps & { list: unknown[]; numeric: boolean }) {
  const [draft, setDraft] = useState("");
  const shown = p.value === undefined && Array.isArray(p.schema.default) ? (p.schema.default as unknown[]) : p.list;
  const add = () => { const v = draft.trim(); if (!v) return; p.onChange([...shown, p.numeric ? Number(v) : v]); setDraft(""); };
  return (
    <div class={`f-tags ${p.value === undefined ? "defaulted" : ""}`}>
      {shown.map((x, n) => <span class="tag">{String(x)}<button type="button" aria-label={t("remove")} onClick={() => p.onChange(shown.filter((_, k) => k !== n))}>×</button></span>)}
      <input value={draft} placeholder={t("add…")} onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} onBlur={add} />
    </div>
  );
}

function RecordControl(p: FieldProps & { item: Schema }) {
  const v = isObj(p.value) ? p.value : {};
  const [key, setKey] = useState("");
  const simple = !types(p.item).includes("object") && !variantsOf(p.item) && !types(p.item).includes("array");
  const add = () => { const k = key.trim(); if (!k || k in v) return; p.onChange({ ...v, [k]: blank(p.item) }); setKey(""); };
  const summary = (x: unknown) => (isObj(x) ? Object.entries(x).filter(([, y]) => typeof y === "string" || typeof y === "number" || typeof y === "boolean").slice(0, 2).map(([a, b]) => `${a}: ${b}`).join(" · ") : show(x));
  return (
    <div class="f-record">
      {Object.entries(v).map(([k, x]) => simple ? (
        <div class="f-kv" data-path={`${p.path}.${k}`}>
          <code>{k}</code>
          <Control {...p} schema={p.item} value={x} path={`${p.path}.${k}`} onChange={(nv) => p.onChange(setIn(v, [k], nv))} />
          <button type="button" class="ghost small" aria-label={t("remove")} onClick={() => p.onChange(setIn(v, [k], undefined))}>✕</button>
        </div>
      ) : (
        <details class="f-entry card" data-path={`${p.path}.${k}`}>
          <summary><strong>{k}</strong><span class="muted small">{summary(x)}</span><span class="spacer" />
            <button type="button" class="ghost small" onClick={(e) => { e.preventDefault(); if (confirm(t("Remove {name}?", { name: k }))) p.onChange(setIn(v, [k], undefined)); }}>✕ {t("remove")}</button></summary>
          <Control {...p} schema={p.item} value={x} path={`${p.path}.${k}`} depth={(p.depth ?? 0) + 1} onChange={(nv) => p.onChange({ ...v, [k]: nv })} />
        </details>
      ))}
      <div class="f-add">
        <input value={key} placeholder={t("new key")} onInput={(e) => setKey((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
        <button type="button" class="small" onClick={add} disabled={!key.trim() || key.trim() in v}>+ {t("Add")}</button>
      </div>
    </div>
  );
}

/** Anything without a widget: edited as JSON, applied when it parses. */
export function JsonControl(p: FieldProps) {
  const [text, setText] = useState(() => (p.value === undefined ? "" : JSON.stringify(p.value, null, 2)));
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(p.value === undefined ? "" : JSON.stringify(p.value, null, 2)); setBad(false); }, [JSON.stringify(p.value)]);
  return (
    <textarea class={`json f-json ${bad ? "bad" : ""}`} rows={Math.min(10, Math.max(2, text.split("\n").length))} spellcheck={false} value={text}
      placeholder={isFreeObject(p.schema) ? "{ }" : p.schema.default !== undefined ? JSON.stringify(p.schema.default) : ""}
      onInput={(e) => {
        const tx = (e.target as HTMLTextAreaElement).value; setText(tx);
        if (!tx.trim()) { setBad(false); p.onChange(undefined); return; }
        try { p.onChange(JSON.parse(tx)); setBad(false); } catch { setBad(true); }
      }} />
  );
}
