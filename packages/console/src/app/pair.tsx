// "Pair this browser": ask for a code, show it, poll until an operator approves it.
import { useEffect, useState } from "preact/hooks";
import { t } from "./i18n.ts";
import { api, hubMode, prettyCode } from "./api.ts";

interface Pending { requestId: string; pollToken: string; code: string; expiresAt: number }
const KEY = "uq-pair-request";
const load = (): Pending | undefined => { try { const v = sessionStorage.getItem(KEY); return v ? JSON.parse(v) as Pending : undefined; } catch { return undefined; } };
const save = (p?: Pending) => { try { p ? sessionStorage.setItem(KEY, JSON.stringify(p)) : sessionStorage.removeItem(KEY); } catch {} };

export function Pair({ onPaired }: { onPaired: () => void }) {
  const [name, setName] = useState("");
  const [pending, setPending] = useState<Pending | undefined>(() => { const p = load(); return p && p.expiresAt > Date.now() ? p : undefined; });
  const [status, setStatus] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const request = async () => {
    setBusy(true); setStatus("");
    try {
      const r = await api<Pending>("/api/console/pair", name.trim() ? { name: name.trim() } : {});
      save(r); setPending(r);
    } catch (e) { setStatus(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!pending) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      setNow(Date.now());
      try {
        const r = await api<{ status: string }>("/api/console/pair/poll", { requestId: pending.requestId, pollToken: pending.pollToken });
        if (r.status === "approved") { save(); onPaired(); return; }
        if (r.status !== "pending") { save(); setPending(undefined); setStatus(r.status === "denied" ? t("The request was denied.") : t("The request expired. Ask again.")); return; }
      } catch {}
      if (!stop) setTimeout(tick, 2000);
    };
    void tick();
    return () => { stop = true; };
  }, [pending]);

  const left = pending ? Math.max(0, Math.round((pending.expiresAt - now) / 1000)) : 0;
  return (
    <div class="center">
      <div class="card pair">
        <h1>UniQlaw</h1>
        {!pending ? (
          <>
            <p>{hubMode.value ? t("This browser is not signed in to this UniQlaw hub yet.") : t("This browser is not paired with this UniQlaw instance yet.")}</p>
            <label class="field">{t("Device name")} <input value={name} placeholder={t("e.g. Work laptop")} maxLength={64} onInput={(e) => setName((e.target as HTMLInputElement).value)} /></label>
            <button class="primary" disabled={busy} onClick={request}>{t("Pair this browser")}</button>
            {status && <p class="muted">{status}</p>}
          </>
        ) : (
          <>
            <p>{t("Ask an operator to approve this code:")}</p>
            <div class="code" aria-live="polite">{prettyCode(pending.code)}</div>
            <ul class="how">
              {hubMode.value ? <li>{t("Terminal:")} <code>uniqlaw hub approve {prettyCode(pending.code)}</code></li> : <>
                <li>{t("Terminal:")} <code>uniqlaw console approve {prettyCode(pending.code)}</code></li>
                <li>{t("Chat with the bot:")} <code>/pair approve {prettyCode(pending.code)}</code></li>
              </>}
              <li>{t("Or from another paired console: Devices")}</li>
            </ul>
            <p class="muted">{t("Waiting for approval… expires in {time}", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` })}</p>
            <button onClick={() => { save(); setPending(undefined); }}>{t("Cancel")}</button>
          </>
        )}
      </div>
    </div>
  );
}
