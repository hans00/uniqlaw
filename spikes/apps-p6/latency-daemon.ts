// A throwaway daemon and a hub for the P6 spike: one app with a button whose state action changes the data.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const W = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const HERE = process.env.SPIKE_DIR ?? "/tmp/uniqlaw-p6-spike";
process.env.XDG_STATE_HOME = join(HERE, "xdg"); mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
const { startDaemon, startHubServer } = await import(`${W}/packages/daemon/src/index.ts`);
const { AppStore } = await import(`${W}/packages/apps/src/index.ts`);
const { silentLogger } = await import(`${W}/packages/core/src/index.ts`);
const dir = join(HERE, "proj"), HOST = process.env.HOST ?? "127.0.0.1";
mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
  profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, web: { port: Number(process.env.PORT ?? 0), host: HOST },
  plugins: { fake: { module: `${W}/packages/daemon/test/fixtures/fake-provider.ts` } },
}));
const d = await startDaemon(dir, {});
const store = new AppStore({ projectDir: dir });
const r = store.save("tap", { manifest: { name: "Tap", actions: { hit: { type: "state", patch: [{ op: "add", path: "/last", value: "{{now}}" }] } } },
  ui: [{ id: "root", component: "Column", children: ["t", "b"] }, { id: "t", component: "Text", text: { "@path": "/last" } }, { id: "b", component: "Button", child: "bl", variant: "primary", action: { event: { name: "hit" } } }, { id: "bl", component: "Text", text: "Hit" }] as never,
  data: { last: "-" } });
if (r.warnings?.length) console.log("WARN", JSON.stringify(r.warnings));
const hub = await startHubServer({ port: Number(process.env.HUBPORT ?? 0), host: HOST, version: "spike", log: silentLogger });
console.log(`READY daemon http://${HOST}:${d.webPort} hub ${hub.url} pid=${process.pid}`);
