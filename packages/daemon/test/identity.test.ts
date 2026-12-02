// The agent's identity for the console: OpenClaw-style fields in IDENTITY.md, settings overrides, and the avatar.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { avatarImage, loadIdentity, parseIdentityMd } from "../src/identity.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a3a1b1d40000000049454e44ae426082", "hex");

test("OpenClaw identity fields are parsed; template hints and blanks are unset", () => {
  expect(parseIdentityMd("# Identity\n\n- **Name:** Clawd\n- **Emoji:** 🦞\n- **Avatar:** avatars/clawd.png\n\nI am helpful.")).toEqual({ name: "Clawd", emoji: "🦞", avatar: "avatars/clawd.png" });
  expect(parseIdentityMd("- **Name:**\n- **Emoji:** _(pick one)_\n- **Avatar:** _(a path)_")).toEqual({});
  expect(parseIdentityMd("Name: Plain\n**Avatar**: https://ex.com/a.png")).toEqual({ name: "Plain", avatar: "https://ex.com/a.png" });
});

test("settings override the file field by field; avatars stay inside the project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-id-"));
  const outside = mkdtempSync(join(tmpdir(), "uq-id-out-"));
  try {
    mkdirSync(join(dir, "prompts")); mkdirSync(join(dir, "img"));
    writeFileSync(join(dir, "prompts", "IDENTITY.md"), "- **Name:** Clawd\n- **Emoji:** 🦞\n- **Avatar:** img/a.png\n");
    writeFileSync(join(dir, "img", "a.png"), PNG);
    writeFileSync(join(outside, "b.png"), PNG);
    symlinkSync(join(outside, "b.png"), join(dir, "img", "link.png"));
    expect(loadIdentity(dir, ["prompts/IDENTITY.md"], { name: "Molty" })).toEqual({ name: "Molty", emoji: "🦞", avatar: "img/a.png", source: { name: "settings", emoji: "file", avatar: "file" }, file: join(dir, "prompts", "IDENTITY.md") });
    expect(await avatarImage(dir, "img/a.png")).toMatchObject({ type: "image/png" });
    expect(await avatarImage(dir, join(outside, "b.png"))).toEqual({ error: "the avatar file must be inside the project" });
    expect(await avatarImage(dir, "img/link.png")).toEqual({ error: "the avatar file must be inside the project" });
    expect(await avatarImage(dir, "prompts/IDENTITY.md")).toMatchObject({ error: expect.stringContaining("png") });
    expect(await avatarImage(dir, "file:///etc/passwd")).toMatchObject({ error: expect.any(String) });
    expect(await avatarImage(dir, `data:image/png;base64,${PNG.toString("base64")}`)).toMatchObject({ type: "image/png" });
    const fake = (async () => new Response(PNG, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    expect(await avatarImage(dir, "https://ex.com/me.png", fake)).toMatchObject({ type: "image/png" });
    const html = (async () => new Response("<html>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    expect(await avatarImage(dir, "https://ex.com/page", html)).toEqual({ error: "avatar URL is not an image" });
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("with no IDENTITY.md the agent's own CLAUDE.md is read; only its first field block counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-id-claude-"));
  try {
    writeFileSync(join(dir, "CLAUDE.md"), "<!-- managed:start -->\n- **Name:** Mira (米拉)\n- **Creature:** familiar\n- **Emoji:** 🌸\n- **Language:** English\n\n---\n\n- **Name:** Sam\n- **Timezone:** UTC\n\n## Notes\nName: not this either\n");
    expect(loadIdentity(dir, [], undefined)).toMatchObject({ name: "Mira (米拉)", emoji: "🌸", source: { name: "file", emoji: "file" }, file: join(dir, "CLAUDE.md") });
    // A named file wins; settings still override field by field.
    mkdirSync(join(dir, "persona"));
    writeFileSync(join(dir, "persona", "me.md"), "Name: Other\n");
    expect(loadIdentity(dir, [], { file: "persona/me.md", avatar: "a.png" })).toMatchObject({ name: "Other", avatar: "a.png", source: { name: "file", avatar: "settings" } });
    // A configured IDENTITY.md that does not exist falls back too.
    expect(loadIdentity(dir, ["prompts/IDENTITY.md"], undefined).name).toBe("Mira (米拉)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
