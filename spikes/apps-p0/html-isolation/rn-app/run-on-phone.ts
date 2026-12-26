// Runs the probe app on one Android phone and prints what it found.
//   ANDROID_SERIAL=<serial> bun run-on-phone.ts [path/to/app-release.apk]
// The phone reaches the three servers on this computer through `adb reverse`; nothing on the phone is changed
// but the install of me.hans00.uniqlaw.spike, which is removed at the end with the three reverse ports.
import { join } from "node:path";
import { start, type Hit } from "../server.ts";

const serial = process.env.ANDROID_SERIAL;
if (!serial) throw new Error("set ANDROID_SERIAL to the phone to use");
const PACKAGE = "me.hans00.uniqlaw.spike", PORTS = [18741, 18742, 18743];
const apk = process.argv[2] ?? join(import.meta.dir, "android/app/build/outputs/apk/release/app-release.apk");
const adb = async (...args: string[]): Promise<string> => {
  const p = Bun.spawn(["adb", "-s", serial, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`adb ${args.join(" ")}: ${err || out}`);
  return out.trim();
};

const server = await start(join(import.meta.dir, "../apps"), { main: PORTS[0], external: PORTS[1] });
const stages: { stage: string; from: number; report?: Record<string, unknown>; hits?: Hit[] }[] = [];
let finished: () => void;
const done = new Promise<void>((r) => { finished = r; });
const collector = Bun.serve({
  port: PORTS[2], hostname: "127.0.0.1",
  async fetch(req) {
    const path = new URL(req.url).pathname, body = await req.json().catch(() => ({})) as Record<string, unknown>;
    if (path === "/stage") stages.push({ stage: String(body.stage), from: server.hits.length });
    if (path === "/report") { const s = stages.findLast((x) => x.stage === body.stage); if (s) { s.report = body; s.hits = server.hits.slice(s.from); } }
    if (path === "/done") finished();
    return new Response("ok");
  },
});

let installed = false;
try {
  console.error(`phone: ${await adb("shell", "getprop", "ro.product.model")}, Android ${await adb("shell", "getprop", "ro.build.version.release")}`);
  console.error((await adb("shell", "dumpsys", "webviewupdate")).split("\n").find((l) => l.includes("Current WebView package"))?.trim());
  for (const p of PORTS) await adb("reverse", `tcp:${p}`, `tcp:${p}`);
  if ((await adb("shell", "pm", "list", "packages", PACKAGE)).split("\n").some((l) => l.trim() === `package:${PACKAGE}`)) throw new Error(`${PACKAGE} is already on the phone: not mine to replace`);
  await adb("install", apk);
  installed = true;
  await adb("shell", "am", "start", "-n", `${PACKAGE}/.MainActivity`);
  const timedOut = await Promise.race([done.then(() => false), Bun.sleep(240_000).then(() => true)]);
  if (timedOut) console.error("the app did not finish in 4 minutes (is the phone unlocked?)");
  console.log(JSON.stringify({ stages, actions: server.actions, messages: server.messages }, null, 1));
} finally {
  if (installed) await adb("uninstall", PACKAGE).catch((e) => console.error(String(e)));
  for (const p of PORTS) await adb("reverse", "--remove", `tcp:${p}`).catch(() => undefined);
  server.stop();
  void collector.stop(true);
}
