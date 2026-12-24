// The desktop app's languages, for the text this side produces (the window's own labels are in the Slint window).
// Gettext style like the console: the English text is the key, so a missing translation shows English; `{name}`
// placeholders are filled from `vars`. Translators are passed around (no global language), so pure functions stay
// testable whatever the machine's locale is.

export const LANGS = ["en", "zh-TW", "zh-CN", "ja"] as const;
export type Lang = (typeof LANGS)[number];
export type LangSetting = "system" | Lang;
export type T = (text: string, vars?: Record<string, string | number>) => string;

type Env = Record<string, string | undefined>;

/** The desktop's language: the first of LC_ALL, LC_MESSAGES, LANG, LANGUAGE that names one (C / POSIX don't). */
export function systemLang(env: Env = process.env): Lang {
  for (const v of [env.LC_ALL, env.LC_MESSAGES, env.LANG, env.LANGUAGE?.split(":")[0]]) {
    const s = (v ?? "").toLowerCase();
    if (!s || s === "c" || s.startsWith("c.") || s === "posix") continue;
    if (s.startsWith("zh")) return /^zh[_-](tw|hk|mo)|hant/.test(s) ? "zh-TW" : "zh-CN";
    if (s.startsWith("ja")) return "ja";
    return "en";
  }
  return "en";
}

export const isLang = (v: unknown): v is Lang => LANGS.includes(v as Lang);
export const resolveLang = (setting: LangSetting, system: Lang): Lang => (setting === "system" ? system : setting);

/** fontconfig's name for the language (`sans-serif:lang=…`). */
export const fcLang = (l: Lang) => l.toLowerCase();

export function tr(lang: Lang): T {
  return (text, vars) => {
    const s = DICTS[lang][text] ?? text;
    return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
  };
}

export const EN: T = tr("en");

const zhTW: Record<string, string> = {
  "You": "你",
  "You: {text}": "你：{text}",
  "Today": "今天",
  "Yesterday": "昨天",
  "online": "線上",
  "1 worker": "1 個 worker",
  "{n} workers": "{n} 個 worker",
  "reconnecting…": "重新連線中…",
  "access revoked": "已收回權限",
  "not running": "未執行",
  "UniQlaw isn't running on this computer: {error}": "這台電腦上的 UniQlaw 沒有在執行：{error}",
  "held by {name}": "{name} 使用中",
  "Used {n} tools": "用了 {n} 個工具",
  "Stopped.": "已停止。",
  "The turn failed.": "這一輪失敗了。",
  "Not running": "未執行",
  "Not paired": "尚未配對",
  "Starting…": "啟動中…",
  "Reconnecting…": "重新連線中…",
  "Connected": "已連線",
  "Disconnected": "已中斷連線",
  "Settings not saved: {error}": "設定沒有存起來：{error}",
  "At most {n} files per message.": "每則訊息最多 {n} 個檔案。",
  "Coding agents: {list}": "Coding agent：{list}",
  "No claude or codex found. Install one, then restart UniQlaw.": "找不到 claude 或 codex。裝好其中一個後，再重新啟動 UniQlaw。",
  "1 approval waiting": "1 個待核准",
  "{n} approvals waiting": "{n} 個待核准",
  "Connect": "連線",
  "Disconnect": "中斷連線",
  "Stop computer use": "停止電腦操作",
  "Resume computer use": "恢復電腦操作",
  "Stop all": "全部停止",
  "Stop all (1 worker)": "全部停止（1 個 worker）",
  "Stop all ({n} workers)": "全部停止（{n} 個 worker）",
  "Open window": "開啟視窗",
  "Quit": "結束",
  "Send files": "傳送檔案",
  "Couldn't download {name}: {error}": "無法下載 {name}：{error}",
  "Desktop of worker {name}": "worker {name} 的桌面",
  "The agent's desktop": "Agent 的桌面",
  "{name} on this computer": "{name}（這台電腦上）",
  "You operate it": "由你操作中",
  "{name} operates it": "{name} 操作中",
  "Running": "執行中",
  "The connection to the desktop ended.": "與桌面的連線已結束。",
  "The main agent's UniQlaw is too old to show its desktop here.": "主 Agent 那邊的 UniQlaw 版本太舊，無法在這裡顯示它的桌面。",
  "Not shown to this computer. On the main agent's side, set computers.desktop.fromComputers to true.": "尚未開放給這台電腦。請在主 Agent 那邊把 computers.desktop.fromComputers 設為 true。",
};

const zhCN: Record<string, string> = {
  "You": "你",
  "You: {text}": "你：{text}",
  "Today": "今天",
  "Yesterday": "昨天",
  "online": "在线",
  "1 worker": "1 个 worker",
  "{n} workers": "{n} 个 worker",
  "reconnecting…": "正在重连…",
  "access revoked": "已撤销权限",
  "not running": "未运行",
  "UniQlaw isn't running on this computer: {error}": "这台电脑上的 UniQlaw 没有运行：{error}",
  "held by {name}": "{name} 正在使用",
  "Used {n} tools": "用了 {n} 个工具",
  "Stopped.": "已停止。",
  "The turn failed.": "这一轮失败了。",
  "Not running": "未运行",
  "Not paired": "未配对",
  "Starting…": "正在启动…",
  "Reconnecting…": "正在重连…",
  "Connected": "已连接",
  "Disconnected": "已断开",
  "Settings not saved: {error}": "设置未保存：{error}",
  "At most {n} files per message.": "每条消息最多 {n} 个文件。",
  "Coding agents: {list}": "Coding agent：{list}",
  "No claude or codex found. Install one, then restart UniQlaw.": "没有找到 claude 或 codex。安装其中一个后，再重启 UniQlaw。",
  "1 approval waiting": "1 个待批准",
  "{n} approvals waiting": "{n} 个待批准",
  "Connect": "连接",
  "Disconnect": "断开",
  "Stop computer use": "停止电脑操作",
  "Resume computer use": "恢复电脑操作",
  "Stop all": "全部停止",
  "Stop all (1 worker)": "全部停止（1 个 worker）",
  "Stop all ({n} workers)": "全部停止（{n} 个 worker）",
  "Open window": "打开窗口",
  "Quit": "退出",
  "Send files": "发送文件",
  "Couldn't download {name}: {error}": "无法下载 {name}：{error}",
  "Desktop of worker {name}": "worker {name} 的桌面",
  "The agent's desktop": "Agent 的桌面",
  "{name} on this computer": "{name}（这台电脑上）",
  "You operate it": "由你操作中",
  "{name} operates it": "{name} 操作中",
  "Running": "运行中",
  "The connection to the desktop ended.": "与桌面的连接已结束。",
  "The main agent's UniQlaw is too old to show its desktop here.": "主 Agent 那边的 UniQlaw 版本太旧，无法在这里显示它的桌面。",
  "Not shown to this computer. On the main agent's side, set computers.desktop.fromComputers to true.": "尚未开放给这台电脑。请在主 Agent 那边把 computers.desktop.fromComputers 设为 true。",
};

const ja: Record<string, string> = {
  "You": "あなた",
  "You: {text}": "あなた：{text}",
  "Today": "今日",
  "Yesterday": "昨日",
  "online": "オンライン",
  "1 worker": "ワーカー 1 件",
  "{n} workers": "ワーカー {n} 件",
  "reconnecting…": "再接続中…",
  "access revoked": "アクセス取り消し済み",
  "not running": "停止中",
  "UniQlaw isn't running on this computer: {error}": "このコンピューターで UniQlaw が動いていません：{error}",
  "held by {name}": "{name} が使用中",
  "Used {n} tools": "ツールを {n} 回使用",
  "Stopped.": "停止しました。",
  "The turn failed.": "このターンは失敗しました。",
  "Not running": "停止中",
  "Not paired": "未ペアリング",
  "Starting…": "起動中…",
  "Reconnecting…": "再接続中…",
  "Connected": "接続済み",
  "Disconnected": "切断済み",
  "Settings not saved: {error}": "設定を保存できませんでした：{error}",
  "At most {n} files per message.": "1 メッセージにつきファイルは {n} 個までです。",
  "Coding agents: {list}": "コーディングエージェント：{list}",
  "No claude or codex found. Install one, then restart UniQlaw.": "claude も codex も見つかりません。どちらかをインストールしてから UniQlaw を再起動してください。",
  "1 approval waiting": "承認待ち 1 件",
  "{n} approvals waiting": "承認待ち {n} 件",
  "Connect": "接続",
  "Disconnect": "切断",
  "Stop computer use": "コンピューター操作を停止",
  "Resume computer use": "コンピューター操作を再開",
  "Stop all": "すべて停止",
  "Stop all (1 worker)": "すべて停止（ワーカー 1 件）",
  "Stop all ({n} workers)": "すべて停止（ワーカー {n} 件）",
  "Open window": "ウィンドウを開く",
  "Quit": "終了",
  "Send files": "ファイルを送信",
  "Couldn't download {name}: {error}": "{name} をダウンロードできませんでした：{error}",
  "Desktop of worker {name}": "ワーカー {name} のデスクトップ",
  "The agent's desktop": "エージェントのデスクトップ",
  "{name} on this computer": "{name}（このコンピューター）",
  "You operate it": "あなたが操作中",
  "{name} operates it": "{name} が操作中",
  "Running": "実行中",
  "The connection to the desktop ended.": "デスクトップとの接続が終了しました。",
  "The main agent's UniQlaw is too old to show its desktop here.": "メインエージェント側の UniQlaw が古いため、ここにデスクトップを表示できません。",
  "Not shown to this computer. On the main agent's side, set computers.desktop.fromComputers to true.": "このコンピューターには公開されていません。メインエージェント側で computers.desktop.fromComputers を true にしてください。",
};

const DICTS: Record<Lang, Record<string, string>> = { en: {}, "zh-TW": zhTW, "zh-CN": zhCN, ja };

/** Keys of every dictionary, for the test that none is missing a key the others have. */
export const dictionaries = (): Record<Exclude<Lang, "en">, Record<string, string>> => ({ "zh-TW": zhTW, "zh-CN": zhCN, ja });
