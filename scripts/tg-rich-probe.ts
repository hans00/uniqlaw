// Sends one rich message (Bot API 10.1) to a chat, so a person can check how Telegram renders what the adapter
// produces: a table, and the escapes for `$`, `==`, `||` and `<` (docs §19.3, S1b). Nothing else is sent.
//   TELEGRAM_BOT_TOKEN=… bun scripts/tg-rich-probe.ts <chat id>
import { toRichMarkdown } from "../packages/platform-telegram/src/rich.ts";

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.argv[2];
if (!token || !chatId) {
  console.error("usage: TELEGRAM_BOT_TOKEN=… bun scripts/tg-rich-probe.ts <chat id>");
  process.exit(2);
}

const sample = [
  "## Rich message probe",
  "",
  "| Item | Qty | Price |",
  "|:--|:-:|--:|",
  "| **Apple** | 3 | $1.50 |",
  "| `code` cell | 10 | $12 |",
  "| [link](https://example.com) | 1 | $100 |",
  "",
  "Each line below should show the characters literally:",
  "- dollars: $5 and $10 (not math)",
  "- equals: a == b (not highlighted)",
  "- pipes: x || y (not a spoiler)",
  "- angle: Array<string> and <div> (not HTML)",
  "- local link reduced to its label: [app.ts](/repo/app.ts:12)",
  "- in code, untouched: `$HOME <x> a == b`",
].join("\n");

const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ chat_id: chatId, rich_message: { markdown: toRichMarkdown(sample) } }),
});
const body = (await res.json()) as { ok: boolean; description?: string };
console.log(body.ok ? "sent: check the chat" : `failed (${res.status}): ${body.description ?? ""}`);
