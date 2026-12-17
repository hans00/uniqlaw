// Fonts from fontconfig's tools (faked here): the colour emoji file, the UI family per language, the list to pick from.
import { expect, test } from "bun:test";
import { emojiFontFile, parseFamilies, uiFamily, type Run } from "../src/fonts.ts";

const fake = (answers: Record<string, string | undefined>): Run => async (cmd) => answers[cmd.join(" ")];

test("the colour emoji font only when it is one", async () => {
  const match = "fc-match -f %{file} emoji:color=true";
  expect(await emojiFontFile(fake({ [match]: "/f/NotoColorEmoji.ttf", "fc-query -f %{color}|%{family}\n /f/NotoColorEmoji.ttf": "True|Noto Color Emoji\n" }))).toBe("/f/NotoColorEmoji.ttf");
  // fontconfig fell back to an ordinary font.
  expect(await emojiFontFile(fake({ [match]: "/f/DejaVuSans.ttf", "fc-query -f %{color}|%{family}\n /f/DejaVuSans.ttf": "False|DejaVu Sans\n" }))).toBeUndefined();
  // No fc-query: the family's name decides.
  expect(await emojiFontFile(fake({ [match]: "/f/tw.ttf", "fc-match -f %{family} emoji:color=true": "Twemoji" }))).toBe("/f/tw.ttf");
  // No fontconfig at all.
  expect(await emojiFontFile(fake({}))).toBeUndefined();
});

test("the UI family for the app's language; the families to pick from", async () => {
  expect(await uiFamily("zh-TW", fake({ "fc-match -f %{family[0]} sans-serif:lang=zh-tw": "Noto Sans CJK TC" }))).toBe("Noto Sans CJK TC");
  expect(await uiFamily("ja", fake({}))).toBeUndefined();
  expect(parseFamilies("Noto Sans,Noto Sans Regular\nCantarell\nNoto Color Emoji\nDejaVu Sans Mono\nNoto Sans\nOpenSymbol\nSTIX Two Math\nA\\, B,C\n\n"))
    .toEqual(["A, B", "Cantarell", "DejaVu Sans Mono", "Noto Sans"]);
});
