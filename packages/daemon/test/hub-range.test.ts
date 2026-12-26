// A video or a sound an app plays is fetched in parts: through a hub too (docs §21, §23).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { Hub } from "../src/hub.ts";

test("the hub's proxy passes Range on and the part's headers back", async () => {
  const hub = new Hub({ stateDir: mkdtempSync(join(tmpdir(), "uq-hub-")), name: "hub", log: silentLogger });
  let sent: Record<string, string> | undefined;
  hub.forward = async (_id, _path, init) => {
    sent = init.headers;
    return new Response("cdef", { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 2-5/10", "accept-ranges": "bytes", "x-private": "no" } });
  };
  const r = await hub.proxy(new Request("http://hub.test/i/a/api/apps/tv/media?url=x", { headers: { range: "bytes=2-5", cookie: "secret=1" } }), "a", "/api/apps/tv/media?url=x", { id: "d1", name: "Phone" });
  expect(sent!.range).toBe("bytes=2-5");
  expect(sent!.cookie).toBeUndefined();
  expect([r.status, r.headers.get("content-range"), r.headers.get("accept-ranges"), r.headers.get("x-private"), await r.text()]).toEqual([206, "bytes 2-5/10", "bytes", null, "cdef"]);
});
