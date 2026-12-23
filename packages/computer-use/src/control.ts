// When people have the say over a desktop (docs §18.5, §18.6): the stop switch (all of an instance's computer use, kept
// over a restart) and taking a desktop over. Neither judges what an agent wants to do; that is the permission layer's.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** `from`: the main daemon whose console it was done in, when not at this computer. */
export interface By { by: string; at: number; from?: string }

class Changes {
  private on = new Set<() => void>();
  onChange(f: () => void): () => void { this.on.add(f); return () => this.on.delete(f); }
  protected changed() { for (const f of this.on) f(); }
}

/** The stop switch. While it is on, agents can look but not act; only a person turns it off. */
export class HaltSwitch extends Changes {
  private value?: By;
  constructor(private file?: string) {
    super();
    if (!file) return;
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return; } // never used
    // A file that can't be read was written by a stop: stay stopped.
    try { const v = JSON.parse(text) as { halted?: By }; if (v.halted) this.value = v.halted; } catch { this.value = { by: "unknown", at: Date.now() }; }
  }
  get state(): By | undefined { return this.value; }
  /** A stop at this computer takes the place of one from a main daemon, so that daemon can't undo it. */
  halt(by: string, from?: string) { if (this.value && !(this.value.from && !from)) return; this.value = { by, at: Date.now(), ...(from ? { from } : {}) }; this.changed(); this.save(); }
  /** What was stopped at the computer (or by another main daemon) isn't a main daemon's to resume. */
  resume(from?: string) {
    if (!this.value) return;
    if (from && this.value.from !== from) throw new Error(`stopped at the computer by ${this.value.by}: only there can agents be let act again`);
    this.value = undefined; this.save(); this.changed();
  }
  private save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.value ? { halted: this.value } : {}), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** Who operates a desktop instead of the agents: one viewer at a time. */
export class Hold extends Changes {
  private value?: By & { viewer: string };
  get state(): (By & { viewer: string }) | undefined { return this.value; }
  take(viewer: string, by: string) {
    if (this.value && this.value.viewer !== viewer) throw new Error(`${this.value.by} is operating it already`);
    if (this.value) return;
    this.value = { viewer, by, at: Date.now() };
    this.changed();
  }
  /** Given back by its holder (or, without `viewer`, taken away by someone else). */
  release(viewer?: string): boolean {
    if (!this.value || (viewer !== undefined && this.value.viewer !== viewer)) return false;
    this.value = undefined;
    this.changed();
    return true;
  }
}
