// What the app takes from the web console: data and pure functions only.
export { sameTool, toChat, type Entry, type From, type Item, type SentFile, type ToolCall } from "../../../packages/console/src/app/chat-model.ts";
export { parseMd, type Block, type Inline } from "../../../packages/console/src/app/md-parse.ts";
export { THEME_TOKENS, PRESETS, onColour, type Preset, type Theme } from "../../../packages/console/src/app/theme-presets.ts";
export { AppState, renewEvery, type AppDoc, type AppEvent, type AppSummary, type RunResult } from "../../../packages/console/src/app/apps-state.ts";
export type { Json } from "../../../packages/console/src/app/apps-model.ts";
export { OSM_CREDIT, OSM_TILES } from "../../../packages/console/src/app/apps-geometry.ts";
