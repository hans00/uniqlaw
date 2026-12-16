// Choosing files through the desktop's file chooser (the XDG portal's FileChooser), against a stand-in portal on a
// private bus: picked, and cancelled.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { DBus, Variant } from "@uniqlaw/daemon";
import { privateBus } from "../../daemon/test/fixtures/private-bus.ts";
import { pickFiles } from "../src/pick-files.ts";

let bus: { address: string; stop(): void } | undefined;
beforeAll(async () => { bus = await privateBus(); });
afterAll(() => bus?.stop());

test.skipIf(!Bun.which("dbus-daemon"))("the portal's file chooser: the files picked, none when cancelled", async () => {
  const portal = await DBus.session(bus!.address);
  expect(await portal.requestName("org.freedesktop.portal.Desktop")).toBe(true);
  const asked: { title: string; multiple: boolean }[] = [];
  let answer: [number, string[]] = [0, []];
  portal.export("/org/freedesktop/portal/desktop", "org.freedesktop.portal.FileChooser", {
    methods: { OpenFile: { in: "ssa{sv}", out: "o", fn: (_parent, title, options) => {
      const opts = new Map((options as [string, Variant][]).map(([k, v]) => [k, v.value]));
      asked.push({ title: String(title), multiple: opts.get("multiple") === true });
      // The request object: /…/request/<caller's unique name, ':' dropped, '.' → '_'>/<handle_token>.
      const handle = `/org/freedesktop/portal/desktop/request/${client.uniqueName.slice(1).replace(/\./g, "_")}/${String(opts.get("handle_token"))}`;
      setTimeout(() => portal.emit(handle, "org.freedesktop.portal.Request", "Response", "ua{sv}",
        [answer[0], [["uris", new Variant("as", answer[1])]]]), 30);
      return handle;
    } } },
  });
  const client = await DBus.session(bus!.address);
  answer = [0, ["file:///home/u/My%20Shots/a.png", "file:///home/u/notes.txt"]];
  expect(await pickFiles(client, "Send files")).toEqual(["/home/u/My Shots/a.png", "/home/u/notes.txt"]);
  expect(asked).toEqual([{ title: "Send files", multiple: true }]);
  answer = [1, []];
  expect(await pickFiles(client)).toEqual([]);
  client.close();
  portal.close();
});
