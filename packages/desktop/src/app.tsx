// The node desktop app's window (docs §18.6d): a desktop UI of its own, not the web console. Header with the
// connection state and the Connect / Disconnect switch, approvals waiting at this computer, the chat with the main
// agent, this computer's workers, and the kill switch. Everything goes through the node's local API (client.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { useGpuix } from "@gpuix/react";
import { Button } from "@gpuix/react/button";
import * as Dialog from "@gpuix/react/dialog";
import type { ChatChoice, LiveEvent, NodeApproval, NodeClient, NodeLink, NodeStatus, PairingState } from "./client.ts";
import { CONNECTION_TEXT, addEntries, applyEvent, chatBlocked, connection, emptyChat, linkLabel, rows, type ChatState, type Connection, type Row } from "./model.ts";

const C = {
  bg: "#16171a", panel: "#1f2125", raised: "#272a30", line: "#33363d", text: "#e6e6e6", muted: "#9aa0a8",
  accent: "#6d8cff", me: "#2e3b63", ok: "#3fb37f", warn: "#e0a43a", bad: "#e5534b",
};
const DOT: Record<Connection, string> = { unreachable: C.bad, "not-paired": C.muted, starting: C.muted, "link-down": C.warn, connected: C.ok, disconnected: C.warn };


/** Node status, polled; actions refresh it at once. */
function useStatus(client: NodeClient, pollMs: number) {
  const [status, setStatus] = useState<NodeStatus>();
  const [error, setError] = useState<string>();
  const refresh = async () => {
    try { setStatus(await client.status()); setError(undefined); } catch (e) { setStatus(undefined); setError(e instanceof Error ? e.message : String(e)); }
  };
  useEffect(() => { void refresh(); const t = setInterval(() => void refresh(), pollMs); return () => clearInterval(t); }, [client, pollMs]);
  return { status, error, refresh, setStatus };
}

/** The chat with a main agent (of link `link`): history, then live events of `computer:<name>` that came over it. */
function useChat(client: NodeClient, linked: boolean, link: string) {
  const [chat, setChat] = useState<ChatState>(emptyChat);
  const ref = useRef(chat);
  ref.current = chat;
  // A load belongs to the main agent picked when it began: one for another (switched away from) is dropped.
  const current = useRef(link);
  current.current = link;
  const loading = useRef<string | null>(null);
  const load = async () => {
    const mine = link;
    if (loading.current === mine) return;
    loading.current = mine;
    try {
      const r = await client.chatHistory(ref.current.lastId, mine);
      if (current.current !== mine) return;
      setChat((s) => ({ ...addEntries(s, r.entries), ...(s.lastId === 0 ? { choices: r.choices } : {}) }));
    } catch { /* link down: next event or reconnect reloads */ } finally { if (loading.current === mine) loading.current = null; }
  };
  // Another main agent picked: its own chat from the start.
  useEffect(() => { ref.current = emptyChat(); setChat(ref.current); }, [link]);
  useEffect(() => { if (linked) void load(); }, [linked, link]);
  useEffect(() => {
    const ac = new AbortController();
    void client.events((ev: LiveEvent) => {
      if (!String(ev.channelKey ?? "").startsWith("computer:") || String(ev.link ?? "") !== link) return;
      const r = applyEvent(ref.current, ev);
      ref.current = r.state;
      setChat(r.state);
      if (r.reload) void load();
    }, ac.signal);
    return () => ac.abort();
  }, [client, link]);
  return { chat, setChat };
}

/** Requests from outside the window (the tray menu): "open" (bring it up), "kill" (ask to stop everything). */
export type AppRequest = "open" | "kill";

/** Start at login (an autostart entry for the app, which runs the node daemon), when the app can change it. */
export interface AtLogin { get(): Promise<boolean>; set(on: boolean): Promise<void> }

export function App({ client, pollMs = 1500, requests, atLogin, initialRequest }: { client: NodeClient; pollMs?: number; requests?: EventTarget; atLogin?: AtLogin; initialRequest?: AppRequest }) {
  const renderer = useGpuix().renderer;
  const { status, error, refresh, setStatus } = useStatus(client, pollMs);
  const links = status?.links ?? [];
  // The main agent the chat is with (a computer paired with several has one chat with each).
  const [picked, setPicked] = useState("");
  const link = links.some((l) => l.id === picked) ? picked : links[0]?.id ?? "";
  const { chat, setChat } = useChat(client, links.find((l) => l.id === link)?.linked ?? !!status?.linked, link);
  const [tab, setTab] = useState<Tab>("chat");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const conn = connection(status, error);
  const [killOpen, setKillOpen] = useState(initialRequest === "kill");
  useEffect(() => {
    if (!requests) return;
    const on = (e: Event) => {
      (renderer as { activateWindow?(): void } | null)?.activateWindow?.();
      if ((e as CustomEvent<AppRequest>).detail === "kill") setKillOpen(true);
    };
    requests.addEventListener("request", on);
    return () => requests.removeEventListener("request", on);
  }, [requests, renderer]);

  const act = async (f: () => Promise<NodeStatus | unknown>) => {
    setBusy(true); setProblem(undefined);
    try { const r = await f(); if (r && typeof r === "object" && "access" in r) setStatus(r as NodeStatus); else await refresh(); }
    catch (e) { setProblem(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  if (status?.paired === false) {
    return (
      <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", backgroundColor: C.bg }}>
        <div style={{ display: "flex", flexDirection: "column", flexGrow: 1 }}>
          <PairView client={client} pairing={status.pairing ?? { state: "idle" }} onChange={() => void refresh()} />
        </div>
        {atLogin && <AtLoginRow atLogin={atLogin} />}
      </div>
    );
  }

  return (
    <div testId="app" style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", backgroundColor: C.bg }}>
      <Header status={status} conn={conn} busy={busy}
        onToggle={() => act(() => client.setAccess(status?.access === "disconnected" ? "connect" : "disconnect"))}
        onKill={() => act(() => client.kill())} killOpen={killOpen} setKillOpen={setKillOpen} />
      {(problem || error) && <Banner tone="bad" text={problem ?? `${error}`} />}
      {(status?.approvals ?? []).map((a) => <ApprovalCard key={a.id} a={a} from={links.length > 1 ? links.find((l) => l.id === a.link) : undefined} onAnswer={(i) => act(() => client.answer(a.id, i))} />)}
      <Tabs tab={tab} onTab={setTab} workers={status?.workers.length ?? 0} links={links.length} />
      {tab === "chat" && <>
        {links.length > 1 && <LinkPicker links={links} picked={link} onPick={setPicked} />}
        <ChatView chat={chat} blocked={chatBlocked(status, link)} disconnected={(links.find((l) => l.id === link)?.access ?? status?.access) === "disconnected"}
          onSend={async (text) => { await client.chatSend(text, link); }}
          onChoice={(c, i) => act(async () => { await client.chatChoice(c.id, i, link); setChat((s) => ({ ...s, choices: s.choices.filter((x) => x.id !== c.id) })); })} />
      </>}
      {tab === "workers" && <WorkersView status={status} />}
      {tab === "links" && <LinksView client={client} status={status} onChange={() => void refresh()} onAccess={(id, on) => act(() => client.setAccess(on ? "connect" : "disconnect", id))} />}
      {atLogin && <AtLoginRow atLogin={atLogin} />}
    </div>
  );
}

/** Footer: whether UniQlaw starts when this user logs in. */
function AtLoginRow({ atLogin }: { atLogin: AtLogin }) {
  const [on, setOn] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  useEffect(() => { void atLogin.get().then(setOn, (e: unknown) => setErr(e instanceof Error ? e.message : String(e))); }, [atLogin]);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, padding: 10, backgroundColor: C.panel, borderTopWidth: 1, borderColor: C.line }}>
      <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 10 }}>
        <text style={{ color: C.muted, fontSize: 12, flexGrow: 1 }}>Start UniQlaw when I log in</text>
        <Button testId="at-login" disabled={busy || on === undefined} style={(st) => ({ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, borderRadius: 6,
          backgroundColor: on ? C.accent : C.raised, opacity: st.disabled ? 0.5 : 1, cursor: "pointer" as const })} onClick={() => {
          const next = !on;
          setBusy(true); setErr(undefined);
          void atLogin.set(next).then(() => setOn(next), (e: unknown) => setErr(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
        }}>
          <text style={{ color: C.text, fontSize: 12 }}>{busy ? "…" : on === undefined ? "…" : on ? "On" : "Off"}</text>
        </Button>
      </div>
      {err && <text testId="at-login-error" style={{ color: C.bad, fontSize: 12 }}>{err}</text>}
    </div>
  );
}

/** First run: pair this computer with a main agent (its address; the operator approves the code there). */
function PairView({ client, pairing, onChange, another }: { client: NodeClient; pairing: PairingState; onChange(): void; /** One more main agent (the Main agents tab). */ another?: boolean }) {
  const [main, setMain] = useState(pairing.state === "waiting" ? pairing.main : "");
  const [name, setName] = useState("");
  // Paired: the form is empty again (for one more main agent).
  useEffect(() => { if (pairing.state === "paired") { setMain(""); setName(""); } }, [pairing.state]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true); setErr(undefined);
    try { await f(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); onChange(); }
  };
  const field = fieldStyle, btn = buttonStyle;
  return (
    <div testId="pair" style={{ display: "flex", flexDirection: "column", width: "100%", ...(another ? {} : { height: "100%" }), backgroundColor: C.bg, padding: another ? 0 : 24, gap: 14 }}>
      <text style={{ color: C.text, fontSize: another ? 15 : 20, fontWeight: 600 }}>{another ? "Pair with another main agent" : "Pair this computer"}</text>
      <text style={{ color: C.muted, fontSize: 13 }}>{another
        ? "Each main agent sees and drives only the workers it starts here, in the same folders. Copy its address from the Computers page of its console (on a hub: the instance's address)."
        : "Link it to your main UniQlaw agent, so the agent can run workers here and you can chat with it from this computer. You can disconnect it at any time. The address is on the Computers page of the agent's web console (on a hub, pick the instance there first)."}</text>
      {pairing.state === "waiting" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 16, borderRadius: 10, backgroundColor: C.panel }}>
          <text style={{ color: C.muted, fontSize: 13 }}>{`Pairing code for ${pairing.main}`}</text>
          <text testId="pair-code" style={{ color: C.text, fontSize: 34, fontWeight: 700 }}>{pairing.code}</text>
          <text style={{ color: C.muted, fontSize: 13 }}>{`Approve it on the main agent: send "/pair approve ${pairing.code}" from an operator chat, or run "uniqlaw computers approve ${pairing.code}" there. This window moves on by itself.`}</text>
          <Button testId="pair-cancel" disabled={busy} onClick={() => void run(() => client.cancelPair())} style={btn(C.raised)}>
            <text style={{ color: C.text, fontSize: 13 }}>Cancel</text>
          </Button>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <text style={{ color: C.text, fontSize: 13 }}>Address of the main agent</text>
          <input testId="pair-main" value={main} placeholder="https://uniqlaw.example.com (on a hub: https://hub.example.com/i/<instance>)" onChange={(e) => setMain(e.value ?? "")} style={field} />
          <text style={{ color: C.text, fontSize: 13 }}>Name of this computer (optional)</text>
          <input testId="pair-name" value={name} placeholder="this computer's host name" onChange={(e) => setName(e.value ?? "")} style={field} />
          <Button testId="pair-start" disabled={busy || !main.trim()} onClick={() => void run(() => client.pair(main.trim(), name.trim() || undefined))} style={btn(C.accent)}>
            <text style={{ color: "#ffffff", fontSize: 14 }}>{busy ? "Asking…" : "Pair"}</text>
          </Button>
        </div>
      )}
      {(err || pairing.state === "failed") && <text testId="pair-error" style={{ color: C.bad, fontSize: 13 }}>{err ?? (pairing.state === "failed" ? pairing.error : "")}</text>}
    </div>
  );
}

const fieldStyle = { padding: 8, borderRadius: 8, backgroundColor: C.panel, color: C.text, fontSize: 14 };
const buttonStyle = (bg: string) => (s: { disabled?: boolean }) => ({ paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, borderRadius: 8, backgroundColor: bg, opacity: s.disabled ? 0.4 : 1, cursor: "pointer" as const });

/** No daemon to talk to (not started, or its HTTP API is off). With `onStart`, a button starts it. */
export function Unavailable({ message, onStart }: { message: string; onStart?(): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  return (
    <div testId="unavailable" style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", backgroundColor: C.bg, padding: 24, gap: 12 }}>
      <text style={{ color: C.text, fontSize: 18, fontWeight: 600 }}>UniQlaw isn't running on this computer</text>
      <text style={{ color: C.muted, fontSize: 13 }}>{message}</text>
      {onStart ? (
        <Button testId="start" disabled={busy} style={buttonStyle(C.accent)} onClick={() => {
          setBusy(true); setErr(undefined);
          void onStart().catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
        }}>
          <text style={{ color: "#ffffff", fontSize: 14 }}>{busy ? "Starting…" : "Start UniQlaw"}</text>
        </Button>
      ) : <text style={{ color: C.muted, fontSize: 13 }}>Start it ("uniqlaw start", or "uniqlaw service install" to start it at login), then open this app again.</text>}
      {err && <text testId="start-error" style={{ color: C.bad, fontSize: 13 }}>{err}</text>}
    </div>
  );
}

/** First run of an install: where workers may run, which coding agents were found, then start the node daemon. */
export function SetupView({ projectDir, agents, defaultRoots, onSetup }: {
  projectDir: string; agents: string[]; defaultRoots: string; onSetup(roots: string, atLogin: boolean): Promise<void>;
}) {
  const [roots, setRoots] = useState(defaultRoots);
  const [atLogin, setAtLogin] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  return (
    <div testId="setup" style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", backgroundColor: C.bg, padding: 24, gap: 14 }}>
      <text style={{ color: C.text, fontSize: 20, fontWeight: 600 }}>Set up UniQlaw on this computer</text>
      <text style={{ color: C.muted, fontSize: 13 }}>Your main UniQlaw agent will be able to run coding agents (workers) on this computer, in the folders below. You approve what they do here, and you can disconnect at any time.</text>
      <text style={{ color: C.text, fontSize: 13 }}>Folders workers may use (comma separated; ~ is your home folder)</text>
      <input testId="setup-roots" value={roots} placeholder="~" onChange={(e) => setRoots(e.value ?? "")} style={fieldStyle} />
      <text testId="setup-agents" style={{ color: C.muted, fontSize: 13 }}>{agents.length
        ? `Coding agents found: ${agents.join(", ")} (they use their own login on this computer)`
        : "No claude or codex command found. Install one later; UniQlaw picks it up after a restart."}</text>
      <Button testId="setup-at-login" onClick={() => setAtLogin(!atLogin)} style={{ display: "flex", flexDirection: "row", gap: 8, alignItems: "center", cursor: "pointer" as const }}>
        <text style={{ color: C.text, fontSize: 14 }}>{atLogin ? "☑" : "☐"}</text>
        <text style={{ color: C.text, fontSize: 13 }}>Start UniQlaw when I log in</text>
      </Button>
      <text style={{ color: C.muted, fontSize: 12 }}>{`Settings go to ${projectDir}/.uniqlaw/settings.json; change them there later.`}</text>
      <Button testId="setup-start" disabled={busy || !roots.trim()} style={buttonStyle(C.accent)} onClick={() => {
        setBusy(true); setErr(undefined);
        void onSetup(roots, atLogin).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
      }}>
        <text style={{ color: "#ffffff", fontSize: 14 }}>{busy ? "Starting…" : "Start UniQlaw"}</text>
      </Button>
      {err && <text testId="setup-error" style={{ color: C.bad, fontSize: 13 }}>{err}</text>}
    </div>
  );
}

function Header({ status, conn, busy, onToggle, onKill, killOpen, setKillOpen }: { status?: NodeStatus; conn: Connection; busy: boolean; onToggle(): void; onKill(): void; killOpen: boolean; setKillOpen(v: boolean): void }) {
  const canToggle = !!status && !busy;
  // Every main agent disconnected (one only: that one); with several, the switch is for all of them.
  const disconnected = status?.access === "disconnected";
  const several = (status?.links?.length ?? 0) > 1;
  const off = (status?.links ?? []).filter((l) => l.access === "disconnected").length;
  return (
    <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 10, padding: 12, backgroundColor: C.panel, borderBottomWidth: 1, borderColor: C.line }}>
      <div style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: DOT[conn] }} />
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, minWidth: 0 }}>
        <text style={{ color: C.text, fontSize: 15, fontWeight: 600 }}>{status?.computer ? `This computer: ${status.computer}` : "UniQlaw node"}</text>
        <text testId="conn" style={{ color: C.muted, fontSize: 12 }}>{several && off && conn !== "disconnected" ? `${CONNECTION_TEXT[conn]} · ${off} of ${status!.links!.length} main agents disconnected` : CONNECTION_TEXT[conn]}</text>
      </div>
      <Button testId="toggle" disabled={!canToggle} onClick={onToggle}
        style={(s) => ({ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, opacity: s.disabled ? 0.5 : 1,
          backgroundColor: disconnected ? C.accent : C.raised, cursor: "pointer" })}>
        <text style={{ color: C.text, fontSize: 13 }}>{`${disconnected ? "Connect" : "Disconnect"}${several ? " all" : ""}`}</text>
      </Button>
      <KillButton disabled={!status || busy} onKill={onKill} workers={status?.workers.length ?? 0} open={killOpen} setOpen={setKillOpen} />
    </div>
  );
}

function KillButton({ disabled, onKill, workers, open, setOpen }: { disabled: boolean; onKill(): void; workers: number; open: boolean; setOpen(v: boolean): void }) {
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Button testId="kill" disabled={disabled} onClick={() => setOpen(true)}
        style={(s) => ({ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: C.bad, cursor: "pointer", opacity: s.disabled ? 0.5 : 1 })}>
        <text style={{ color: "#ffffff", fontSize: 13 }}>Stop all</text>
      </Button>
      <Dialog.Portal>
        <Dialog.Backdrop style={{ backgroundColor: "#00000099" }} />
        <Dialog.Popup style={{ width: 340, padding: 16, gap: 12, borderRadius: 10, backgroundColor: C.panel, display: "flex", flexDirection: "column" }}>
          <Dialog.Title><text style={{ color: C.text, fontSize: 15, fontWeight: 600 }}>Stop everything here?</text></Dialog.Title>
          <text style={{ color: C.muted, fontSize: 13 }}>{`Disconnects this computer and stops ${workers === 1 ? "its worker" : `all ${workers} workers`}. Their unfinished tasks fail; the main agent hears when you connect again.`}</text>
          <div style={{ display: "flex", flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Dialog.Close style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: C.raised, cursor: "pointer" }}>
              <text style={{ color: C.text, fontSize: 13 }}>Cancel</text>
            </Dialog.Close>
            <Button testId="kill-confirm" onClick={() => { setOpen(false); onKill(); }}
              style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: C.bad, cursor: "pointer" }}>
              <text style={{ color: "#ffffff", fontSize: 13 }}>Stop all</text>
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Banner({ tone, text }: { tone: "bad" | "warn"; text: string }) {
  return (
    <div testId="banner" style={{ padding: 10, backgroundColor: tone === "bad" ? "#4a1f1d" : "#4a3a1d" }}>
      <text style={{ color: C.text, fontSize: 12 }}>{text}</text>
    </div>
  );
}

function Options({ options, onPick, prefix }: { options: string[]; onPick(i: number): void; prefix: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
      {options.map((o, i) => (
        <Button key={i} testId={`${prefix}-${i}`} onClick={() => onPick(i)}
          style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 6, backgroundColor: i === 0 ? C.accent : C.raised, cursor: "pointer" }}>
          <text style={{ color: C.text, fontSize: 13 }}>{o}</text>
        </Button>
      ))}
    </div>
  );
}

/** An approval a worker on this computer is waiting for (answered here or, while connected, by the main agent's human). */
function ApprovalCard({ a, from, onAnswer }: { a: NodeApproval; from?: NodeLink; onAnswer(i: number): void }) {
  return (
    <div testId={`approval-${a.id}`} style={{ margin: 10, marginBottom: 0, padding: 12, gap: 8, borderRadius: 8, backgroundColor: "#3a2f16", display: "flex", flexDirection: "column" }}>
      <text style={{ color: C.warn, fontSize: 12, fontWeight: 600 }}>{from ? `A worker of ${linkLabel(from)} asks` : "A worker on this computer asks"}</text>
      <text style={{ color: C.text, fontSize: 14, fontWeight: 600 }}>{a.title}</text>
      {a.body ? <markdown source={a.body} /> : null}
      <Options options={a.options} onPick={onAnswer} prefix={`answer-${a.id}`} />
    </div>
  );
}

type Tab = "chat" | "workers" | "links";
function Tabs({ tab, onTab, workers, links }: { tab: Tab; onTab(t: Tab): void; workers: number; links: number }) {
  const item = (id: Tab, label: string) => (
    <Button testId={`tab-${id}`} onClick={() => onTab(id)}
      style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 2, borderColor: tab === id ? C.accent : C.bg, cursor: "pointer" }}>
      <text style={{ color: tab === id ? C.text : C.muted, fontSize: 13 }}>{label}</text>
    </Button>
  );
  return (
    <div style={{ display: "flex", flexDirection: "row", paddingLeft: 6, borderBottomWidth: 1, borderColor: C.line }}>
      {item("chat", links > 1 ? "Chat" : "Chat with the main agent")}
      {item("workers", workers ? `Workers (${workers})` : "Workers")}
      {item("links", links > 1 ? `Main agents (${links})` : "Main agents")}
    </div>
  );
}

function RowView({ r }: { r: Row }) {
  switch (r.kind) {
    case "me":
      return (
        <div style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", width: "100%", paddingLeft: 48, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}>
          <div style={{ padding: 10, borderRadius: 10, backgroundColor: C.me }}><text style={{ color: C.text, fontSize: 14 }}>{r.text}</text></div>
        </div>
      );
    case "other":
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 2, paddingLeft: 12, paddingRight: 48, paddingTop: 6, paddingBottom: 6 }}>
          <text style={{ color: C.muted, fontSize: 11 }}>{r.who}</text>
          <div style={{ padding: 10, borderRadius: 10, backgroundColor: C.raised }}><text style={{ color: C.text, fontSize: 13 }}>{r.text}</text></div>
        </div>
      );
    case "agent":
      return (
        <div style={{ paddingLeft: 12, paddingRight: 24, paddingTop: 6, paddingBottom: 6, opacity: r.live ? 0.85 : 1 }}>
          <markdown source={r.text} />
        </div>
      );
    case "tools":
      return <div style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 2, paddingBottom: 2 }}><text style={{ color: C.muted, fontSize: 12 }}>{`🛠️ ${r.text}`}</text></div>;
    case "note":
      return <div style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4 }}><text style={{ color: r.tone === "error" ? C.bad : r.tone === "warn" ? C.warn : C.muted, fontSize: 12 }}>{r.text}</text></div>;
  }
}

function ChatView({ chat, blocked, disconnected, onSend, onChoice }: {
  chat: ChatState; blocked?: string; disconnected: boolean; onSend(text: string): Promise<void>; onChoice(c: ChatChoice, i: number): void;
}) {
  const list = useMemo(() => rows(chat), [chat]);
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState<string>();
  const send = async (value?: string) => {
    const text = (value ?? draft).trim();
    if (!text || blocked) return;
    setErr(undefined);
    try { await onSend(text); setDraft(""); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, minHeight: 0 }}>
      {disconnected && <Banner tone="warn" text="Disconnected: the main agent can't act on this computer. You can still chat with it." />}
      <virtual-list testId="chat" alignment="bottom" followTail estimatedItemHeight={60} style={{ flexGrow: 1, minHeight: 0 }}>
        {list.length ? list.map((r) => <RowView key={r.key} r={r} />)
          : [<div key="empty" style={{ padding: 16 }}><text style={{ color: C.muted, fontSize: 13 }}>Say something to the main agent.</text></div>]}
      </virtual-list>
      {chat.working && <div style={{ paddingLeft: 12, paddingBottom: 4 }}><text testId="working" style={{ color: C.muted, fontSize: 12 }}>The agent is working…</text></div>}
      {chat.choices.map((c) => (
        <div key={c.id} testId={`choice-${c.id}`} style={{ margin: 10, marginTop: 0, padding: 12, gap: 8, borderRadius: 8, backgroundColor: C.raised, display: "flex", flexDirection: "column" }}>
          <text style={{ color: C.text, fontSize: 14, fontWeight: 600 }}>{c.title}</text>
          {c.body ? <markdown source={c.body} /> : null}
          <Options options={c.options} onPick={(i) => onChoice(c, i)} prefix={`choice-${c.id}`} />
        </div>
      ))}
      {(blocked || err) && <div style={{ paddingLeft: 12, paddingRight: 12 }}><text testId="chat-error" style={{ color: C.warn, fontSize: 12 }}>{blocked ?? err ?? ""}</text></div>}
      <div style={{ display: "flex", flexDirection: "row", gap: 8, padding: 10, alignItems: "flex-end", borderTopWidth: 1, borderColor: C.line }}>
        <textarea testId="composer" value={draft} placeholder={blocked ? "" : "Message the main agent (Enter to send, Shift+Enter for a new line)"}
          minRows={1} maxRows={8} onChange={(e) => setDraft(e.value ?? "")} onSubmit={(e) => void send(e.value)}
          style={{ flexGrow: 1, padding: 8, borderRadius: 8, backgroundColor: C.panel, color: C.text, fontSize: 14, lineHeight: 20 }} />
        <Button testId="send" disabled={!!blocked || !draft.trim()} onClick={() => void send()}
          style={(s) => ({ paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, borderRadius: 8, backgroundColor: C.accent, opacity: s.disabled ? 0.4 : 1, cursor: "pointer" })}>
          <text style={{ color: "#ffffff", fontSize: 14 }}>Send</text>
        </Button>
      </div>
    </div>
  );
}

/** Which main agent the chat is with (a computer paired with several). */
function LinkPicker({ links, picked, onPick }: { links: NodeLink[]; picked: string; onPick(id: string): void }) {
  return (
    <div testId="link-picker" style={{ display: "flex", flexDirection: "row", gap: 6, padding: 8, flexWrap: "wrap", borderBottomWidth: 1, borderColor: C.line }}>
      {links.map((l) => (
        <Button key={l.id} testId={`link-${l.id || "first"}`} onClick={() => onPick(l.id)}
          style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, borderRadius: 12,
            backgroundColor: l.id === picked ? C.me : C.raised, cursor: "pointer" }}>
          <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: l.access === "disconnected" ? C.muted : l.linked ? C.ok : C.warn }} />
          <text style={{ color: C.text, fontSize: 12 }}>{linkLabel(l)}</text>
        </Button>
      ))}
    </div>
  );
}

/** The main agents this computer is paired with: their state, forgetting one, pairing one more. */
function LinksView({ client, status, onChange, onAccess }: { client: NodeClient; status?: NodeStatus; onChange(): void; onAccess(id: string, connect: boolean): void }) {
  const links = status?.links ?? [];
  const [removing, setRemoving] = useState<NodeLink>();
  const [err, setErr] = useState<string>();
  const workersOf = (id: string) => (status?.workers ?? []).filter((w) => (w.link ?? "") === id).length;
  return (
    <div testId="links" style={{ display: "flex", flexDirection: "column", flexGrow: 1, padding: 12, gap: 10, overflow: "scroll" }}>
      {links.map((l) => (
        <div key={l.id} testId={`main-${l.id || "first"}`} style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 8, backgroundColor: C.panel }}>
          <div style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: l.access === "disconnected" ? C.muted : l.linked ? C.ok : C.warn }} />
          <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, minWidth: 0, gap: 2 }}>
            <text style={{ color: C.text, fontSize: 14, fontWeight: 600 }}>{linkLabel(l)}</text>
            <text style={{ color: C.muted, fontSize: 12 }}>{`${l.main} · ${l.linked ? "linked" : "link down"}${l.computer ? ` · this computer is "${l.computer}" there` : ""} · ${workersOf(l.id)} worker${workersOf(l.id) === 1 ? "" : "s"}`}</text>
            {l.access === "disconnected" && <text testId={`disconnected-${l.id || "first"}`} style={{ color: C.warn, fontSize: 12 }}>Disconnected: it can't act on this computer (its workers keep running)</text>}
          </div>
          <Button testId={`access-${l.id || "first"}`} onClick={() => onAccess(l.id, l.access === "disconnected")}
            style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 6, backgroundColor: l.access === "disconnected" ? C.accent : C.raised, cursor: "pointer" }}>
            <text style={{ color: C.text, fontSize: 12 }}>{l.access === "disconnected" ? "Connect" : "Disconnect"}</text>
          </Button>
          <Button testId={`unpair-${l.id || "first"}`} onClick={() => setRemoving(l)}
            style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 6, backgroundColor: C.raised, cursor: "pointer" }}>
            <text style={{ color: C.text, fontSize: 12 }}>Unpair</text>
          </Button>
        </div>
      ))}
      {err && <text testId="unpair-error" style={{ color: C.bad, fontSize: 13 }}>{err}</text>}
      <div style={{ height: 6 }} />
      <PairView client={client} pairing={status?.pairing ?? { state: "idle" }} onChange={onChange} another />
      <Dialog.Root open={!!removing} onOpenChange={(o) => { if (!o) setRemoving(undefined); }}>
        <Dialog.Portal>
          <Dialog.Backdrop style={{ backgroundColor: "#00000099" }} />
          <Dialog.Popup style={{ width: 340, padding: 16, gap: 12, borderRadius: 10, backgroundColor: C.panel, display: "flex", flexDirection: "column" }}>
            <Dialog.Title><text style={{ color: C.text, fontSize: 15, fontWeight: 600 }}>{`Unpair from ${removing ? linkLabel(removing) : ""}?`}</text></Dialog.Title>
            <text style={{ color: C.muted, fontSize: 13 }}>{`Its ${removing ? workersOf(removing.id) : 0} worker(s) here stop, and it can no longer reach this computer. To use it again, pair again.`}</text>
            <div style={{ display: "flex", flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Dialog.Close style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: C.raised, cursor: "pointer" }}>
                <text style={{ color: C.text, fontSize: 13 }}>Cancel</text>
              </Dialog.Close>
              <Button testId="unpair-confirm" onClick={() => {
                const l = removing!;
                setRemoving(undefined); setErr(undefined);
                void client.unpair(l.id || l.main).then(onChange, (e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
              }} style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: C.bad, cursor: "pointer" }}>
                <text style={{ color: "#ffffff", fontSize: 13 }}>Unpair</text>
              </Button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

function WorkersView({ status }: { status?: NodeStatus }) {
  const ws = status?.workers ?? [];
  const links = status?.links ?? [];
  const owner = (id?: string) => (links.length > 1 ? links.find((l) => l.id === (id ?? "")) : undefined);
  return (
    <div testId="workers" style={{ display: "flex", flexDirection: "column", flexGrow: 1, padding: 12, gap: 8, overflow: "scroll" }}>
      {!ws.length && <text style={{ color: C.muted, fontSize: 13 }}>No workers on this computer.</text>}
      {ws.map((w) => (
        <div key={w.name} style={{ padding: 10, gap: 4, borderRadius: 8, backgroundColor: C.panel, display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", flexDirection: "row", gap: 8 }}>
            <text style={{ color: C.text, fontSize: 14, fontWeight: 600 }}>{w.name}</text>
            <text style={{ color: w.state === "working" ? C.ok : C.muted, fontSize: 12 }}>{w.heldBy ? `${w.state} · taken over by ${w.heldBy}` : w.state}</text>
          </div>
          <text style={{ color: C.muted, fontSize: 12 }}>{`${w.profile} · ${w.cwd}${owner(w.link) ? ` · for ${linkLabel(owner(w.link)!)}` : ""}`}</text>
        </div>
      ))}
    </div>
  );
}
