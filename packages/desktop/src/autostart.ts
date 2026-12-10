// Start at login without a service manager: an XDG autostart entry (`$XDG_CONFIG_HOME/autostart`) that starts the
// desktop app in the background (tray only); the app then runs the node daemon itself (resident.ts).
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type Env = Record<string, string | undefined>;

export function autostartFile(env: Env = process.env): string {
  const config = env.XDG_CONFIG_HOME?.startsWith("/") ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), ".config");
  return join(config, "autostart", "uniqlaw-desktop.desktop");
}

export const autostartEnabled = (env: Env = process.env) => existsSync(autostartFile(env));

/** One Exec argument as the desktop entry spec quotes it: `%` doubled (field codes); inside quotes `"`, `` ` ``, `$`
 *  and `\` escaped, and then the string escape doubles every backslash (a literal `\` ends up as four). */
export function execArg(a: string): string {
  const s = a.replace(/%/g, "%%");
  if (/^[\w/.,:=+@%-]+$/.test(s)) return s;
  return `"${s.replace(/[\\"`$]/g, (c) => (c === "\\" ? "\\\\\\\\" : `\\\\${c}`))}"`;
}

/** The entry for `command --project DIR --background`. */
export function autostartEntry(command: string[], projectDir: string): string {
  return `[Desktop Entry]
Type=Application
Name=UniQlaw
Comment=Lets your main UniQlaw agent work on this computer
Exec=${[...command, "--project", projectDir, "--background"].map(execArg).join(" ")}
Icon=uniqlaw
Terminal=false
X-GNOME-Autostart-enabled=true
`;
}

export function setAutostart(on: boolean, command: string[], projectDir: string, env: Env = process.env) {
  const f = autostartFile(env);
  if (!on) { rmSync(f, { force: true }); return; }
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, autostartEntry(command, projectDir));
}
