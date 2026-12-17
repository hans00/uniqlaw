// Choosing files to send (Slint has no file dialog): the desktop's file chooser through the XDG portal
// (org.freedesktop.portal.FileChooser, the same dialog other apps get), else zenity or kdialog.
import { fileURLToPath } from "node:url";
import { DBus, Variant } from "@uniqlaw/daemon";

const unwrap = (v: unknown): unknown => { while (v instanceof Variant) v = v.value; return v; };

/** Paths picked; none when the person cancels. Throws when this desktop has no file chooser at all. */
export async function pickFiles(bus: DBus | undefined, title = "Send files"): Promise<string[]> {
  if (bus) {
    const r = await portalOpen(bus, title).catch(() => undefined);
    if (r) return r;
  }
  const tools: string[][] = [
    ["zenity", "--file-selection", "--multiple", "--separator=\n", `--title=${title}`],
    ["kdialog", "--getopenfilename", "--multiple", "--separate-output", "--title", title],
  ];
  for (const cmd of tools) {
    if (!Bun.which(cmd[0]!)) continue;
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.split("\n").map((s) => s.trim()).filter(Boolean);
  }
  throw new Error("No file chooser found on this desktop (xdg-desktop-portal, zenity or kdialog).");
}

/** The portal's OpenFile: a request object answers with a Response signal (0 picked, 1 cancelled). Undefined: no
 *  portal (or it failed). */
async function portalOpen(bus: DBus, title: string): Promise<string[] | undefined> {
  const token = `uq${Math.random().toString(36).slice(2, 10)}`;
  const handle = `/org/freedesktop/portal/desktop/request/${bus.uniqueName.slice(1).replace(/\./g, "_")}/${token}`;
  await bus.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s",
    body: [`type='signal',interface='org.freedesktop.portal.Request',member='Response',path='${handle}'`] });
  let done!: (r: string[] | undefined) => void;
  const answer = new Promise<string[] | undefined>((res) => { done = res; });
  bus.onSignal((m) => {
    if (m.member !== "Response" || m.path !== handle) return;
    const [code, results] = m.body as [number, [string, unknown][]];
    if (code !== 0) return done([]);
    const uris = unwrap(results.find(([k]) => k === "uris")?.[1]);
    done((Array.isArray(uris) ? uris : []).map(String).filter((u) => u.startsWith("file://")).map((u) => fileURLToPath(u)));
  });
  await bus.call({ destination: "org.freedesktop.portal.Desktop", path: "/org/freedesktop/portal/desktop", interface: "org.freedesktop.portal.FileChooser",
    member: "OpenFile", signature: "ssa{sv}", body: ["", title, [["handle_token", new Variant("s", token)], ["multiple", new Variant("b", true)]]] });
  return answer;
}
