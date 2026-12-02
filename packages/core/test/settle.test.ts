import { describe, expect, test } from "bun:test";
import { BotMessageSettler, endsWithStreamCursor } from "../src/settle.ts";

type M = { text: string };
const make = (quietMs = 40, maxMs = 1000) => {
  const out: string[] = [];
  const s = new BotMessageSettler<M>({ quietMs, maxMs, streaming: (m) => endsWithStreamCursor(m.text), deliver: (m) => { out.push(m.text); } });
  return { s, out };
};

describe("BotMessageSettler", () => {
  test("delivers the final edit once, after the edits stop", async () => {
    const { s, out } = make();
    s.hold("1", { text: "Hello wor" });
    await Bun.sleep(20);
    expect(s.update("1", () => ({ text: "Hello world, how" }))).toBe(true);
    await Bun.sleep(20);
    s.update("1", () => ({ text: "Hello world, how are you?" }));
    expect(out).toEqual([]);
    await Bun.sleep(80);
    expect(out).toEqual(["Hello world, how are you?"]);
    expect(s.update("1", () => ({ text: "late edit" }))).toBe(false);
    await Bun.sleep(80);
    expect(out).toEqual(["Hello world, how are you?"]);
  });

  test("keeps holding while the stream cursor is there, up to maxMs", async () => {
    const { s, out } = make(20, 150);
    s.hold("1", { text: "thinking ▍" });
    await Bun.sleep(80);
    expect(out).toEqual([]);
    s.update("1", () => ({ text: "done" }));
    await Bun.sleep(50);
    expect(out).toEqual(["done"]);
    s.hold("2", { text: "stuck ▍" });
    await Bun.sleep(220);
    expect(out).toEqual(["done", "stuck ▍"]);
  });

  test("a deleted message is never delivered; dispose drops what is held", async () => {
    const { s, out } = make();
    s.hold("1", { text: "partial" });
    expect(s.drop("1")).toBe(true);
    s.hold("2", { text: "other" });
    s.dispose();
    await Bun.sleep(80);
    expect(out).toEqual([]);
    expect(s.size).toBe(0);
  });
});
