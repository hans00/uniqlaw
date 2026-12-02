// The settings form's data handling (docs §17 M10): only keys the user sets are written, and clearing a field
// removes it (and any object it leaves empty), so an untouched settings.json stays as it was.
import { expect, test } from "bun:test";
import { humanize, setIn } from "../src/app/settings-form.tsx";

test("setIn writes only what is set and prunes what is cleared", () => {
  const base = { queue: { mode: "steer" }, web: { port: 8080 } };
  expect(setIn(base, ["queue", "debounceMs"], 0)).toEqual({ queue: { mode: "steer", debounceMs: 0 }, web: { port: 8080 } });
  expect(setIn(base, ["queue", "mode"], undefined)).toEqual({ web: { port: 8080 } });
  expect(setIn({}, ["memory", "recallHints", "maxHits"], 5)).toEqual({ memory: { recallHints: { maxHits: 5 } } });
  expect(setIn({ memory: { recallHints: { maxHits: 5 } } }, ["memory", "recallHints", "maxHits"], undefined)).toEqual({});
  expect(base).toEqual({ queue: { mode: "steer" }, web: { port: 8080 } });           // never mutated
});

test("labels from keys", () => {
  expect(humanize("debounceMs")).toBe("Debounce ms");
  expect(humanize("maxMB")).toBe("Max MB");
  expect(humanize("stallTimeoutSec")).toBe("Stall timeout sec");
  expect(humanize("mcpGateway")).toBe("MCP gateway");
});
