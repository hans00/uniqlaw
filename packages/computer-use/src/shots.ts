// Screenshots of the screen before and after an action, for people to look back at (docs §18.5). PNG files next to the
// action log, on the machine with the desktop.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SHOTS_KEEP_DAYS = 7;
export const SHOTS_MAX_BYTES = 500 * 1024 * 1024;
const NAME = /^[a-z0-9]+-[a-z0-9]+-(before|after)\.png$/;

export class ShotStore {
  private written = 0;
  constructor(private dir: string, private o: { keepMs?: number; maxBytes?: number } = {}) { this.prune(); }

  put(id: string, when: "before" | "after", png: Uint8Array) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, `${id}-${when}.png`), png, { mode: 0o600 });
    if (++this.written % 50 === 0) this.prune();
  }

  read(name: string): Uint8Array | undefined {
    if (!NAME.test(name)) return undefined;
    try { return readFileSync(join(this.dir, name)); } catch { return undefined; }
  }

  /** Those that are too old go, then the oldest until the rest fits. */
  prune(now = Date.now()) {
    let names: string[];
    try { names = readdirSync(this.dir).filter((n) => NAME.test(n)); } catch { return; }
    const files = names.flatMap((n) => { try { const s = statSync(join(this.dir, n)); return [{ n, at: s.mtimeMs, size: s.size }]; } catch { return []; } }).sort((a, b) => b.at - a.at);
    let total = 0;
    for (const f of files) {
      total += f.size;
      if (now - f.at > (this.o.keepMs ?? SHOTS_KEEP_DAYS * 86400_000) || total > (this.o.maxBytes ?? SHOTS_MAX_BYTES)) rmSync(join(this.dir, f.n), { force: true });
    }
  }
}
