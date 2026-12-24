import { afterAll, expect, test } from "bun:test";
import { subscribeAt } from "../src/app/api.ts";

const open: Fake[] = [];
class Fake extends EventTarget {
  onerror?: () => void;
  constructor(readonly url: string) { super(); open.push(this); }
  close() { open.splice(open.indexOf(this), 1); }
  say(type: string, data = "{}") { this.dispatchEvent(new MessageEvent(type, { data })); }
}
const real = globalThis.EventSource;
globalThis.EventSource = Fake as unknown as typeof EventSource;
afterAll(() => { globalThis.EventSource = real; });

test("listeners of one URL share a connection; the last one closes it", () => {
  const got: string[] = [];
  const a = subscribeAt("/api/events", (e) => got.push(`a ${e.type}`), (v) => got.push(`a live ${v}`));
  open[0]!.say("hello");
  const b = subscribeAt("/api/events", (e) => got.push(`b ${e.type}`), (v) => got.push(`b live ${v}`));
  const other = subscribeAt("/i/x/api/events", () => got.push("other"));
  expect(open.map((x) => x.url)).toEqual(["/api/events", "/i/x/api/events"]);
  open[0]!.say("computer", JSON.stringify({ type: "computer" }));
  open[0]!.say("computer", "{ cut");
  expect(got).toEqual(["a live true", "b live true", "a computer", "b computer"]);
  a(); a();
  open[0]!.onerror!();
  expect(got.at(-1)).toBe("b live false");
  expect(open.length).toBe(2);
  b(); other();
  expect(open.length).toBe(0);
  subscribeAt("/api/events", () => undefined)();
  expect(open.length).toBe(0);
});
