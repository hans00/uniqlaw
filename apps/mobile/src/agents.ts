// The agents this phone can talk to (one per instance), as the list under the title shows them (docs §22).
import type { Identity, Instance } from "./api.ts";
import { t } from "./i18n.ts";

export interface AgentRow {
  instance: Instance;
  /** Who it is: its own name and face once it said so, else the instance's name. */
  identity: Identity;
  /** Under the name: the instance's name where it says more than the agent's, and how its connection is. */
  sub: string;
  state: "online" | "connecting" | "offline";
  picked: boolean;
  /** One that is away can't be picked: there is nothing to show of it. */
  disabled: boolean;
}

/** With one agent there is nothing to switch to: no mark next to the name, and a tap opens no list. */
export const canSwitch = (instances: readonly Instance[]) => instances.length > 1;

export const identityOf = (i: Instance, known: Record<string, Identity>): Identity => known[i.id] ?? { name: i.name || "UniQlaw" };

/** `picked`: the one on screen; `live`: whether its events arrive. */
export function agentRows(instances: readonly Instance[], picked: string, known: Record<string, Identity>, live: boolean): AgentRow[] {
  return instances.map((instance) => {
    const identity = identityOf(instance, known), on = instance.id === picked;
    const state = !instance.online ? "offline" : on && !live ? "connecting" : "online";
    const status = state === "offline" ? t("offline") : state === "connecting" ? t("Connecting…") : t("online");
    return { instance, identity, state, picked: on, disabled: !instance.online && !on,
      sub: [instance.name && instance.name !== identity.name ? instance.name : "", status].filter(Boolean).join(" · ") };
  });
}
