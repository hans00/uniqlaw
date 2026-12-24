// The way of a desktop's screen from the daemon's WebSocket to the window's unix socket.
import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { openDeskScreen } from "../src/desk-screen.ts";

test("both ways, for one window, gone with its folder; the end says why", async () => {
  let auth: string | null = "";
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: (r, s) => { auth = r.headers.get("authorization"); return s.upgrade(r, { data: undefined }) ? undefined : new Response("", { status: 400 }); },
    websocket: { open: (w) => { w.send(Buffer.from("RFB 003.008\n")); }, message: (w, m) => { if (String(m) === "end") w.close(4000, "the desktop stopped"); else w.send(Buffer.from(`got ${m}`)); } } });
  try {
    let why: string | undefined;
    const s = await openDeskScreen({ url: `ws://127.0.0.1:${srv.port}/`, headers: { authorization: "Bearer t" }, onEnd: (w) => { why = w; } });
    expect(statSync(dirname(s.socket)).mode & 0o777).toBe(0o700);
    let got = "";
    const c = connect(s.socket).on("data", (b) => { got += b; });
    const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10); expect(f()).toBe(true); };
    await until(() => got === "RFB 003.008\n");
    expect(auth).toBe("Bearer t");
    let refused = false;
    connect(s.socket).on("close", () => { refused = true; });
    await until(() => refused);
    c.write("hi");
    await until(() => got.endsWith("got hi"));
    c.write("end");
    await until(() => why !== undefined);
    expect([why, existsSync(dirname(s.socket))]).toEqual(["the desktop stopped", false]);
    // Closed here: nobody is told.
    why = undefined;
    const t = await openDeskScreen({ url: `ws://127.0.0.1:${srv.port}/`, headers: {}, onEnd: (w) => { why = w; } });
    t.close();
    await Bun.sleep(20);
    expect([why, existsSync(dirname(t.socket))]).toEqual([undefined, false]);
  } finally { srv.stop(true); }
});
