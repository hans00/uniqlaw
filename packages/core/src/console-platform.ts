// The web console as a chat channel (docs §17 M2). A message sent from the console enters the target session as a
// trusted human message whose reply target is this adapter ({platform:"console", chatId:<deviceId>,
// threadId:<session>}), so its reply, live edits and permission prompts come back to the console (as "console"
// runtime events on the SSE stream) and never to the session's chat platform. It is not a platform agents can
// address: parseTarget resolves nothing and it has no operator targets.
import { randomBytes } from "node:crypto";
import type { ChoiceRequest, MsgRef, OutboundFile, PlatformAdapter, PlatformCapabilities, Target } from "./platform.ts";
import type { RuntimeEvent } from "./transcript.ts";

export const CONSOLE_PLATFORM = "console";

export interface ConsoleChoice {
  id: string;
  deviceId: string;
  channelKey: string;
  title: string;
  body?: string;
  options: string[];
  createdAt: number;
  expiresAt?: number;
}

type ConsoleEvent = Extract<RuntimeEvent, { type: "console" }>;

export class ConsolePlatform implements PlatformAdapter {
  readonly name = CONSOLE_PLATFORM;
  readonly capabilities: PlatformCapabilities = { edit: true, delete: true, reactions: false, buttons: true, typing: true, maxMessageLength: 100_000, editIntervalMs: 300 };
  private seq = 0;
  /** Part of a question's id: one left on a phone from before a restart must not answer another question. */
  private readonly run = randomBytes(4).toString("hex");
  private readonly choices = new Map<string, { choice: ConsoleChoice; resolve: (i: number | null) => void; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly emit: (ev: RuntimeEvent) => void) {}

  private ev(target: { chatId: string; threadId?: string }, e: Omit<ConsoleEvent, "type" | "deviceId" | "channelKey" | "at">) {
    this.emit({ type: "console", deviceId: target.chatId, channelKey: target.threadId ?? "", at: Date.now(), ...e } as ConsoleEvent);
  }

  async start() {}
  async stop() { for (const id of [...this.choices.keys()]) this.settle(id, null); }

  async send(target: Target, markdown: string): Promise<MsgRef> {
    const id = `cm${++this.seq}`;
    this.ev(target, { op: "send", id, text: markdown });
    return { platform: this.name, chatId: target.chatId, messageId: id, ...(target.threadId ? { threadId: target.threadId } : {}) };
  }
  async edit(ref: MsgRef, markdown: string) { this.ev(ref, { op: "edit", id: ref.messageId, text: markdown }); return true; }
  async delete(ref: MsgRef) { this.ev(ref, { op: "delete", id: ref.messageId }); return true; }
  async typing(target: Target) { this.ev(target, { op: "typing", id: "" }); }
  /** Tool calls are already in the console's chat: it draws them from the transcript (a `tool` entry is recorded at
   *  the call's start), so no tool-status message is posted to it, which showed as a reply until the turn ended. */
  async showActivity() { return true; }
  async sendFile(target: Target, file: OutboundFile): Promise<MsgRef> {
    return this.send(target, `📎 ${file.name}${file.caption ? ` — ${file.caption}` : ""} (files are not shown in the console)`);
  }

  askChoice(target: Target, req: ChoiceRequest): Promise<number | null> {
    const id = `cc${this.run}-${++this.seq}`;
    const now = Date.now();
    const choice: ConsoleChoice = { id, deviceId: target.chatId, channelKey: target.threadId ?? "", title: req.title, options: req.options, createdAt: now,
      ...(req.body ? { body: req.body } : {}), ...(req.timeoutMs > 0 ? { expiresAt: now + req.timeoutMs } : {}) };
    return new Promise((resolve) => {
      const entry: { choice: ConsoleChoice; resolve: (i: number | null) => void; timer?: ReturnType<typeof setTimeout> } = { choice, resolve };
      if (req.timeoutMs > 0) entry.timer = setTimeout(() => this.settle(id, null), req.timeoutMs);
      this.choices.set(id, entry);
      req.signal?.addEventListener("abort", () => this.settle(id, null), { once: true });
      this.ev(target, { op: "choice", id, title: choice.title, options: choice.options, ...(choice.body ? { text: choice.body } : {}), ...(choice.expiresAt ? { expiresAt: choice.expiresAt } : {}) });
    });
  }

  /** Answer an open choice (any paired console may: they are all operators). False if it is gone. */
  answer(id: string, index: number): boolean {
    const c = this.choices.get(id);
    if (!c || !Number.isInteger(index) || index < 0 || index >= c.choice.options.length) return false;
    this.settle(id, index);
    return true;
  }

  /** Open choices (a console that reloads shows them again). */
  openChoices(channelKey?: string): ConsoleChoice[] {
    return [...this.choices.values()].map((c) => c.choice).filter((c) => !channelKey || c.channelKey === channelKey);
  }

  private settle(id: string, index: number | null) {
    const c = this.choices.get(id);
    if (!c) return;
    this.choices.delete(id);
    if (c.timer) clearTimeout(c.timer);
    this.ev({ chatId: c.choice.deviceId, threadId: c.choice.channelKey }, { op: "choice_done", id, ...(index === null ? {} : { index }) });
    c.resolve(index);
  }

  operatorTargets(): Target[] { return []; }
  parseTarget(): Target | undefined { return undefined; }
  channelKeyForTarget(t: Target): string { return t.threadId ?? `${CONSOLE_PLATFORM}:${t.chatId}`; }
}
