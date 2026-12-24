const given = new Set<number>();
/** A free port to listen on later. Below the range the system hands out by itself (32768 and up on Linux): one from
 *  there can go to another connection before it is used. */
export function freePort(): number {
  for (let i = 0; i < 200; i++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (given.has(port)) continue;
    try { Bun.serve({ port, fetch: () => new Response() }).stop(true); } catch { continue; }
    given.add(port);
    return port;
  }
  throw new Error("no free port");
}
