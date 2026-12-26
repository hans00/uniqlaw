/** @jsxImportSource preact */
// An HTML app in the console (docs/design/apps.md §4.4): its page in a frame that is a stranger to this one. The
// frame's address carries a ticket and nothing else; `sandbox="allow-scripts"` (here and in the header the daemon
// writes) gives the page an origin of its own, so it has no cookie of the console, can't read this page, and can't
// call the API. Everything it does goes through the bridge: messages from that frame's window, and nothing else.
import { useEffect, useRef, useState } from "preact/hooks";
import { createBridge, type Bridge, type BridgeHost, type BridgeJson, type Rpc } from "./apps-bridge.ts";
import { lang, t } from "./i18n.ts";
import { scheme } from "./theme.ts";

export interface FrameHost extends Pick<BridgeHost, "action" | "message" | "setState"> { data(): BridgeJson }

/** The sandbox of an app's frame: scripts and nothing more. Never allow-same-origin (the page would be the console),
 *  nor forms, popups, top navigation, downloads or modals. */
export const FRAME_SANDBOX = "allow-scripts";
const MIN_HEIGHT = 160, MAX_HEIGHT = 20_000;

export function AppFrame({ url, title, host, seq }: { url: string; title: string; host: FrameHost; seq: number }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge | null>(null);
  const hostRef = useRef(host);
  hostRef.current = host;
  const [height, setHeight] = useState<number | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    const send = (m: Rpc): void => { frame.current?.contentWindow?.postMessage(m, "*"); }; // its origin is opaque: there is no name to give
    const b = createBridge({
      context: () => ({ theme: scheme.value, locale: lang.value, platform: "web", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, width: frame.current?.clientWidth || undefined, maxHeight: MAX_HEIGHT }),
      data: () => hostRef.current.data(),
      action: (name, args) => hostRef.current.action(name, args),
      message: (text) => hostRef.current.message(text),
      setState: (data) => hostRef.current.setState(data),
      openLink: (link) => { window.open(link, "_blank", "noopener,noreferrer"); },
      resize: (s) => { if (s.height !== undefined && Number.isFinite(s.height)) setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(s.height)))); },
    }, send);
    bridge.current = b;
    // Only what this frame's own window says; another frame or window is nobody here.
    const heard = (ev: MessageEvent): void => { if (frame.current && ev.source === frame.current.contentWindow) b.receive(ev.data); };
    addEventListener("message", heard);
    // A page that never says hello: its address stopped being good (the daemon restarted), or it is not there.
    const waited = setTimeout(() => { if (!b.ready) void fetch(url, { method: "HEAD", credentials: "omit" }).then((r) => { if (!r.ok) setFailed(true); }).catch(() => setFailed(true)); }, 4000);
    return () => { removeEventListener("message", heard); clearTimeout(waited); bridge.current = null; };
  }, [url]);

  useEffect(() => { bridge.current?.dataChanged(); }, [seq]);
  useEffect(() => { bridge.current?.contextChanged(); }, [scheme.value, lang.value]);

  if (failed) return <p class="muted a-empty" role="alert">{t("This app's page could not be loaded.")}</p>;
  return <iframe ref={frame} class="app-frame" title={title} src={url} sandbox={FRAME_SANDBOX} referrerpolicy="no-referrer" allow="" loading="eager"
    style={height ? `height:${height}px` : undefined} />;
}
