// `uniqlaw desktop view`: a native viewer (a stand-in) gets the daemon's screen over a unix socket.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { nativeViewer, viewDesktop } from "../src/desktop-view.ts";

const cleanups: (() => unknown)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

function setup(body: string, greetAfterMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), "uq-viewer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (name: string, text: string) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); return join(dir, name); };
  sh("viewer.ts", `import { connect } from "node:net"; import { statSync, writeFileSync } from "node:fs"; import { dirname } from "node:path";
const args = process.argv.slice(2), sock = args.at(-1)!, out = ${JSON.stringify(join(dir, "seen"))};
if (args[0] === "-h") { console.error("TigerVNC viewer v1.15.0"); process.exit(1); }
writeFileSync(out + ".args", JSON.stringify({ args, mode: statSync(dirname(sock)).mode & 0o777 }));
${body}`);
  const viewer = sh("vncviewer", `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "viewer.ts")}' "$@"\n`);
  const got: string[] = [], acts: string[] = [], seen: { auth: string | null; viewer: string | null }[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => {
    seen.push({ auth: req.headers.get("authorization"), viewer: new URL(req.url).searchParams.get("viewer") });
    return s.upgrade(req) ? undefined : new Response("no", { status: 400 });
  }, websocket: { open: (ws) => { setTimeout(() => { acts.push("shown"); ws.sendBinary(Buffer.from("RFB 003.008\n")); }, greetAfterMs); }, message: (_ws, m) => { got.push(String(m)); } } });
  cleanups.push(() => server.stop(true));
  return { dir, viewer, got, acts, seen, out: join(dir, "seen"), url: `ws://127.0.0.1:${server.port}/screen`,
    act: async (a: string, id: string) => { acts.push(`${a} ${id}`); return { ok: true } as { ok: boolean; error?: string }; } };
}
const TALK = `const c = connect(sock); c.once("data", (b) => { writeFileSync(out, b); c.write("RFB 003.008\\n"); setTimeout(() => process.exit(0), 300); });`;

test("watching: only looks, over a socket only this user can open", async () => {
  const s = setup(TALK);
  await viewDesktop({ viewer: s.viewer, url: s.url, headers: { authorization: "Bearer t" }, act: s.act });
  const { args, mode } = JSON.parse(readFileSync(`${s.out}.args`, "utf8")) as { args: string[]; mode: number };
  expect(args.slice(0, -1)).toEqual(["-ViewOnly", "-RemoteResize=0", "-SecurityTypes=None"]);
  expect(mode).toBe(0o700);
  expect(readFileSync(s.out, "utf8")).toBe("RFB 003.008\n");
  expect(s.got).toEqual(["RFB 003.008\n"]);
  expect(s.seen).toEqual([{ auth: "Bearer t", viewer: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  expect(s.acts).toEqual(["shown"]);
  expect(existsSync(dirname(args.at(-1)!))).toBe(false);
});

test("--control: taken over once the screen is there, given back when the viewer is closed; refused: the viewer goes", async () => {
  // The desktop of a paired computer speaks some time after this end is open.
  const s = setup(TALK, 200);
  await viewDesktop({ viewer: s.viewer, url: s.url, headers: {}, control: true, act: s.act });
  expect(s.acts).toEqual(["shown", `take ${s.seen[0]!.viewer}`, `release ${s.seen[0]!.viewer}`]);
  const n = setup(`connect(sock).on("close", () => {}); setInterval(() => {}, 1000);`);
  await expect(viewDesktop({ viewer: n.viewer, url: n.url, headers: {}, control: true, act: async () => ({ ok: false, error: "Ann is operating it already" }) })).rejects.toThrow("Ann is operating it");
});

test("only a TigerVNC viewer, and only with a screen", () => {
  const s = setup(TALK), other = mkdtempSync(join(tmpdir(), "uq-viewer-"));
  cleanups.push(() => rmSync(other, { recursive: true, force: true }));
  if (process.platform === "linux") {
    expect(nativeViewer({ PATH: s.dir, DISPLAY: ":9" })).toBe(s.viewer);
    expect(nativeViewer({ PATH: s.dir })).toBeUndefined();
    writeFileSync(join(other, "vncviewer"), "#!/bin/sh\necho RealVNC\n"); chmodSync(join(other, "vncviewer"), 0o755);
    expect(nativeViewer({ PATH: other, DISPLAY: ":9" })).toBeUndefined();
  }
});
