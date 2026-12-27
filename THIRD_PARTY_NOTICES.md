# Third-party notices

UniQlaw is MIT-licensed (see [LICENSE](LICENSE)). The repository also contains these files derived from third-party projects:

| path | source | license |
|---|---|---|
| `packages/provider-codex/src/protocol/` | TypeScript types generated from the [OpenAI Codex CLI](https://github.com/openai/codex) app-server protocol (`codex app-server generate-ts`, codex-cli 0.166.0) | Apache-2.0 |
| `packages/console/src/app/platform-logos.ts` | Telegram, Discord and LINE logo path data from [Simple Icons](https://simpleicons.org) 16.39.0; the marks are their owners' trademarks, shown only to name the platform | CC0-1.0 |
| `packages/console/src/app/apps-a2ui.ts`, `packages/console/test/a2ui/` | The [A2UI](https://github.com/a2ui-project/a2ui) v1.0 JSON Schemas and basic catalog (descriptions taken out), the definitions of 13 functions of its Foundation catalog (`catalogs/foundation/v1`, descriptions taken out), and the specification's test cases and example surfaces, used only by tests; commit `dcc9f1820f6daacb2b8cd78ef2aa630c7f517651` | Apache-2.0 |
| `packages/console/src/app/apps-icons.ts` | Icon path data from [Material Design Icons](https://github.com/google/material-design-icons) (filled set, as packaged in `@material-design-icons/svg` 0.14.15) | Apache-2.0 |
| `packages/platform-line/test/spec/messaging-api.yml` | LINE Messaging API OpenAPI document from [line/line-openapi](https://github.com/line/line-openapi), used only by tests | Apache-2.0 |

The web console also ships, bundled and unmodified:

| package | use | license |
|---|---|---|
| [noVNC](https://github.com/novnc/noVNC) (`@novnc/novnc` 1.7.0) | the screen of the agent's own desktop | MPL-2.0 (source: the npm package of that version; parts under other licenses are listed in its LICENSE.txt) |

The daemon's binary also holds, bundled and unmodified:

| package | use | license |
|---|---|---|
| [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) (`quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync` 0.32.0) | the sandbox apps' scripts run in | MIT |
| [QuickJS](https://bellard.org/quickjs/) (2025-09-13, compiled to WebAssembly inside the package above) | the JavaScript engine in that sandbox | MIT (Fabrice Bellard, Charlie Gordon) |

Runtime dependencies installed by `bun install` keep their own licenses; see each package under `node_modules/`.
