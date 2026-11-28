// settings `env` / `profiles.<name>.env` reach pi's bash tool (pi runs in-process: its built-in bash sees only the daemon's env).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLogger, DEFAULT_PERMISSIONS } from "@uniqlaw/core";
import { EventCollector } from "@uniqlaw/testkit";
import { PiProvider } from "../src/provider.ts";
import { createFauxBrain } from "./faux-brain.ts";

const dir = mkdtempSync(join(tmpdir(), "uq-pi-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("session env is visible to the bash tool", async () => {
  delete process.env.UQ_PI_ENV_TEST;
  const faux = createFauxBrain();
  const provider = new PiProvider({ allowModelNetwork: false },
    { log: createLogger({ level: "error" }), stateDir: join(dir, "state"), configureRuntime: (rt) => rt.registerNativeProvider(faux.provider) });
  const out = join(dir, "out.txt");
  const sess = await provider.open({
    sessionId: "env", cwd: dir, instanceId: "t", env: { UQ_PI_ENV_TEST: "from-profile" }, systemPrompt: { fragments: [] },
    profile: { name: "p", provider: "pi", model: "faux/faux-a", permissions: { ...DEFAULT_PERMISSIONS, level: "unrestricted" }, options: {} },
  });
  try {
    const ev = new EventCollector(sess);
    await sess.send({ text: `Use the Bash tool to run exactly: printf %s "$UQ_PI_ENV_TEST" > ${out}\nThen reply DONE.`, attachments: [] });
    await ev.turnEnd(30_000);
    expect(readFileSync(out, "utf8")).toBe("from-profile");
  } finally { await sess.close(); }
}, 60_000);
