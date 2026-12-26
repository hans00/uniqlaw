// An HTML app's own window (docs/design/apps.md §4.4 "桌面：用 webview 顯示，放在獨立的 GTK 視窗裡"): the page is
// shown by `uniqlaw-webview` (webview/, GTK + WebKitGTK), a process of its own beside the window. This file starts
// it, talks to it (one JSON object per line, as with uniqlaw-window) and ends it; what the page says over the bridge
// is the controller's business (apps-controller.ts).
//
//   to it    {"t":"init","script":…}  first: run before the page's own scripts (the bridge's shim)
//            {"t":"deliver","data":…} {"t":"reload"} {"t":"title","text":…} {"t":"raise"} {"t":"close"}
//   from it  {"t":"ready"} {"t":"message","data":…} {"t":"refused","url":…} {"t":"closed"}
//
// The process is this one's child with this end of its stdin: when this process goes, however it goes, the pipe
// closes and the window with it. Ending it here is by the child's own handle (its pid), never by name.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { topDocumentShim } from "@uniqlaw/console/apps-bridge";

/** What the webview's process says. */
export type WebviewOut = { t: "ready" } | { t: "message"; data: unknown } | { t: "refused"; url: string } | { t: "closed" };
/** What it is told (after `init`, which `startWebview` sends itself). */
export type WebviewIn = { t: "deliver"; data: unknown } | { t: "reload" } | { t: "title"; text: string } | { t: "raise" } | { t: "close" };

export interface WebviewWindow {
  readonly pid: number;
  send(m: WebviewIn): void;
  /** Asks it to close, and makes sure it is gone: the pipe is closed, then a signal to this pid if it is still
   *  there. Resolves once the process has ended. */
  close(): Promise<void>;
  /** Ends it now (this process is on its way out). */
  kill(): void;
  /** Resolves with its exit code once it has ended. */
  readonly exited: Promise<number | null>;
}

export interface WebviewOptions {
  /** The address the page is loaded from: it may go nowhere but that address's folder. */
  url: string;
  title: string; width?: number; height?: number;
  on(m: WebviewOut): void;
  /** How long it gets to end by itself before it is signalled (default 1500 ms). */
  graceMs?: number;
}
/** Opens an HTML app's window. Undefined: this computer has no way to (the binary is missing). */
export type OpenWebview = (o: WebviewOptions) => WebviewWindow | undefined;

/** The page is the top document of the webview, so the bridge's `window.parent.postMessage` is the window's own:
 *  what it posts goes to the process (wry's `window.ipc`), which writes it on its stdout. */
export const WEBVIEW_SHIM = topDocumentShim("window.ipc.postMessage(text)");

/** The webview's binary: $UNIQLAW_WEBVIEW_BIN, next to this app's binary (a package installs them in one place), or
 *  built in this checkout (`cargo build --release` in packages/desktop/webview). Undefined: not built or not
 *  packaged (WebKitGTK was missing where the package was made). */
export function webviewBinary(env: Record<string, string | undefined> = process.env, execPath = process.execPath, here = import.meta.dir): string | undefined {
  if (env.UNIQLAW_WEBVIEW_BIN !== undefined) return env.UNIQLAW_WEBVIEW_BIN && existsSync(env.UNIQLAW_WEBVIEW_BIN) ? env.UNIQLAW_WEBVIEW_BIN : undefined;
  const candidates = [join(dirname(execPath), "uniqlaw-webview"), join(here, "..", "webview", "target", "release", "uniqlaw-webview"), join(here, "..", "webview", "target", "debug", "uniqlaw-webview")];
  return candidates.find((c) => existsSync(c));
}

/** Starts the webview's process (`command`: the binary, or a stand-in that speaks the same lines). */
export function startWebview(command: string[], o: WebviewOptions, env: Record<string, string | undefined> = process.env): WebviewWindow {
  const args = [o.url, "--title", o.title, ...(o.width ? ["--width", String(Math.round(o.width))] : []), ...(o.height ? ["--height", String(Math.round(o.height))] : [])];
  const child = Bun.spawn([...command, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: env as Record<string, string> });
  let open = true;
  const write = (m: unknown) => {
    if (!open) return;
    try { child.stdin.write(`${JSON.stringify(m)}\n`); void child.stdin.flush(); } catch { /* it is gone */ }
  };
  const shut = () => { if (!open) return; open = false; try { void child.stdin.end(); } catch { /* closed already */ } };
  write({ t: "init", script: WEBVIEW_SHIM });
  void (async () => {
    let buf = "";
    const text = new TextDecoder();
    try {
      for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += text.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith("{")) continue;
          let m: { t?: unknown; data?: unknown; url?: unknown };
          try { m = JSON.parse(line) as typeof m; } catch { continue; }
          if (m.t === "ready" || m.t === "closed") o.on({ t: m.t });
          else if (m.t === "message") o.on({ t: "message", data: m.data });
          else if (m.t === "refused" && typeof m.url === "string") o.on({ t: "refused", url: m.url });
        }
      }
    } catch { /* the pipe broke: it is gone */ }
  })();
  let gone = false;
  const exited = child.exited.then((code) => { gone = true; open = false; return code; }, () => { gone = true; open = false; return null; });
  const grace = o.graceMs ?? 1500;
  let closing: Promise<void> | undefined;
  return {
    pid: child.pid,
    exited,
    send: write,
    kill() { shut(); if (!gone) { try { child.kill("SIGTERM"); } catch { /* gone */ } } },
    close() {
      return (closing ??= (async () => {
        write({ t: "close" });
        shut();
        // It ends by itself when its stdin closes; if it doesn't (stuck), this pid is signalled.
        for (const signal of ["SIGTERM", "SIGKILL"] as const) {
          if (await Promise.race([exited.then(() => true), Bun.sleep(grace).then(() => false)])) return;
          try { child.kill(signal); } catch { /* gone */ }
        }
        await exited;
      })());
    },
  };
}
