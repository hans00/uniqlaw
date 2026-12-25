# Apps：agent 幫擁有者做的小程式，一個統一的入口

Status: design, not built. 這份文件只有設計，沒有任何功能程式碼。§2 的調查是 2026-12-26 從網路查的，每一項都附來源；標「未驗證」的是沒找到一手來源的說法。

## 1. 動機和前提

Agent 現在能幫擁有者做的事，結果都落在聊天訊息裡。有些東西不適合用聊天呈現：家裡的燈要一個開關，帳單要一張表，健康紀錄要一張圖和一個「記一筆」的表單。林亦 LYi 的影片〈我把整个人生喂给了AI！〉（<https://youtu.be/lBtDWVob348>）示範的就是這件事：agent 做出一批輔助生活的小工具，每個工具背後有 agent。

UniQlaw 要的是這些小程式有**一個統一的入口**，而且在 web console、桌面 app、手機 app 都是一級入口。

這份設計照以下前提，不另外討論：

- **App 由 agent 製作和修改。** 擁有者用說的，agent 做出來放進去。
- **App 只屬於擁有者，由擁有者手動觸發。** 沒有多使用者分享，也沒有另一層針對 app 的權限模型。能看到 app 的人就是已配對的裝置（console device、手機、配對的電腦），和能看聊天的人是同一批。
- **要通用。** 設計不能綁在 IoT 或任何單一情境上。
- **動作有兩種，都要支援：** 直接執行（不經過模型），或交給 agent。

「沒有 app 權限模型」不代表 agent 寫的 HTML 可以跑在 console 自己的 origin 裡。那是隔離，不是權限，§4.4 會說明。

## 2. 標準調查

### 2.1 各方案定義的是哪一層

| 方案 | UI 描述 | 傳輸 | 事件／動作 | 沙箱 | 版本與狀態 | 授權 |
|---|---|---|---|---|---|---|
| **A2UI**（Google） | ✅ 宣告式元件樹、catalog、資料模型 | 不定義（與傳輸無關） | ✅ `action`、function call | 不定義；安全來自「只畫 catalog 裡的元件」 | v1.0，2026-11-11 宣布為第一個穩定版 | Apache-2.0 |
| **AG-UI**（CopilotKit） | ❌ | ✅ HTTP POST + SSE，另有 Protobuf | ✅ 31 種事件、共享狀態、前端工具 | ❌ | 1.0，規格凍結 | MIT |
| **MCP Apps**（SEP-1865） | ❌ 不透明的 HTML | ✅ JSON-RPC over `postMessage` | ✅ `tools/call`、`ui/message` 等 | ✅ 沙箱 iframe、CSP | 規格 `2026-01-26` 為 Stable，另有 draft | Apache-2.0（舊貢獻 MIT；npm 套件標 MIT） |
| **MCP-UI** | 現在是 MCP Apps 的實作 | — | — | — | client 7.1.1 | Apache-2.0 |
| **OpenAI Apps SDK** | ❌ | 現在照 MCP Apps | 同上，另有專屬的 `window.openai` | 同上 | 文件已併入「Plugins」 | 範例與 UI 套件 MIT |
| **Adaptive Cards**（Microsoft） | ✅ 卡片 | ❌ | ✅ `Action.Execute`，綁 Bot Framework | ❌ | schema 到 1.6（是否最新未驗證） | 原始碼 MIT |
| **json-render**（Vercel Labs） | ✅ catalog（Zod）+ spec | ❌ | ✅ 元件 `emit` 動作 | ❌ | 0.24.0，1.0 之前 | Apache-2.0 |
| **BRICKS** | ✅ Canvas / Brick / Generator / Data | 自己的雲端同步 | ✅ Event → Action | 自己的 runtime | 產品 | 未公開（看起來是專有） |

### 2.2 A2UI

- **狀態。** v1.0 是 current，v0.9.x 是 previous，v0.8 已 deprecated（[versions.json](https://raw.githubusercontent.com/google/A2UI/main/specification/versions.json)）。Google 稱 1.0 為「the first stable version of our open protocol for generative UI」（[公告](https://developers.googleblog.com/en/a2ui-10-build-delightful-fast-reliable-agentic-experiences/)）。Repo 已搬到 `a2ui-project/a2ui`，貢獻要簽 Google CLA，沒有基金會。GitHub 上沒有 tag 過的 release。
- **訊息**（[v1.0 規格](https://a2ui.org/specification/v1.0-a2ui/)）。Agent → renderer：`createSurface`、`updateComponents`、`updateDataModel`、`deleteSurface`、`callRendererFunction`、`agentFunctionResponse`。Renderer → agent：`action`、`callAgentFunction`、`rendererFunctionResponse`、`error`。元件是**一份扁平清單，用 ID 互相參照**，可以不照順序到達。
- **Catalog**（[catalogs](https://a2ui.org/concepts/catalogs/)）。預設的 Basic Catalog 有 18 個元件：Row、Column、List、Card、Tabs、Modal、Divider、Text、Image、Icon、Video、AudioPlayer、Button、TextField、CheckBox、ChoicePicker、Slider、DateTimeInput。**沒有圖表。** 自訂 catalog 用 JSON Schema 描述元件，renderer 用 `supportedCatalogIds` 宣告自己會畫哪些。
- **資料綁定**（[data binding](https://a2ui.org/concepts/data-binding/)）。每個 surface 有自己的 JSON 資料模型，綁定寫成 `{"@path": "/x"}`（RFC 6901）。輸入元件先寫進本地模型，要等動作觸發才送出去。
- **純宣告式。** 「Never raw HTML, CSS, or executable scripts」。
- **Renderer**（[SDKs](https://a2ui.org/concepts/sdks/)、[社群 renderer](https://a2ui.org/ecosystem/renderers/)）：

  | 平台 | 現況 |
  |---|---|
  | Web | 官方 `@a2ui/react`、`@a2ui/lit`、`@a2ui/angular`，都支援 v1.0 |
  | Flutter、SwiftUI | 官方，支援 v1.0 |
  | Jetpack Compose | 官方，只到 v0.9.1 |
  | **React Native** | 官方沒有。社群只有一個 MVP（[a2ui-react-native](https://github.com/sivamrudram-eng/a2ui-react-native)，v0.1.0，5 個 commit，說的是 v0.8） |
  | **Rust / Slint** | 官方沒有。社群有 [`a2ui-slint`](https://docs.rs/crate/a2ui-slint/latest) 0.3.1（MIT，2026-06-18，283 次下載）。它把樹攤平，超過約 7 層會截斷，Image / Video / AudioPlayer 只是佔位。發布日早於 1.0 公告，是否符合最終的 v1.0 未驗證 |

### 2.3 AG-UI

- 1.0，「a stable, frozen specification backed by a JSON Schema」（[README](https://raw.githubusercontent.com/ag-ui-protocol/ag-ui/main/README.md)）。
- 定義的是 agent 一次執行（run）的事件流：生命週期、文字、工具呼叫、`STATE_SNAPSHOT` / `STATE_DELTA`（RFC 6902 JSON Patch）、前端工具、中斷與續跑（[events](https://docs.ag-ui.com/concepts/events)、[interrupts](https://docs.ag-ui.com/concepts/interrupts)）。
- 傳輸是 HTTP POST + SSE，一次 run 一個 POST，沒有斷線續傳（[transports](https://docs.ag-ui.com/spec/1.0/basic/transports/index)）。
- **它自己說得很清楚：「AG-UI is not a generative UI specification」**，它只載運 A2UI、MCP Apps、Open-JSON-UI 這些 payload（[generative-ui-specs](https://docs.ag-ui.com/concepts/generative-ui-specs)）。
- 官方 SDK：TypeScript、Python、.NET。Rust、Kotlin、Dart 等是社群的，成熟度未驗證。`@copilotkit/react-native` 是原生元件，但截至 2026-08 A2UI 只在 web 上（[文章](https://www.copilotkit.ai/blog/react-native-your-agent-inside-your-mobile-app)）。

### 2.4 MCP Apps、MCP-UI、OpenAI Apps SDK

- **MCP Apps** 是第一個官方 MCP 擴充（[公告](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/)，[repo](https://github.com/modelcontextprotocol/ext-apps)）。SDK `@modelcontextprotocol/ext-apps` 目前 2.2.0。
- **它不描述 UI。** UI 是一份 HTML，以 `ui://` 資源提供，MIME 是 `text/html;profile=mcp-app`。工具用 `_meta.ui.resourceUri` 連到它（[規格 2026-01-26](https://raw.githubusercontent.com/modelcontextprotocol/ext-apps/main/specification/2026-01-26/apps.mdx)）。
- **它標準化的是 host 和 view 之間的橋：** JSON-RPC over `postMessage`。
  - View → host：`ui/initialize`、`tools/call`、`resources/read`、`ui/message`、`ui/update-model-context`、`ui/open-link`、`ui/request-display-mode`。
  - Host → view：`ui/notifications/tool-input`、`tool-result`、`host-context-changed` 等。
- **兩種動作它都有。** View 可以不經過模型直接 `tools/call`（`visibility: ["app"]` 的工具連模型都看不到）；`ui/message` 則把一則訊息放進對話，觸發 agent。
- **沙箱。** Web host 必須用不同 origin 的 sandbox proxy，CSP 預設 `connect-src 'none'`，要連的網域要宣告。
- **Draft 裡和「Apps 頁籤」直接相關的新增**（[draft](https://raw.githubusercontent.com/modelcontextprotocol/ext-apps/main/specification/draft/apps.mdx)）：`_meta.ui.entrypoints`（`global`、`thread`）讓 host 在使用者動作時直接開一個 view，不經過模型；`ui/set-view-state` 由 host 保存 view 的狀態；雙層 iframe 不再強制。Draft 還會變。
- **非瀏覽器的 host 沒有官方指引。** 規格的沙箱規則寫的是「If the Host is a web page」。找不到 React Native WebView 的 host 實作；Swift SDK 自己說「does not render views and does not implement the bridge」（[swift-sdk](https://github.com/modelcontextprotocol/swift-sdk/blob/1.0.0/design/apps.md)）。協定是純 JSON-RPC，所以自己接得起來，但要自己做。
- **MCP-UI** 是前身，現在「implement the MCP Apps standard」，`@mcp-ui/client` 是官方建議的 host 端 SDK（[repo](https://github.com/MCP-UI-Org/mcp-ui)）。只有 React 和 web component。
- **OpenAI**：「ChatGPT implements the open MCP Apps standard」（[文件](https://developers.openai.com/plugins/build/chatgpt-ui.md)）。`window.openai` 現在被稱為 legacy，只用在共同規格沒涵蓋的能力。它沒有自己的 UI 描述層。

### 2.5 其他做法

- **Adaptive Cards。** 純宣告式卡片（[概觀](https://learn.microsoft.com/en-us/adaptive-cards/)）。動作模型綁在 Bot Framework 的 invoke activity 上（[Universal Actions](https://learn.microsoft.com/en-us/adaptive-cards/authoring-cards/universal-action-model)）。React Native 的 renderer 是社群的，最後一版 2025-08（[npm](https://registry.npmjs.org/adaptivecards-reactnative)）。沒有 Rust renderer。方向已轉向 Copilot / Teams / Outlook。
- **json-render。** Catalog 用 Zod 定義，spec 是 `root` 加一張扁平的 `elements` 表。**有官方的 `@json-render/react-native`**，也有 React、Vue、Svelte、Solid（[repo](https://github.com/vercel-labs/json-render)）。還在 0.x，變得很快。沒有 Rust renderer。
- **BRICKS。** 互動式看板平台。應用程式是 Canvas（畫面）、Brick（可見元件）、Generator（不可見的處理單元，例如 HTTP、MQTT、BLE、MCP）、Data（Property Bank），以 Event → Action 串起來，版面用 96×54 的格線絕對定位（來源：BRICKS MCP server 的 getting started 文件）。Runtime（Foundation）跑在 iOS、Android、macOS、Windows、Linux、TV，**沒有列 web**（[foundation](https://docs.bricks.tools/foundation.md)）。授權和「能不能把 runtime 嵌進別的 app」都沒有公開說明（未驗證）。
- **Home Assistant** 是 IoT 這個情境的前例：dashboard 是一組宣告式的 card，狀態和動作走同一條 WebSocket，`subscribe_entities` 推狀態，`call_service` 做動作（[WebSocket API](https://contributors.home-assistant.io/core/internals/websocket-api/)、[custom card](https://contributors.home-assistant.io/frontend/custom-ui/card/)）。
- **廠商產品。** Claude Artifacts 有每個 artifact 自己的持久儲存，也能從 artifact 裡呼叫模型（[說明](https://support.claude.com/en/articles/17153992-create-and-use-artifacts)）。OpenClaw 的 Canvas 讓 agent 交出 HTML，存成文件後由 gateway 提供（[canvas](https://docs.openclaw.ai/platforms/mac/canvas)）。兩者都是「沙箱裡的 HTML」這條路。
- **影片裡的系統。** 二手資料指向 DeepSeek Harness 的插件體系（「智能體即應用」），但**沒有一手來源能確認**，它的插件 UI 怎麼做、怎麼託管也沒查到。這份設計因此沒有參考它的實作，只取它的概念：每個小工具背後有 agent，再由一個總控把它們串起來。

### 2.6 結論

1. **沒有任何一個標準涵蓋全部四層。** A2UI 管 UI 描述，AG-UI 管 agent 執行的傳輸，MCP Apps 管 HTML 的橋和沙箱。它們互補，各自的文件也這麼說。
2. **沒有任何一個宣告式方案在三端都有現成的 renderer。** 不管選哪個，Slint 那一端都要自己寫。所以選標準時，比的是「agent 寫出來的詞彙」穩不穩、授權、模型熟不熟，而不是能重用多少 renderer。
3. **AG-UI 對 UniQlaw 沒有用處。** UniQlaw 已經有自己的 runtime 事件、SSE、hub 合流和手機的 alert stream。換成 AG-UI 只是把同一件事重做一遍，而且它沒有斷線續傳。值得借的只有一點：狀態用 snapshot 加 JSON Patch 增量。

## 3. 對照 UniQlaw 的三端

三端的實際技術（已在 repo 確認）：

| 端 | 技術 | 和 Apps 有關的限制 |
|---|---|---|
| Web console | **Preact** + Signals（不是 React），daemon 用 Bun HTML imports 直接提供，沒有 build 步驟。頁面 CSP 是 `script-src 'self'` | 引入 React 的套件要靠 `preact/compat`。Markdown 都是自己畫的（`md-parse.ts`） |
| 桌面 | `uniqlaw-window`：**Rust + Slint 1.19.1**，`.slint` 是編譯進去的，`i-slint-core` 有一個自己的 patch。邏輯在 TypeScript（bun），兩邊用 JSON lines 溝通。**§18.6d 已決定不用 webview** | 沒有 webview。桌面 app 是 node 的 loopback API 的 client，要的資料都得經過 link |
| 手機 | **Expo 58 / React Native 0.88**，在 Bun workspaces 之外。已經有 `react-native-webview` 14.0.1，用來顯示 console 的頁面（`?embed=`） | 和 console 共用的模組不能 import 任何套件。沒有 tab bar，現在是一個 stack |

各方案在三端的可行性：

| 方案 | Web（Preact） | 桌面（Slint） | 手機（RN） |
|---|---|---|---|
| A2UI | 官方 Lit / React renderer 可用，或自己畫 | **自己畫**；社群 crate 可參考 | **自己畫**；社群的不能用 |
| json-render | 官方 React（要 `preact/compat`） | **自己畫** | 官方原生 renderer |
| Adaptive Cards | 官方 JS | 沒有 | 社群，已停滯 |
| MCP Apps（HTML） | iframe，原生支援 | **做不到**（沒有 webview） | WebView，橋要自己接 |
| BRICKS | 沒有 web runtime | 沒有 | runtime 是 React Native，能否嵌入未驗證 |

Slint 的兩個事實決定了桌面那一端的做法：

- **沒有可上線的 webview。** 官方只有一個實驗性的 Servo 範例，自己寫著「not ready for production use」（[README](https://raw.githubusercontent.com/slint-ui/slint/master/examples/servo/README.md)）。`wry` 的子視窗不支援 Wayland（未驗證，來自文件摘要），而這個視窗就是為了 Wayland 才從 GPUI 換成 Slint 的。
- **畫任意深度的樹有兩條路。** 一是把樹攤平成一份有深度上限的清單，用編譯好的元件畫（`a2ui-slint` 的做法）。二是 `slint-interpreter`（1.19.1，授權和 Slint 本體相同，三選一：GPL-3.0、Royalty-free 2.0、商用），在執行時從 catalog 的樣板產生 `.slint` 再載入（[文件](https://docs.slint.dev/latest/docs/rust/slint_interpreter/)）。第二條路沒有深度限制，但要把編譯器帶進執行檔，而且要和我們 patch 過的 `i-slint-core` 對上版本。要先做 spike 才能定（§6 P0）。

## 4. 推薦架構

### 4.1 一句話

**預設用 A2UI v1.0 的宣告式元件，三端各自原生渲染；宣告式做不到的才退到沙箱 HTML，橋照 MCP Apps 的協定。動作一律由 daemon 執行，分成「直接」和「交給 agent」兩類。**

為什麼分兩層：

- **只用 HTML 不行。** 桌面沒有 webview，而且這是先前有意識的決定。HTML 的 app 在三端長得不像原生的，主題、字型、輸入法、無障礙都要 app 自己處理。Agent 寫一整頁 HTML 也比寫一棵元件樹貴，改一個按鈕要重寫整份，出錯的面也大。
- **只用宣告式也不行。** 「通用」這個要求擋住了它：地圖、自訂圖表、畫布、小遊戲，catalog 永遠追不完。
- **分層之後，多數 app 落在第一層**（開關、表單、清單、儀表板），三端都是原生的；少數落在第二層，在 web 和手機上跑，桌面交給瀏覽器。

為什麼第一層選 A2UI，不選 json-render 或自己定：

- 1.0 已凍結，Apache-2.0。json-render 還在 0.x。
- 它把資料模型、綁定、動作都定義了，而且元件是扁平清單加 ID 參照。這正好適合 agent 做局部修改（換一個元件不用重送整棵樹），也適合 Slint 那端攤平。
- Catalog 可以協商：每一端宣告自己會畫哪些元件，app 可以宣告自己需要哪些。
- 官方有「A2UI 跑在 MCP App 裡」的做法（[指南](https://a2ui.org/guides/a2ui-in-mcp-apps/)）。這表示第一層的 app 在還沒有原生 renderer 的那一端，可以先放進 webview 裡畫，兩層之間有一條退路。
- 自己定一套格式的話，模型不認識，要靠 skill 從頭教。

為什麼第二層照 MCP Apps：

- 它正好定義了我們需要的兩種動作（`tools/call` 和 `ui/message`），不用自己發明橋。
- Agent 可以用 `@modelcontextprotocol/ext-apps` 的 `App` 類別寫，這是模型已經會的東西。
- 以後要把外部 MCP server 的 `ui://` app 也收進 Apps 頁籤，host 這一端已經在了。

**不採用的：** AG-UI（§2.6）、Adaptive Cards（綁 Bot Framework，卡片不是 app）、BRICKS 作為內嵌標準（三端沒有可嵌入的 renderer，見 §7 Q9）。

### 4.2 資料模型

一個 app 是 project 目錄下的一個資料夾，和 `memory/`、`heartbeat/AGENDA.md` 同一層。它是這個助理自己的東西，不是 daemon 的內部狀態，可以用手改。

```
<projectDir>/apps/<id>/
  app.json        manifest
  ui.json         第一層：A2UI 元件清單（第二層沒有這個檔）
  index.html      第二層：HTML 入口，旁邊可以有資源檔
  data.json       資料模型（app 的狀態）
  actions/        動作用到的腳本（選用）
  .history/       每次存檔前的副本
```

**Manifest**（`app.json`）：

```jsonc
{
  "id": "living-room",
  "name": "客廳",
  "icon": "🛋️",
  "description": "燈、冷氣、電視",
  "tier": "ui",                         // "ui"（A2UI）或 "html"
  "catalog": "uniqlaw:apps/v1",
  "session": "app",                     // agent 動作交給誰，見 §4.5
  "actions": {
    "toggle-light": { "type": "http", "method": "POST",
      "url": "{{env.HA_URL}}/api/services/light/toggle",
      "headers": { "authorization": "Bearer {{env.HA_TOKEN}}" },
      "body": { "entity_id": "{{params.entity}}" } },
    "movie-mode":   { "type": "agent", "prompt": "幫我把客廳切到電影模式" }
  },
  "sources": {
    "ha": { "type": "poll", "every": 5, "action": "read-states", "into": "/states" }
  },
  "pinned": true,
  "createdBy": "telegram:123456789",
  "rev": 7
}
```

- **`id`** 是資料夾名，`[a-z0-9-]`。
- **密鑰不寫在 app 裡。** `{{env.NAME}}` 取的是 `settings.json` 的 `env`（已經支援 SecretRef），由 daemon 在執行動作時解開，不會送到任何一端。
- **`rev`** 每次定義變動加一，client 用它判斷要不要重抓定義。資料的變動另有一個序號 `seq`（§4.6）。

**狀態**（`data.json`）就是 A2UI 的資料模型：一份 JSON 文件，元件用 `{"@path": …}` 綁上去。它同時是 app 的持久儲存，帳單的清單、健康紀錄的每一筆都在這裡。上限先訂 1 MB；更大的資料（影音書庫的索引）放在 app 資料夾裡的其他檔，由動作去讀，不整份推到 client。

**版本與回滾**，照 `settings.json` 和 `MEMORY.md` 已有的 `.history/` 慣例：

- 每次經由工具存檔，先把 `app.json`、`ui.json` / `index.html` 複製到 `.history/<時間>-r<rev>/`。保留最近 20 份。
- 回滾是把某一份複製回來，`rev` 照樣加一，所以回滾本身也能再回滾。
- `data.json` 不跟著定義回滾：把畫面改回上一版，不該弄丟這期間記的帳。定義變動時另外留一份 `data.json` 的副本，讓 agent 在結構不相容時能救回來。

**Agent 怎麼建立和修改。** 新的工具群組 `apps`，走 MCP Gateway，所以每個 provider 都能用，受限的頻道拿不到：

| 工具 | 做什麼 |
|---|---|
| `app_list()` | 有哪些 app（id、名稱、說明、tier、rev） |
| `app_get(id)` | 讀回 manifest、UI、資料模型的大小與結構 |
| `app_save(id, manifest, ui \| html)` | 建立或整份取代。先驗證，再留副本，再寫入，再發事件 |
| `app_patch(id, file, ops)` | 對 `app.json` 或 `ui.json` 做 JSON Patch。改一個元件或一個動作不用重送整份 |
| `app_data(id, ops)` | 對資料模型做 JSON Patch，開著的畫面立刻更新 |
| `app_history(id)` / `app_rollback(id, rev)` | 版本清單、回滾 |
| `app_delete(id)` | 移到 `.history/`，不是真的刪 |

- **為什麼用工具，不讓 agent 直接寫檔。** 要驗證（元件在 catalog 裡、綁定的路徑存在、按鈕指到的動作有定義），錯誤要回給 agent 讓它修；要留版本；要發事件讓開著的畫面更新；而且在別台電腦上的 worker 也要能改。檔案仍然是唯一的事實來源，手改之後 daemon 在下次讀取時依 mtime 重新載入，讀寫都寬鬆處理，和 agenda 一樣。不經工具改到動作的定義時會怎樣，見 §4.5。
- **新工具要補的地方：** `channel-policy.ts` 的 `TOOL_GROUPS` 加 `apps`；`tool-names.ts` 加名稱和 emoji（有測試會檢查）；`uniqlaw-agents` 旁邊加一個 `uniqlaw-apps` skill，教 catalog 和動作的寫法。
- **`apps` 是管理員等級的群組**，和 `cron` 同級：它能定義之後不經模型就執行的動作。

### 4.3 第一層：宣告式元件

**Catalog `uniqlaw:apps/v1`** = A2UI Basic Catalog，加上 app 會需要、Basic 沒有的幾個：

| 來源 | 元件 |
|---|---|
| A2UI Basic | Row、Column、List、Card、Tabs、Modal、Divider、Text、Image、Icon、Button、TextField、CheckBox、ChoicePicker、Slider、DateTimeInput、Video、AudioPlayer |
| 新增 | **Switch**、**Stat**（標題、數值、單位、趨勢）、**Progress**、**Badge**、**Table**、**Chart**（line / bar / pie，資料綁在模型上）、**Markdown**（三端已共用 `md-parse.ts`） |

- **每一端宣告自己會畫什麼。** 桌面第一版不畫 Video / AudioPlayer。遇到不會畫的元件，顯示一個說明「這個元件在這個裝置上無法顯示」的佔位，其餘照常。
- **共用的邏輯放在一個不 import 任何套件的模組裡**（`packages/console/src/app/apps-model.ts`）：驗證、解析綁定、套用 JSON Patch、把扁平清單組成樹、依深度攤平。Console 和手機用相對路徑 import，和 `chat-model.ts` 現在的做法一樣；桌面的 `view.ts` 也用它。三端各自只剩「把元件畫出來」。
- **為什麼 web 不直接用 `@a2ui/react` 或 `@a2ui/lit`。** Console 是 Preact、沒有 build 步驟、主題是自己的 CSS token。Renderer 本身不大（二十幾個元件，邏輯在共用模組），自己畫比較容易跟主題和 i18n 對齊。這點可以在 P0 重新評估。
- **輸入的行為照 A2UI：** 輸入元件先改本地的資料模型，動作觸發時才把相關的值帶出去。

### 4.4 第二層：沙箱 HTML

- **內容。** `index.html` 加同資料夾的資源。用 MCP Apps 的橋和 host 說話。
- **隔離（不是權限）。** Agent 寫的 HTML 不能跑在 console 的 origin 裡：那裡有裝置的 cookie，能呼叫整個 API。以下是打算採用的做法，**P0 的 spike (3) 要先證實它**：
  - **由 daemon 用一條專用的路由提供**：`GET /api/apps/<id>/view/<ticket>/<path>`。`ticket` 是打開 app 時發的、短時效、猜不到的字串，只能讀這一個 app 資料夾裡的檔案。網址裡帶 ticket，所以不靠 cookie，同資料夾的資源檔用相對路徑就載得到，web 和手機用同一個網址。
  - **回應帶 `Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; …`**，和 `/api/files/<id>` 現在的沙箱 CSP 是同一個手法：`sandbox` 這個指令讓文件拿到 opaque origin，即使網址和 console 同源，也讀不到 cookie、打不了 API。CSP 是 host 加的，不是 app 自己寫的；app 的 manifest 之後可以宣告要連的網域（對應 MCP Apps 的 `connectDomains`），由 host 放進 `connect-src`。
  - Web：`<iframe sandbox="allow-scripts" src="…">`，不給 `allow-same-origin`。
  - 手機：`react-native-webview` 載同一個網址，`sharedCookiesEnabled` 和檔案存取維持預設的關閉，用 `onShouldStartLoadWithRequest` 擋導航。注入一小段 shim，把 `window.parent.postMessage` 接到 `window.ReactNativeWebView.postMessage`，app 那一側不用知道自己在哪種 host 裡。
  - **Hub 要改一處**：它的 proxy 現在只回傳 `content-type` 和 `cache-control` 兩個 header，這條路由的 `content-security-policy` 必須也傳回去，否則沙箱就沒了。
  - **為什麼不用 `srcdoc`**：`srcdoc` 的文件會繼承外層頁面的 CSP，而 console 的是 `script-src 'self'` 加一個 hash，app 的 inline script 會被擋掉；它也沒有 base URL，資源檔載不到。
  - 這和 MCP Apps 的 stable 規格（要求不同 origin 的 proxy 加 `allow-same-origin`）不同，和 draft 放寬後的說法一致。原因是 daemon 只有一個 origin（`127.0.0.1` 或 hub）。如果 spike 發現這樣隔離不住，退路是讓 daemon 另開一個只提供 app 內容的 port，當成第二個 origin。
- **橋上支援的方法**（MCP Apps 的子集）：

  | 方法 | 對應到 |
  |---|---|
  | `ui/initialize` | 回主題、語言、平台、app 的資料模型 |
  | `tools/call` | 執行 manifest 裡的**直接動作**（名稱就是動作名）。沒定義的一律拒絕 |
  | `ui/message` | **交給 agent**（§4.5） |
  | `ui/open-link` | 交給系統瀏覽器 |
  | `ui/notifications/size-changed` | 調整高度 |
  | `ui/set-view-state`（draft） | 寫回 `data.json` |

- **桌面。** 桌面視窗不畫 HTML app。它在清單裡照樣列出，打開時顯示說明和一個「在瀏覽器開啟」的按鈕，開的是主 daemon 的 console 的 `#apps/<id>`。要不要為桌面做更多，見 §7 Q3。
- **第一層可以嵌第二層：** catalog 之後可以加一個 `Html` 元件，在宣告式的畫面裡放一塊 HTML（例如一張自訂的圖）。不在第一版。

### 4.5 動作

**原則：所有動作都由 daemon 執行，client 只送「哪個 app、哪個動作、帶什麼參數」。** 三端因此行為一致，密鑰不出 daemon，桌面和手機不需要自己會連 IoT 裝置。

```
POST /api/apps/<id>/actions/<name>   { params }
```

| 類型 | 經過模型 | 做什麼 | 例子 |
|---|---|---|---|
| `state` | 否 | 只改資料模型（JSON Patch），存檔並推給其他開著的畫面 | 記一筆帳、勾掉一項 |
| `http` | 否 | Daemon 發一個 HTTP 請求，樣板可用 `params`、`data`、`env`。回應可以寫回資料模型的某個路徑 | Home Assistant 的 service call |
| `command` | 否 | 執行一個命令（argv，不經 shell），工作目錄是 app 的資料夾，參數從 stdin 以 JSON 傳入，stdout 的 JSON 寫回資料模型 | `bun actions/import-bills.ts`、MQTT publish |
| `tool` | 否 | 以擁有者的身分呼叫 UniQlaw 自己的 gateway 工具 | `notify`、執行一個 cron job、`send_file` |
| `mcp` | 否 | 呼叫某個 MCP server 的工具 | 見下 |
| `agent` | **是** | 把一段 prompt（樣板加參數）交給一個 session 跑一輪 | 「幫我分析這個月的支出」 |

- **`mcp` 要晚一點。** Daemon 現在沒有連使用者 MCP server 的通用 client：那些 server 是設定在 provider（例如 Claude Code）那邊的，gateway 只轉發 computer-use 的 Guard。要做 `mcp` 動作，得先在 daemon 加一份自己的 MCP server 設定和 client（§6 P4）。在那之前，IoT 用 `http` 或 `command` 就夠了。
- **`agent` 動作怎麼進 session。** 照 console 聊天框現有的路：它是一則受信任的人類訊息，回覆目標是 console 這個虛擬平台，所以回覆、即時輸出和核准提示都回到發出動作的那個畫面，不會跑去 Telegram。
  - `session: "app"`（預設）：專屬的內部 session `app:<id>`，乾淨的 context，像 `cron:<job>`。
  - `session: "<頻道 key>"`：交給某個既有的聊天 session，對話脈絡留在那裡。
  - Prompt 前面由 daemon 加一段固定的說明：這是哪個 app 的哪個動作、參數是什麼、資料模型在哪。
  - 畫面上，agent 動作的按鈕按下去後顯示進行中，回覆出現在 app 底部的一塊區域；agent 多半會用 `app_data` 直接改畫面。
  - 這一輪跑出來的工具呼叫照現有的規則表和核准流程走，沒有新的東西。
- **直接動作不進 transcript**，因為它們不是 agent 的 context。但每一次都記在 `.uniqlaw/apps/<id>/actions.jsonl`（時間、裝置、動作、結果）。動作可以標 `tell: true`，那就在 app 的 session 留一則 pending note（「擁有者在〈客廳〉按了 toggle-light」），agent 下一輪會看到，和 `notify` 現在的做法一樣。
- **「只由擁有者手動觸發」的落實：**
  - 第一層的動作只能由已配對裝置上的使用者手勢觸發。沒有對外的 webhook，agent 也沒有「幫擁有者按按鈕」的工具（它有自己的工具）。
  - 兩個例外要講明：`poll` 這類 source 會在 app 開著時自己執行它指到的動作；HTML 的 app 裡，腳本可以在載入時就呼叫 `tools/call`，host 分不出那是不是手勢。兩者都只在擁有者打開 app 之後才會發生，能做的也只限於被同意過的動作。`ui/message`（交給 agent）則一律要求真的手勢，host 在收到時向使用者確認一次。算不算符合前提，見 §7 Q8。
  - App 沒有自己的背景生命。要定時做事，用現有的 cron，cron 的 agent 用 `app_data` 更新畫面。
- **不另做 app 權限模型，但定義直接動作的那一刻要被看見。** 一個 `http` 或 `command` 動作被定義之後，按下去就不再經過模型和核准。所以關卡放在定義它的那一刻，沿用既有的機制：
  - `app_save` / `app_patch` 本來就受 §10.5 的規則表管。當一次存檔新增或改動了 `http`、`command`、`tool`、`mcp` 動作或任何 source，核准的問題裡要列出差異。預設值見 §7 Q2。
  - **不經工具的改動不能繞過它。** `apps/` 底下的檔案可以手改，agent 也可能用一般的寫檔工具去改 `app.json` 或 `actions/` 裡的腳本。這和 §10.3 說的「寫 `.uniqlaw/jobs/*.md` 會改變接下來跑什麼」是同一類事。所以 daemon **記住被同意過的那一份**：`app.json` 的 `actions`、`sources` 和 `actions/` 底下每個檔案的雜湊，存在 `state.db`。載入時對不上，這個 app 的直接動作和 source 就先停用，畫面上顯示「動作的定義被改過」和差異，由擁有者在任何一端按一次同意才恢復。畫面（`ui.json`）和資料的改動不受影響。
  - 這是一個確認，不是一套權限：沒有每個 app 的授權範圍，也沒有角色。

### 4.6 即時更新

- **新的 `RuntimeEvent`：**

  ```ts
  | { type: "app"; op: "data"; app: string; seq: number; patch: JsonPatch; at: number }
  | { type: "app"; op: "def" | "removed"; app: string; rev: number; at: number }
  | { type: "app"; op: "action"; app: string; name: string; state: "start" | "ok" | "error"; error?: string; at: number }
  ```

  走現有的 `/api/events`（SSE），所以 hub 的合流（`/api/hub/events`）、node 的 `chat` frame 轉送都能直接沿用。
- **資料更新是增量。** `data` 帶 JSON Patch 和資料的序號 `seq`（和定義的 `rev` 是兩個數字）。Client 發現序號跳號，就重抓整份（`GET /api/apps/<id>`）。這是從 AG-UI 借來的唯一一點。
- **資料來源（`sources`）** 只在有人開著這個 app 時運作：

  | 類型 | 做什麼 | 階段 |
  |---|---|---|
  | `poll` | 每 N 秒執行一個直接動作，結果寫進資料模型的某個路徑。最短 2 秒 | P1 |
  | `command` | 啟動一個長時間執行的命令，stdout 的每一行 JSON 是一個 patch。涵蓋 MQTT（`mosquitto_sub`）、任何腳本 | P3 |
  | `ws` / `sse` | Daemon 連上一個串流，用樣板把訊息轉成 patch。Home Assistant 的 `subscribe_entities` 屬於這類 | P4 |
  | agent | 不是 source：agent 或 cron job 隨時可以 `app_data` | P1 |

  Client 打開 app 時訂閱（`POST /api/apps/<id>/open`，回目前的整份資料），關掉或斷線 30 秒後退訂。Daemon 以訂閱數決定來源要不要跑。這樣「通知面板」這類情境不需要 app 有背景行程：資料是 agent 或 cron 推進來的，擁有者打開時看到的就是最新的。
- **多端同時開著** 會看到同一份資料：動作的結果以 `data` 事件推給所有訂閱者。

### 4.7 和現有的東西怎麼接

| 現有的 | Apps 怎麼用 |
|---|---|
| MCP Gateway | 新增 `app_*` 工具（§4.2）。`tool` 動作在 daemon 內直接呼叫 gateway 的工具 |
| 規則表、核准（§10.5、§10.4） | `app_save` 是一個普通的工具呼叫。`agent` 動作跑出來的呼叫照常走 |
| Console 虛擬平台（§17 M2） | `agent` 動作的訊息、回覆、核准提示都走它 |
| Transcript | `agent` 動作是 session 裡的一輪，prompt 的 `msgs` meta 記上 `app:<id>` 和動作名。直接動作不進 transcript |
| RuntimeEvent / SSE | 新的 `app` 事件 |
| Bus | 不變。App 的 session（`app:<id>`）是普通的內部 session，`agents_list` 看得到，可以 `agent_ask` 別人 |
| Hub（§21） | App 屬於一個 instance。API 走既有的 `/i/<instanceId>/api/apps/*` proxy，事件走合流 |
| 電腦節點的 link（§18） | 桌面 app 是 node 的 client，所以要新的 link op：`apps.list`、`apps.get`、`apps.open`、`apps.close`、`apps.action`，以及轉送 `app` 事件。和 `chat.*` 一樣，在 Disconnect 時仍可用（Disconnect 擋的是主 agent 在這台電腦上動作，不是擁有者用自己的東西） |
| 手機（§22） | 走 console 的 API 和裝置 token，不需要新的配對 |
| `send_file`、console 的檔案（§18.9） | App 要給擁有者一個檔案時，沿用 `chat-file:<id>` 和 `/api/files/<id>` |
| 狀態儲存（§11） | 定義和資料在 `<projectDir>/apps/`；動作紀錄在 `.uniqlaw/apps/`；訂閱只在記憶體 |

新的 HTTP 路由：

```
GET    /api/apps                       清單
GET    /api/apps/<id>                  manifest + UI（或 HTML）+ 資料
POST   /api/apps/<id>/open | close     訂閱、退訂
POST   /api/apps/<id>/actions/<name>   執行動作
GET    /api/apps/<id>/history          版本清單
POST   /api/apps/<id>/rollback         回滾
POST   /api/apps/<id>/approve          同意被改過的動作定義（§4.5）
GET    /api/apps/<id>/view/<ticket>/…  HTML app 的檔案，沙箱 CSP（§4.4）
PUT    /api/apps/<id>/pin              釘選、排序
```

### 4.8 通用性檢查

| 情境 | 層 | 資料從哪來 | 直接動作 | Agent 動作 | 即時更新 |
|---|---|---|---|---|---|
| 家裡的 IoT 遙控 | 宣告式（Switch、Slider、Stat） | Home Assistant | `http`：service call | 「切到電影模式」 | `poll`，之後 `ws` |
| 帳單 | 宣告式（Table、Stat、Chart） | `data.json`；cron 的 agent 每天從信箱整理進來 | `state`：標記已繳 | 「這張為什麼比上個月貴？」 | agent 的 `app_data` |
| 健康紀錄 | 宣告式（表單、Chart） | `data.json` | `state`：記一筆 | 「整理這週的趨勢」 | 不需要 |
| 影音書庫 | 宣告式（List、Image、TextField） | app 資料夾裡的索引檔 | `command`：搜尋、標記看過 | 「推薦下一本」 | 不需要 |
| 儀表板（伺服器、下載進度） | 宣告式（Stat、Progress、Chart） | 腳本 | — | 「這台為什麼負載高？」 | `command` source |
| 表單（報帳、請假） | 宣告式 | 使用者輸入 | — | 送出：agent 去填系統 | 不需要 |
| 遙控器（電視、worker、cron job） | 宣告式（Button 格） | — | `http`、`tool`（執行 cron job） | — | 不需要 |
| 通知面板 | 宣告式（List、Badge） | agent 和 cron 推進來 | `state`：已讀 | 「幫我回這封」 | agent 的 `app_data` |
| 地圖、自訂視覺化、小遊戲 | **HTML** | 任意 | `tools/call` | `ui/message` | 橋上的通知 |

九個情境裡八個落在第一層，都不需要為情境加新的機制。

## 5. 三端的 UX

### 5.1 共同的畫面

- **清單**：一格一個 app（圖示、名稱、一行狀態）。釘選的在前。長按或右鍵：釘選、版本紀錄、回滾、刪除。
- **App 畫面**：標題列（名稱、重新整理、「⋯」）加內容。底部有一個可收合的區域，顯示 agent 動作的回覆和核准提示。
- **「跟 agent 說要改什麼」**：每個 app 的「⋯」裡有一個輸入框，送出的訊息進 app 的 session，並帶上「這是關於 app `<id>`」。擁有者不用回到聊天找當初做這個 app 的對話。
- **空的狀態**：說明「還沒有 app。在聊天裡請 agent 幫你做一個」，加幾個可以直接送出的範例。

### 5.2 Web console

- 頁籤列新增 **Apps**，放在 Sessions 之後第二個（現在的順序是 Sessions、Graph、Office、Jobs…）。
- `#apps` 是清單，`#apps/<id>` 是 app 畫面。在 hub 上跟著右上角選的 instance。
- `?embed=page#apps/<id>` 是沒有 console 標頭的版本，給手機的 P1 用。
- 寬螢幕時，agent 的回覆區在右側成一欄。

### 5.3 桌面

- 現在的視窗左欄是「每個主 agent 一個聊天」。在左欄頂端加一個切換：**聊天｜Apps**。Apps 模式下左欄是目前這個主 agent 的 app 清單，右邊是 app 畫面。
- 釘選的 app 出現在 tray 選單裡，點了開視窗到那個 app。
- HTML 的 app 顯示說明和「在瀏覽器開啟」（§4.4）。
- 實作上：`view.ts` 把 A2UI 的清單轉成視窗要的形狀，`uniqlaw-window` 只負責畫，和聊天現在的分工一樣。

### 5.4 手機

- 現在是一個 stack，首頁是聊天清單。改成**底部兩個分頁：聊天｜Apps**，設定維持在右上角，「Agents 的桌面」維持在首頁的入口。
- P1：Apps 分頁是原生的清單，打開 app 時用 WebView 顯示 console 的 `?embed=page#apps/<id>`。這是 repo 自己走過的路：桌面畫面在 #43 先用 console 的頁面，#44 再改成原生。
- P2：第一層的 app 改用原生元件畫；HTML 的 app 留在 WebView。
- 之後：把釘選的 app 做成 Android 的主畫面捷徑。

## 6. 分階段落地

| 階段 | 內容 | 做完之後能用什麼 |
|---|---|---|
| **P0 spike** | 三個都是這份設計還沒被證實的地方。(1) Slint 畫動態的樹：攤平 vs `slint-interpreter`，看執行檔大小、和 patch 過的 `i-slint-core` 是否相容、輸入元件能不能用。(2) 共用模組驗證 A2UI v1.0 的 schema，不 import 套件。(3) §4.4 的隔離：帶 ticket 的路由加 CSP `sandbox`，在 iframe 和 RN WebView 裡各確認讀不到 cookie、打不了 API、資源檔載得到，並各接一次 MCP Apps 的橋，用官方 `App` 類別寫的範例 app 測 | 三個答案，寫進這份文件 |
| **P1 核心 + web** | `apps` 的儲存、`app_*` 工具、skill、HTTP 路由、`app` 事件；動作 `state`、`http`、`agent`、`tool`；`poll` source；console 的 Apps 頁籤和第一層 renderer；手機的 Apps 分頁（WebView） | Web 和手機可以用宣告式的 app，IoT 可以用 HTTP 控制 |
| **P2 原生** | 手機的原生 renderer；桌面的 link op、`view.ts` 和 Slint renderer、tray 的釘選 | 三端都是原生的第一層 |
| **P3 HTML 與腳本** | 第二層：web 的 iframe、手機的 WebView、桌面的「在瀏覽器開啟」；`command` 動作和 `command` source | 任意的 UI；MQTT 之類的串流 |
| **P4 延伸** | Daemon 自己的 MCP client 和 `mcp` 動作；`ws` / `sse` source；把外部 MCP server 的 `ui://` app 列進 Apps 頁籤；`Html` 元件；Android 捷徑 | 接上既有的 MCP 生態 |

每個階段的測試照 repo 的慣例：core 和 daemon 用假的 provider 和假的 HTTP 端點；renderer 用共用模組的單元測試加各端自己的測試（console 的元件測試、`apps/mobile/test`、桌面的 `gui-test.sh`）；不打真的 IoT 裝置。

## 7. 待 Hans 決定

1. **第一層的標準。** 推薦 A2UI v1.0 加自己的 catalog。替代方案是 json-render（手機有官方原生 renderer，但還在 0.x，而且桌面一樣要自己寫）。同意用 A2UI 嗎？
2. **定義直接動作時要不要問。** `app_save` 新增或改動 `http` / `command` / `tool` 動作時，預設是 (a) 一律問擁有者一次並列出差異，(b) 照該 profile 的規則表，可能自動放行，(c) 不問。推薦 (a)，因為之後按下去就不再有任何關卡。
3. **桌面的 HTML app。** (a) 只給「在瀏覽器開啟」（推薦，符合 §18.6d 不用 webview 的決定）；(b) 等 Slint 的 Servo webview 成熟再說；(c) 另開一個 `wry` 視窗（不支援 Wayland，未驗證）。
4. **Agent 動作預設交給誰。** 專屬的 `app:<id>` session（乾淨、便宜、但不知道聊天裡講過什麼），還是做這個 app 的那個聊天 session（有脈絡，但會把 app 的操作混進聊天的 context）。推薦預設專屬 session，manifest 可以改。
5. **Agent 動作算不算受信任的人類輸入。** 按鈕是擁有者按的，但帶出去的參數可能來自資料模型裡的外部內容（例如通知面板裡一封信的主旨）。推薦：動作本身算人類訊息，但從資料模型帶出的值在 prompt 裡標成資料，並照現有的 taint 規則處理（§10.4）。要這樣做，還是整則都當成人類訊息？
6. **Hub 上的呈現。** App 屬於一個 instance。Apps 頁籤是跟著右上角選的 instance（和其他頁一致，推薦），還是把所有 instance 的 app 合在一張清單裡？
7. **App 放哪裡。** 推薦 `<projectDir>/apps/`（和 `memory/` 同層，可以手改、可以進 git）。另一個選擇是 `.uniqlaw/apps/`（當成 daemon 的狀態）。
8. **「手動觸發」的邊界。** 兩件事不是嚴格的手勢：`poll` 這類 source 在 app 開著時自己執行動作；HTML app 的腳本可以在載入時呼叫直接動作（§4.5）。這份設計把「打開 app」當成擁有者的觸發，並把它們限制在同意過的動作裡。這樣可以嗎，還是 source 只能指到標成唯讀的動作？另外，要不要允許 agent 在 app 有新東西時發通知（例如通知面板的未讀數）？推薦沿用現有的 `notify`，不為 app 另做通知。
9. **BRICKS 的角色。** 這份設計沒有把 BRICKS 當成內嵌的標準，因為查到的資料裡它沒有 web runtime，也沒有可以嵌進別的 app 的 renderer（都未驗證，你比公開文件清楚）。如果 Foundation 能嵌進 React Native 或有 web 版，值得重新評估；另一個方向是反過來，讓 UniQlaw 的 app 能推到 BRICKS 的裝置上當一種顯示端。要往哪一邊想？
10. **Catalog 第一版的範圍。** §4.3 新增的七個元件（Switch、Stat、Progress、Badge、Table、Chart、Markdown）夠不夠，還是有你已經想到、第一版就要的？
11. **P1 手機先用 WebView 可以嗎。** 這樣 P1 做完手機就能用，但在 P2 之前不是原生的畫面。

## 8. 沒查到或沒驗證的

- 影片裡的插件體系是哪個產品、UI 怎麼做（只有二手資料）。
- BRICKS 的授權、web runtime、可嵌入性。
- `a2ui-slint` 是否符合最終的 A2UI v1.0。
- Slint 能不能遞迴地實例化元件（設計假設不能，所以才有攤平和 interpreter 兩條路；P0 會確認）。
- `wry` 子視窗在 Wayland 的支援（來自文件摘要）。
- §4.4 的隔離做法（CSP `sandbox` 給 opaque origin、`srcdoc` 繼承外層 CSP、opaque origin 的請求不帶 `SameSite=Strict` 的 cookie）是照瀏覽器規格的理解寫的，這次沒有實測，也沒有附來源；P0 (3) 會測。
- MCP Apps draft 的最後約五分之一沒有讀完；draft 本身還會變。
- AG-UI 的 Rust、Kotlin、Dart 社群 SDK 的成熟度（結論不依賴它們）。
- Adaptive Cards 目前的 schema 版本。
