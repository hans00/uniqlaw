// settings-docs.json is generated from config.ts: it must be up to date, and land on the right schema fields.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { CONFIG, OUT, extractDocs } from "../../../scripts/settings-docs.ts";
import { describeSchema, settingsSchema } from "../src/index.ts";

test("settings-docs.json matches config.ts (run: bun scripts/settings-docs.ts)", () => {
  expect(JSON.parse(readFileSync(OUT, "utf8"))).toEqual(extractDocs(readFileSync(CONFIG, "utf8")));
});

test("descriptions land on their fields, records and nested objects included", () => {
  const s = describeSchema(z.toJSONSchema(settingsSchema, { io: "input", unrepresentable: "any" })) as any;
  expect(s.properties.turn.properties.stallTimeoutSec.description).toContain("no provider events");
  expect(s.properties.profiles.additionalProperties.properties.fallback.description).toContain("usage limit");
  expect(s.properties.groups.properties.channels.additionalProperties.properties.mode.description).toContain("mention");
  expect(s.properties.web.properties.token.description).toContain("Admin secret");
});
