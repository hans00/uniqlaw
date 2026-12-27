// A reply with what the screens draw from markdown: inline code, addresses (bare, before Chinese punctuation, as a
// markdown link) and a table. The fake provider answers "markdown" with it (node-provider.ts).
export const MARKDOWN_SAMPLE = [
  "Run `bun test` or `cargo test --locked`, 中文裡的`程式碼 code`也一樣。",
  "See https://example.com/docs?page=2，還有 [the plan](https://example.com/plan).",
  "",
  "| Check | State | Note |",
  "|:--|:-:|--:|",
  "| Tables | ✅ | drawn as a `grid` |",
  "| Inline code | **done** | 點一下就複製 |",
  "| Links | https://example.com/t | 3 |",
  "",
  "That is all.",
].join("\n");
