// Starting this computer's node daemon from the app (first run, or after it stopped): `uniqlaw start --project DIR`,
// the same as on the command line (it uses an installed service when there is one). Which project: --project, else
// the current directory when it is a UniQlaw project, else the default node project (a menu launch runs in $HOME).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultNodeProject, nodeSettingsPath } from "@uniqlaw/daemon";

export function projectDirOf(argv: string[], cwd: string, env: Record<string, string | undefined> = process.env): string {
  const i = argv.indexOf("--project");
  if (i >= 0 && argv[i + 1]) return resolve(cwd, argv[i + 1]!);
  return existsSync(nodeSettingsPath(cwd)) ? cwd : defaultNodeProject(env);
}

/** The `uniqlaw` command: $UNIQLAW_CLI, next to this binary (a package installs both in one place), on PATH, or the
 *  CLI's sources in this checkout (run with bun). */
export function cliCommand(env: Record<string, string | undefined> = process.env, execPath = process.execPath,
  which: (bin: string) => string | null = Bun.which, here = import.meta.dir): string[] | undefined {
  if (env.UNIQLAW_CLI) return [env.UNIQLAW_CLI];
  const sibling = join(dirname(execPath), "uniqlaw");
  if (existsSync(sibling)) return [sibling];
  const src = join(here, "..", "..", "cli", "src", "main.ts");
  if (existsSync(src)) return [execPath, src];
  const onPath = which("uniqlaw");
  return onPath ? [onPath] : undefined;
}

/** Runs `uniqlaw <args> --project DIR`; throws with the end of its output when it fails. */
async function runCli(args: string[], projectDir: string, cli: string[] | undefined): Promise<string> {
  if (!cli) throw new Error("the uniqlaw command was not found (install the uniqlaw package, or set UNIQLAW_CLI)");
  const p = Bun.spawn([...cli, ...args, "--project", projectDir], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: process.env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error((err.trim() || out.trim() || `uniqlaw ${args.join(" ")} exited with ${code}`).split("\n").slice(-4).join("\n"));
  return out;
}

/** Runs `uniqlaw start` for the project (through its service when one is installed). */
export async function startNodeDaemon(projectDir: string, cli = cliCommand()): Promise<void> {
  await runCli(["start"], projectDir, cli);
}

/** The window's binary: $UNIQLAW_WINDOW_BIN, next to this app's binary (a package installs both in one place), or
 *  built in this checkout (`cargo build --release` in packages/desktop/window). */
export function windowBinary(env: Record<string, string | undefined> = process.env, execPath = process.execPath, here = import.meta.dir): string | undefined {
  if (env.UNIQLAW_WINDOW_BIN) return env.UNIQLAW_WINDOW_BIN;
  const candidates = [join(dirname(execPath), "uniqlaw-window"), join(here, "..", "window", "target", "release", "uniqlaw-window"), join(here, "..", "window", "target", "debug", "uniqlaw-window")];
  return candidates.find((c) => existsSync(c));
}
