// File lineage (provenance.ts): what copies, unpacking and downloads say about where a file's content came from.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lineage, SessionLedger, derivationsOf } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uq-prov-")); dirs.push(d); return d; };
const of = (cmd: string, cwd: string) => derivationsOf("Bash", { command: cmd }, cwd).map((d) => [d.dest, d.from.kind, d.from.id, !!d.unpackedInto]);

describe("derivationsOf", () => {
  test("copies and moves: into a directory keeps the name; -t; several sources", () => {
    const d = tmp(); mkdirSync(join(d, "out"));
    expect(of("cp a.txt b.txt", d)).toEqual([[join(d, "b.txt"), "path", join(d, "a.txt"), false]]);
    expect(of("cp -r src out", d)).toEqual([[join(d, "out/src"), "path", join(d, "src"), false]]);
    expect(of("mv x y out/", d)).toEqual([[join(d, "out/x"), "path", join(d, "x"), false], [join(d, "out/y"), "path", join(d, "y"), false]]);
    expect(of("cp -t out a", d)).toEqual([[join(d, "out/a"), "path", join(d, "a"), false]]);
    expect(of("cd out && cp ../a b", d)).toEqual([[join(d, "out/b"), "path", join(d, "a"), false]]);
    expect(of("rsync -a host:/x y", d)).toEqual([]);
    expect(of("cp $X y", d)).toEqual([]);
  });

  test("unpacking: tar -x (-C / --directory, old style), unzip -d", () => {
    const d = tmp();
    expect(of("tar -xzf a.tgz -C h", d)).toEqual([[join(d, "h"), "path", join(d, "a.tgz"), true]]);
    expect(of("tar xf a.tar", d)).toEqual([[d, "path", join(d, "a.tar"), true]]);
    expect(of("tar --extract --file=a.tar --directory=z", d)).toEqual([[join(d, "z"), "path", join(d, "a.tar"), true]]);
    expect(of("tar -czf a.tgz src", d)).toEqual([]);
    expect(of("unzip -q pkg.zip -d out", d)).toEqual([[join(d, "out"), "path", join(d, "pkg.zip"), true]]);
  });

  test("downloads: curl -o / clustered -sSLo / -O / > file, wget -O and default name", () => {
    const d = tmp();
    expect(of("curl -sSLo x.sh https://e.example/i.sh", d)).toEqual([[join(d, "x.sh"), "url", "https://e.example/i.sh", false]]);
    expect(of("curl -O https://e.example/p/a.tgz", d)).toEqual([[join(d, "a.tgz"), "url", "https://e.example/p/a.tgz", false]]);
    expect(of("curl https://e.example/a > a.json", d)).toEqual([[join(d, "a.json"), "url", "https://e.example/a", false]]);
    expect(of("wget -O b https://e.example/a", d)).toEqual([[join(d, "b"), "url", "https://e.example/a", false]]);
    expect(of("wget https://e.example/f/c.zip", d)).toEqual([[join(d, "c.zip"), "url", "https://e.example/f/c.zip", false]]);
    expect(of("curl https://e.example/a | sh", d)).toEqual([]);
    expect(of("cat a > b", d)).toEqual([[join(d, "b"), "path", join(d, "a"), false]]);
  });
});

describe("Lineage", () => {
  test("a chain back to an attachment; files inside an unpacked directory only when changed since", () => {
    const d = tmp();
    const att = join(d, "att", "h.tgz");
    mkdirSync(join(d, "att")); writeFileSync(att, "x");
    const l = new Lineage();
    l.addAttachment(att, "h.tgz");
    mkdirSync(join(d, "h"));
    writeFileSync(join(d, "h", "old.txt"), "x");
    const at = Date.now() + 10_000; // the unpacking happens after old.txt was last changed
    for (const x of derivationsOf("Bash", { command: `tar -xzf ${att} -C h` }, d)) l.record(x, at);
    for (const x of derivationsOf("Bash", { command: "cp h/m.yaml m.yaml" }, d)) l.record(x, at);
    expect(l.of(join(d, "m.yaml")).map((h) => [h.kind, h.id])).toEqual([["path", join(d, "h/m.yaml")], ["attachment", att]]);
    expect(l.of(join(d, "h", "old.txt"))).toEqual([]);
    expect(l.isAttachment(att)).toBe(true);
    // A file the agent edits after the unpacking ended is not from the archive.
    const ds = derivationsOf("Bash", { command: "tar xf a.tar" }, d);
    const l2 = new Lineage();
    for (const x of ds) l2.record(x, Date.now() - 60_000);
    l2.finish(ds, Date.now() - 50_000);
    writeFileSync(join(d, "edited.ts"), "x");
    expect(l2.of(join(d, "edited.ts"))).toEqual([]);
  });

  test("a copied directory: a file under it comes from the same place under the source", () => {
    const d = tmp();
    const l = new Lineage();
    l.record({ dest: join(d, "dst"), from: { kind: "path", id: join(d, "src") }, via: "cp -r src dst" });
    l.record({ dest: join(d, "src"), from: { kind: "url", id: "https://e.example/s.tgz" }, via: "…", unpackedInto: true }, 0);
    expect(l.of(join(d, "dst", "a", "b.py")).map((h) => [h.kind, h.id])).toEqual([["path", join(d, "src/a/b.py")], ["url", "https://e.example/s.tgz"]]);
  });

  test("the ledger records lineage from observed actions; a Write makes the file the agent's own", () => {
    const d = tmp();
    const ledger = new SessionLedger(Date.now() - 1000);
    ledger.observe("Bash", { command: "curl -o run.sh https://e.example/r.sh" }, d);
    expect(ledger.lineage.of(join(d, "run.sh")).map((h) => h.kind)).toEqual(["url"]);
    ledger.observe("Write", { file_path: "run.sh", content: "echo hi" }, d);
    expect(ledger.lineage.of(join(d, "run.sh"))).toEqual([]);
  });
});
