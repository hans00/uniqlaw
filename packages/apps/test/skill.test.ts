// The uniqlaw-apps skill is what agents write apps from: its examples must save as they are, and it must name every
// component and icon the catalog has.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPONENT_NAMES, NOT_DRAWN_YET } from "@uniqlaw/console/apps-catalog";
import { BASIC_ICON_NAMES, EXTRA_ICON_NAMES } from "../../console/src/app/apps-icons.ts";
import type { Json } from "@uniqlaw/console/apps-model";
import { AppStore } from "../src/index.ts";
import { tempDir } from "./helpers.ts";

const SKILL = readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/SKILL.md"), "utf8");

test("the skill's examples are apps that save without a problem or a warning", () => {
  const blocks = [...SKILL.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>).filter((b) => "ui" in b);
  expect(blocks.length).toBe(2);
  const store = new AppStore({ projectDir: tempDir() });
  for (const b of blocks) {
    const r = store.save(String(b.id), { manifest: b.manifest, ui: b.ui, data: b.data as Json }, "test");
    expect(r).toMatchObject({ rev: 1, created: true, warnings: [] });
  }
  expect(store.list().map((a) => a.id)).toEqual(["bills", "desk-light"]);
});

test("the skill names every component and every icon, and says which are not drawn yet", () => {
  for (const name of COMPONENT_NAMES) expect(SKILL).toContain(`\`${name}\``);
  const notYet = SKILL.slice(SKILL.indexOf("### Not drawn yet"), SKILL.indexOf("## Manifest"));
  for (const name of NOT_DRAWN_YET) expect(notYet).toContain(`\`${name}\``);
  const icons = SKILL.slice(SKILL.indexOf("### Icons"), SKILL.indexOf("### Not drawn yet"));
  for (const name of [...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES]) expect(icons).toMatch(new RegExp(`[\`\\s]${name}[\`\\s]`));
});
