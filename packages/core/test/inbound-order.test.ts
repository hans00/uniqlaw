import { expect, test } from "bun:test";
import { InboundOrder, timeoutOr } from "../src/index.ts";

const later = <T>(v: T, ms: number) => new Promise<T>((r) => setTimeout(() => r(v), ms));

test("per key in arrival order; another key does not wait; nothing and failures pass their turn", async () => {
  const o = new InboundOrder();
  const got: string[] = [];
  const push = (v: string) => got.push(v);
  const all = [
    o.run("a", later("a1", 60), push),
    o.run("a", later(undefined, 5), push),
    o.run("a", Promise.reject(new Error("x")), push).catch(() => {}),
    o.run("a", later("a2", 5), push),
    o.run("b", later("b1", 10), push),
  ];
  await Promise.all(all);
  expect(got).toEqual(["b1", "a1", "a2"]);
  expect(o.pending).toBe(0);
});

test("timeoutOr: the value, or the fallback once the time is up", async () => {
  expect(await timeoutOr(later(1, 5), 100, 0)).toBe(1);
  let timedOut = false;
  expect(await timeoutOr(later(1, 200), 20, 0, () => { timedOut = true; })).toBe(0);
  expect(timedOut).toBe(true);
});
