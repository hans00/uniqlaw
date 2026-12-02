import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { api } from "../api.ts";

export function Logs() {
  const [lines, setLines] = useState<string[]>([]);
  const pre = useRef<HTMLPreElement>(null);
  const load = async () => {
    const r = await api<{ lines: string[] }>("/api/logs?lines=400");
    setLines(r.lines);
    requestAnimationFrame(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; });
  };
  useEffect(() => { void load(); }, []);
  return (
    <>
      <div class="actions"><button onClick={load}>{t("Refresh")}</button></div>
      <pre class="card logs" ref={pre}>{lines.join("\n")}</pre>
    </>
  );
}
