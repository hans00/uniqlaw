// send_file: default target = the caller's chat, explicit targets, kind from extension,
// allowed directories, size limit and the "sent on your behalf" echo.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, ChannelManager, StateStore, TranscriptStore, dirScopePrompt, kindFromName, parseSettings, silentLogger, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider } from "./fakes.ts";

let dir: string;
let outside: string;
let store: StateStore;
let mgr: ChannelManager;
let platform: FakePlatform;
let transcript: TranscriptStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "uq-sf-"));
  // a directory that is neither the project, the temp dir nor a configured root
  outside = mkdtempSync(join(process.env.HOME ?? "/", ".uq-sf-outside-"));
  store = new StateStore(join(dir, "state.db"));
  const s = parseSettings({ profiles: { main: { provider: "fake" } }, files: { maxMB: 0.001 } });
  platform = new FakePlatform();
  transcript = new TranscriptStore(store);
  const prof: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  mgr = new ChannelManager({
    log: silentLogger, settings: s, store, transcript, projectDir: join(dir, "proj"), instanceId: "test", attachmentsDir: join(dir, "att"),
    providers: new Map([["fake", new FakeProvider(() => {}, CAPS)]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", prof]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
  });
  mkdirSync(join(dir, "proj"));
  writeFileSync(join(dir, "proj", "chart.png"), "png");
});
afterEach(async () => {
  await mgr.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("defaults to the caller's own chat; relative paths resolve against its cwd; kind from extension", async () => {
  const r = await mgr.sendFile("tg:100", { path: "chart.png", caption: "hi" });
  expect(r).toEqual({ target: "tg:100", file: "chart.png" });
  expect(platform.files[0]).toMatchObject({ target: { platform: "tg", chatId: "100" }, file: { name: "chart.png", kind: "image", caption: "hi" } });
  expect(store.countPending("tg:100")).toBe(0); // own chat: no echo
});

test("another chat gets it with an echo for its session; internal sessions must pass a target", async () => {
  await mgr.sendFile("heartbeat", { path: join(dir, "proj", "chart.png"), target: "tg:200", kind: "file", name: "report.png" });
  expect(platform.files[0]!.file).toMatchObject({ name: "report.png", kind: "file" });
  expect(JSON.parse(store.drainPending("tg:200")[0]!.payload).text).toBe("[file: report.png]");
  await expect(mgr.sendFile("heartbeat", { path: "chart.png" })).rejects.toThrow("pass target");
});

test("files outside the allowed directories, missing files and oversized files are refused", async () => {
  writeFileSync(join(outside, "secret.txt"), "x");
  await expect(mgr.sendFile("tg:100", { path: join(outside, "secret.txt") })).rejects.toThrow("outside the directories");
  await expect(mgr.sendFile("tg:100", { path: "nope.png" })).rejects.toThrow("file not found");
  writeFileSync(join(dir, "proj", "big.bin"), "x".repeat(5000));
  await expect(mgr.sendFile("tg:100", { path: "big.bin" })).rejects.toThrow("files.maxMB");
  const tmp = join(tmpdir(), `uq-sf-${process.pid}.ogg`);
  writeFileSync(tmp, "ogg");
  await mgr.sendFile("tg:100", { path: tmp });
  expect(platform.files[0]!.file.kind).toBe("voice");
  rmSync(tmp);
  expect(platform.files).toHaveLength(1);
});

test("kindFromName", () => {
  expect(["a.JPG", "b.opus", "c.mp3", "d.mov", "e.pdf"].map(kindFromName)).toEqual(["image", "voice", "audio", "video", "file"]);
});

test("to an agent: a copy in its inbox, told at its next turn; the result names the path; unknown agents are refused", async () => {
  store.upsertSession({ channelKey: "worker:fix", profile: "main", provider: "fake", providerSessionId: null, multiparty: false, createdAt: 1, lastActivityAt: 1, lastTarget: null, adapterState: null });
  const r = await mgr.sendFile("tg:100", { path: "chart.png", target: "worker:fix", name: "../../evil.png", caption: "the chart" });
  expect(r.target).toBe("worker:fix");
  expect(r.file).toBe("evil.png");
  expect(r.path!.startsWith(join(dir, "att", "agent", "worker_fix") + "/")).toBe(true);
  expect(readFileSync(r.path!, "utf8")).toBe("png");
  const note = JSON.parse(store.drainPending("worker:fix")[0]!.payload);
  expect(note).toEqual({ label: "file from tg:100", text: `image "evil.png" (sent with send_file) is at ${r.path} — the chart` });
  expect(platform.files).toHaveLength(0);
  expect(mgr.isAgentTarget("tg:200")).toBe(false);
  expect(mgr.isAgentTarget("computer:desk")).toBe(false);
  await expect(mgr.sendFile("tg:100", { path: "chart.png", target: "worker:nobody" })).rejects.toThrow("cannot resolve target");
  // A chat's session (not its chat): agent:<key>, e.g. a worker sending to the chat session that started it.
  store.upsertSession({ channelKey: "tg:200", profile: "main", provider: "fake", providerSessionId: null, multiparty: false, createdAt: 1, lastActivityAt: 1, lastTarget: null, adapterState: null });
  const s = await mgr.sendFile("worker:fix", { path: join(dir, "proj", "chart.png"), target: "agent:tg:200" });
  expect([s.target, s.path!.startsWith(join(dir, "att", "agent", "tg_200") + "/"), platform.files.length]).toEqual(["tg:200", true, 0]);
  await expect(mgr.sendFile("worker:fix", { path: join(dir, "proj", "chart.png"), target: "agent:tg:999" })).rejects.toThrow("unknown agent");
});

test("a long name in a multibyte script is kept under the file system's 255 bytes, with its extension", async () => {
  const long = `${"報".repeat(80)}.txt`; // 244 bytes: a valid name, too long once prefixed
  writeFileSync(join(dir, "proj", long), "x");
  store.upsertSession({ channelKey: "worker:fix", profile: "main", provider: "fake", providerSessionId: null, multiparty: false, createdAt: 1, lastActivityAt: 1, lastTarget: null, adapterState: null });
  const r = await mgr.sendFile("tg:100", { path: long, target: "worker:fix" });
  expect([Buffer.byteLength(r.file) <= 220, r.file.endsWith(".txt"), readFileSync(r.path!, "utf8")]).toEqual([true, true, "x"]);
});

test("a scoped session may read its inbox: the dir-scope prompt names it as the one exception", () => {
  expect(dirScopePrompt("/w/p")).not.toContain("exception");
  expect(dirScopePrompt("/w/p", "/m/.uniqlaw/attachments/agent/worker_fix")).toContain("files other agents send you (send_file) are kept in /m/.uniqlaw/attachments/agent/worker_fix");
});

/** A paired computer as the manager sees it; `sent`: files handed to its workers. */
function computer(name: string, sent: unknown[] = []) {
  return { name, online: () => true, access: () => "connected", workers: () => [], offers: () => ({ profiles: [], roots: [] }),
    sendFile: async (o: unknown) => { sent.push(o); return { path: "/there/inbox/x" }; } } as never;
}

test("to a computer's worker: over the link (the computer keeps it), the result names its path there", async () => {
  const sent: unknown[] = [];
  mgr.addComputer(computer("desk", sent));
  const r = await mgr.sendFile("tg:100", { path: "chart.png", target: "worker:fix@desk" });
  expect(r).toEqual({ target: "worker:fix@desk", file: "chart.png", path: "/there/inbox/x" });
  expect(sent).toEqual([{ worker: "fix", from: "tg:100", path: join(dir, "proj", "chart.png"), name: "chart.png", kind: "image" }]);
});

test("into a console chat: kept to be downloaded by id, a row in the chat's transcript, an echo for its session", async () => {
  mgr.addComputer(computer("desk"));
  const r = await mgr.sendFile("tg:100", { path: "chart.png", target: "computer:desk", caption: "here" });
  expect(r).toEqual({ target: "computer:desk", file: "chart.png" });
  const row = transcript.list("computer:desk").at(-1)!;
  expect(row).toMatchObject({ kind: "system", text: "📎 chart.png — here", meta: { file: { name: "chart.png", kind: "image", size: 3 }, caption: "here" } });
  const id = (row.meta as { file: { id: string } }).file.id;
  const f = mgr.chatFile(id)!;
  expect(f).toMatchObject({ id, chat: "computer:desk", name: "chart.png", size: 3 });
  expect(existsSync(f.path) && f.path.startsWith(join(dir, "att", "console", "computer_desk") + "/")).toBe(true);
  expect(mgr.chatFile("../x")).toBeUndefined();
  expect(JSON.parse(store.drainPending("computer:desk")[0]!.payload).text).toBe("[image: chart.png] here");
});
