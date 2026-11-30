// Web console assets (docs §17). The app under ./app is bundled by Bun on first request and kept in memory,
// so UniQlaw still runs from source with no build step. UNIQLAW_CONSOLE_DEV=1 rebuilds on every page load
// and skips minification.
import { join } from "node:path";

export interface ConsoleAsset { body: Uint8Array<ArrayBuffer>; type: string; /** Content-hashed name: cache forever. */ immutable: boolean }

const ENTRY = join(import.meta.dir, "app", "index.html");
let cache: Promise<Map<string, ConsoleAsset>> | undefined;

/** URL path ("/", "/chunk-….js") → asset. */
export function consoleAssets(): Promise<Map<string, ConsoleAsset>> {
  if (process.env.UNIQLAW_CONSOLE_DEV) return build(true);
  return (cache ??= build(false).catch((e) => { cache = undefined; throw e; }));
}

async function build(dev: boolean): Promise<Map<string, ConsoleAsset>> {
  const r = await Bun.build({ entrypoints: [ENTRY], target: "browser", minify: !dev, sourcemap: dev ? "inline" : "none",
    define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") } });
  if (!r.success) throw new AggregateError(r.logs, `console build failed: ${r.logs.map(String).join("\n")}`);
  const out = new Map<string, ConsoleAsset>();
  for (const o of r.outputs) {
    const name = o.path.replace(/^\.\//, "");
    const html = name.endsWith(".html");
    out.set(html ? "/" : `/${name}`, { body: new Uint8Array(await o.arrayBuffer()), type: o.type, immutable: !html && !dev });
  }
  if (!out.has("/")) throw new Error("console build produced no index.html");
  return out;
}
