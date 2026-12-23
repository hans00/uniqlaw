// Whether the person's screen is locked (docs §18.5), as far as the system tells without extra rights. Not known is
// not "no". macOS and Windows are written from their documentation and not tried yet.
export type Run = (cmd: string[]) => Promise<string | undefined>;

const run: Run = async (cmd) => {
  try {
    const p = Bun.spawn(cmd, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(1000) });
    const out = await new Response(p.stdout).text();
    return await p.exited === 0 ? out : undefined;
  } catch { return undefined; }
};

export async function screenLocked(platform: string = process.platform, sh: Run = run, uid = process.getuid?.()): Promise<boolean | undefined> {
  if (platform === "linux") {
    // logind's hint, set by GNOME, KDE and most lockers. The daemon may run outside the session: the user's own display.
    const id = (await sh(["loginctl", "show-user", String(uid), "--property=Display", "--value"]))?.trim();
    const hint = id && (await sh(["loginctl", "show-session", id, "--property=LockedHint", "--value"]))?.trim();
    return hint === "yes" ? true : hint === "no" ? false : undefined;
  }
  if (platform === "darwin") {
    const m = /"IOConsoleLocked"\s*=\s*(Yes|No)/.exec(await sh(["ioreg", "-n", "Root", "-d1"]) ?? "");
    return m ? m[1] === "Yes" : undefined;
  }
  if (platform === "win32") {
    // The program that draws the lock and sign-in screen; it runs only while one of them is up.
    const out = await sh(["tasklist", "/NH", "/FI", "IMAGENAME eq LogonUI.exe"]);
    return out === undefined ? undefined : /LogonUI\.exe/i.test(out);
  }
  return undefined;
}
