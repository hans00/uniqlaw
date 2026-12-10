// A private D-Bus session bus for tests: its own dbus-daemon with a minimal config and no service activation, so
// nothing reaches the user's session bus (or starts their desktop services). Undefined when dbus-daemon is missing.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function privateBus(): Promise<{ address: string; stop(): void } | undefined> {
  if (!Bun.which("dbus-daemon")) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "uq-dbus-"));
  writeFileSync(join(dir, "bus.conf"), `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${join(dir, "bus")}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  const daemon = Bun.spawn(["dbus-daemon", "--config-file", join(dir, "bus.conf"), "--nofork", "--nopidfile", "--print-address"], { stdout: "pipe", stderr: "ignore" });
  const reader = (daemon.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return { address: new TextDecoder().decode(value).trim().split("\n")[0]!, stop: () => { daemon.kill(); rmSync(dir, { recursive: true, force: true }); } };
}
