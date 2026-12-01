// Just enough markdown for agent text in the console: ``` fences, **bold** and `code`. Builds elements, never HTML.
import type { ComponentChildren } from "preact";

function inline(s: string): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    out.push(m[1] !== undefined ? <strong>{m[1]}</strong> : <code>{m[2]}</code>);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

export function Md({ text }: { text: string }) {
  const parts = text.split(/^```[^\n]*\n?/m);
  return <div class="md">{parts.map((p, i) => i % 2 ? <pre>{p.replace(/\n$/, "")}</pre> : <span>{inline(p.replace(/^\n+|\n+$/g, ""))}</span>)}</div>;
}
