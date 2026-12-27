// The window of the desktop app (`--window`, opened by the resident app, resident.ts). This process holds the logic
// (controller.ts) and talks to the node daemon through its loopback API; the window itself is `uniqlaw-window`
// (window/, Slint), which draws the state it gets on stdin and reports intents on stdout. Closing the window ends
// both. SIGUSR1 brings it to the front, SIGUSR2 asks to stop everything (both from the tray).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DBus, detectNodeAgents, isAlive, isPermissionLevel, nodeSettingsPath, parseRoots, selfCommand, stateDirOf, writeNodeProject } from "@uniqlaw/daemon";
import { takeOpenApp } from "./app-open.ts";
import { startWebview, webviewBinary } from "./app-webview.ts";
import { autostartEnabled, setAutostart } from "./autostart.ts";
import { locateNode, type NodeClient } from "./client.ts";
import { Controller, type Command, type Intent } from "./controller.ts";
import { emojiFontFile, fontFamilies, uiFamily } from "./fonts.ts";
import { openDeskScreen } from "./desk-screen.ts";
import { resolveLang, systemLang } from "./i18n.ts";
import { pickFiles } from "./pick-files.ts";
import { prefsFileOf, readPrefs, writePrefs } from "./prefs.ts";
import { ReceivedFiles, downloadsDir, openDownloaded } from "./received-files.ts";
import { SentFiles } from "./sent-files.ts";
import { watchColorScheme } from "./tray-icon.ts";
import { projectDirOf, startNodeDaemon, windowBinary } from "./launch.ts";
import { runningResident } from "./resident.ts";

const projectDir = projectDirOf(process.argv, process.cwd());
/** Who asks a tile server for a map's pictures: this app, by name (no person, no computer). */
const TILE_AGENT = "UniQlaw-desktop/0.1 (+https://github.com/hans00/uniqlaw)";
const residentPid = Number(process.env.UNIQLAW_DESKTOP_RESIDENT) || undefined;
/** The app's own command, for the autostart entry (the resident app, not this window). In an AppImage, the image
 *  file itself: the binary runs from a mount point that changes with every start. */
const self = process.env.APPIMAGE ? [process.env.APPIMAGE] : selfCommand(process.argv[1]);
const locate = () => locateNode(projectDir).then((client) => ({ client }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));

async function startAndLocate(): Promise<NodeClient> {
  // The resident app runs the daemon (it supervises it); without one (a window started by hand), `uniqlaw start`.
  const pid = residentPid && isAlive(residentPid) ? residentPid : runningResident(projectDir);
  if (pid) process.kill(pid, "SIGUSR2");
  else await startNodeDaemon(projectDir);
  for (let i = 0; ; i++) {
    const r = await locate();
    if ("client" in r) return r.client;
    if (i >= 75) throw new Error(r.error);
    await Bun.sleep(200);
  }
}

const bin = windowBinary();
if (!bin) {
  console.error("uniqlaw-desktop: the window binary (uniqlaw-window) was not found; set UNIQLAW_WINDOW_BIN or build packages/desktop/window");
  process.exit(1);
}
const prefsFile = prefsFileOf(projectDir);
const lang = systemLang();
const startLang = resolveLang(readPrefs(prefsFile).lang, lang);
// Fonts, found before the window starts (fc-match is quick; the long family list comes later): the colour emoji
// font only together with a UI family, because with SLINT_FONT_PATH set the window's default font is the emoji one.
const [emoji, uiFont] = await Promise.race([
  Promise.all([emojiFontFile(), uiFamily(startLang)]),
  Bun.sleep(1500).then(() => [undefined, undefined] as const),
]);
const fontEnv = emoji && uiFont && !process.env.SLINT_FONT_PATH ? { SLINT_FONT_PATH: emoji } : {};
const view = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, ...fontEnv } });
// Tests (scripts/gui-test.sh) drive the controller through a socket instead of clicks (the window's own test covers
// those): they get every command the window gets, and send intents. The window still draws.
let testBuf = "";
const test = process.env.UNIQLAW_WINDOW_TEST_SOCKET ? await Bun.connect({ unix: process.env.UNIQLAW_WINDOW_TEST_SOCKET, socket: {
  data(_s, data) {
    testBuf += data.toString();
    let nl: number;
    while ((nl = testBuf.indexOf("\n")) >= 0) { const line = testBuf.slice(0, nl); testBuf = testBuf.slice(nl + 1); if (!line.trim()) continue; const m = JSON.parse(line) as Intent | { window: Command }; if ("window" in m) sendLine(m.window); else void controller.handle(m); }
  },
} }) : undefined;
const sendLine = (c: Command) => {
  const line = `${JSON.stringify(c)}\n`;
  try { view.stdin.write(line); view.stdin.flush(); } catch { /* closed */ }
  test?.write(line);
};

/** The session bus (the desktop's colour scheme, its file chooser); none: dark, and zenity / kdialog for files. */
const sessionBus = DBus.session().catch(() => undefined);
const controller = new Controller({
  locate,
  needsSetup: () => !existsSync(nodeSettingsPath(projectDir)),
  setup: async (roots, atLogin, level) => {
    if (level !== undefined && !isPermissionLevel(level)) throw new Error(`"${level}" is not a permission level`);
    writeNodeProject(projectDir, { roots: parseRoots(roots), agents: detectNodeAgents(), ...(level ? { level } : {}) }, process.env.HOME || homedir());
    if (atLogin) setAutostart(true, self, projectDir);
  },
  startDaemon: startAndLocate,
  setupInfo: () => ({ dir: projectDir, agents: detectNodeAgents() }),
  atLogin: { get: async () => autostartEnabled(), set: async (on) => setAutostart(on, self, projectDir) },
  avatarDir: join(stateDirOf(projectDir), "avatars"),
  prefs: { get: () => readPrefs(prefsFile), set: (p) => writePrefs(prefsFile, p) },
  pickFiles: async (title) => pickFiles(await sessionBus, title),
  openScreen: openDeskScreen,
  sentFiles: new SentFiles(join(stateDirOf(projectDir), "desktop-files.json")),
  received: new ReceivedFiles({ file: join(stateDirOf(projectDir), "desktop-received.json"), downloads: downloadsDir,
    cache: join(stateDirOf(projectDir), "received-pictures"), open: openDownloaded }),
  systemLang: lang,
  fonts: { system: (l) => uiFamily(l), list: () => fontFamilies() },
  ...(uiFont ? { systemFont: { lang: startLang, family: uiFont } } : {}),
  pollMs: Number(process.env.UNIQLAW_DESKTOP_POLL_MS) || 1500,
  // Apps: pictures and map tiles for the window; tiles come from the tile server itself, which asks callers to say
  // which app they are (OpenStreetMap's tile policy); addresses open with the system's own handler.
  appCacheDir: join(stateDirOf(projectDir), "app-pictures"),
  // UNIQLAW_DESKTOP_TILES=0: maps without their pictures (tests never ask a tile server).
  ...(process.env.UNIQLAW_DESKTOP_TILES === "0" ? {} : { fetchTile: async (url: string) => {
    const r = await fetch(url, { headers: { "user-agent": TILE_AGENT }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const body = new Uint8Array(await r.arrayBuffer());
    if (!body.length || body.length > 2 * 1024 * 1024) throw new Error("not a map tile");
    return body;
  } }),
  openUrl: async (url) => {
    if (!Bun.which("xdg-open")) return false;
    const p = Bun.spawn(["xdg-open", url], { stdio: ["ignore", "ignore", "ignore"] });
    return (await Promise.race([p.exited, Bun.sleep(4000).then(() => 0)])) === 0;
  },
  // An HTML app's own window (the webview's binary, looked for each time: it may be installed later). Its fonts and
  // display are this process's.
  openWebview: (o) => { const webview = webviewBinary(); return webview ? startWebview([webview], o) : undefined; },
  send: sendLine,
});
/** The tray chose a pinned app (app-open.ts): show it. */
const openAsked = () => { const a = takeOpenApp(stateDirOf(projectDir)); if (a) void controller.openApp(a.app, a.link); };

// Intents from the window, one JSON object per line.
void (async () => {
  let buf = "";
  for await (const chunk of view.stdout as unknown as AsyncIterable<Uint8Array>) {
    buf += new TextDecoder().decode(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try { void controller.handle(JSON.parse(line) as Intent); } catch { /* not an intent */ }
    }
  }
})();

// Opened right after the resident app started the daemon: give it a moment to come up.
for (let i = 0; i < 25 && "error" in (await locate()) && existsSync(nodeSettingsPath(projectDir)) && residentPid; i++) await Bun.sleep(200);
// Theme "system": the desktop's colour scheme, followed while the window is open (UNIQLAW_COLOR_SCHEME decides, for
// tests).
// Known before the first state (at most a moment), so a light desktop doesn't open dark and flip.
const forcedScheme = process.env.UNIQLAW_COLOR_SCHEME;
if (forcedScheme === "light" || forcedScheme === "dark") controller.setSystemScheme(forcedScheme);
else {
  const scheme = sessionBus.then((bus) => watchColorScheme(bus, (s) => controller.setSystemScheme(s)));
  controller.setSystemScheme(await Promise.race([scheme, Bun.sleep(500).then(() => undefined)]));
  void scheme.then((s) => controller.setSystemScheme(s));
}
await controller.start();
const a = process.argv.indexOf("--ask");
if (a >= 0 && process.argv[a + 1] === "kill") sendLine({ t: "askKill" });
openAsked();
process.on("SIGUSR1", () => { sendLine({ t: "raise" }); openAsked(); });
process.on("SIGUSR2", () => sendLine({ t: "askKill" }));
// The window closed: this process is done. Gone with the resident app (quit, or killed) too.
void view.exited.then(() => { controller.stop(); process.exit(0); });
if (residentPid) setInterval(() => { if (!isAlive(residentPid)) { view.kill(); process.exit(0); } }, 1000);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => { view.kill(); process.exit(0); });
