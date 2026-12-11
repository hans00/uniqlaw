# Heartbeat v2: an agenda the agent keeps and paces itself

Status: design, not built. It covers the `scheduler` package's heartbeat and a few small core hooks. Cron is not changed.

## 1. Motivation

Today the heartbeat (`packages/scheduler/src/heartbeat-plugin.ts`, `plugins.heartbeat`) works like this:

- A 60-second timer fires a fixed prompt into the internal session `heartbeat` every `interval` minutes (default 60).
- It skips quiet hours (`excludeWindows`), a busy target, and a profile that has reached its usage limit.
- The prompt comes from `prompts/heartbeat/HEARTBEAT.md`, or from a built-in "review pending tasks … reply HEARTBEAT_OK".
- The reply follows `replyTo` / `backgroundNotify`, and `HEARTBEAT_OK` keeps it silent.

That design has four gaps:

1. **No state.** Every beat asks the same question, so the agent has to rebuild "what was I keeping an eye on?" from memory each time. The result is either nothing useful or the same thing again.
2. **A fixed pace.** The beat costs a model turn every hour even when nothing is pending, yet it is too slow when something is about to happen.
3. **No way to say "come back to this".** When the agent tells someone "I'll check on Friday", nothing makes that happen.
4. **Context in the wrong place.** The heartbeat session never saw the conversation that a follow-up belongs to, so whatever it says lands out of context.

## 2. Concepts

- **Item**: something the agent is keeping an eye on. It has:
  - **what** it is, in free text and in the agent's own words;
  - **when to look again**, as a time, a cadence, or both;
  - optionally, **when it is done**, also in free text. The agent itself judges when that is met;
  - **where it runs**: the session that should look at it.

  Items have no types and no domain fields. How to check, and what to do about it, is left to the agent's tools and judgement. The scheduler only says "it is time to look".
- **Agenda**: the assistant's single, shared list of items, kept as one Markdown file.
- **Beat**: one turn in one session that looks at that session's due items, and either acts on them or does nothing.
- **Run target**: the session a beat runs in. By default this is the session that added the item, so the follow-up happens where the conversation is. It can also be the internal session `heartbeat`.
- **Self-pacing**: the `heartbeat` session ends each of its beats by choosing its next wake (a delay, a one-sentence reason, and a noop flag), as in Claude Code's `/loop` dynamic mode. The scheduler clamps that delay. Items that run in other sessions are paced by their own `look` times (§5.4).
- **Event wake**: something that happens wakes the session it concerns directly, through normal input or a provider's unsolicited turn. Examples are a background job ending, a worker report, or a human message. The heartbeat is for things nobody will tell the agent about.

## 3. The agenda file

There is one agenda per assistant, at `<projectDir>/heartbeat/AGENDA.md`. It is shared the same way UniQlaw memory is: the assistant is one being across all its chats.

```markdown
## a7 · Promised Hans the Q4 report by Friday
- look: 2026-12-18 09:00
- run: telegram:116013788
- done-when: report sent to Hans
- from: telegram:116013788 · agent · 2026-12-12
- log: 12-12 drafted outline
```

| Field | Required | Meaning |
|---|---|---|
| Heading | yes | `## <id> · <what>` |
| `look` | yes | An ISO time, `every <n><m\|h\|d\|w>`, or `<time> then every <n>` |
| `run` | yes | A session key such as `telegram:<chatId>`, `worker:<name>` or `cron:<job>`, or `heartbeat`. It defaults to the session that added the item; items written by hand without it go to `heartbeat` |
| `done-when` | no | Free text |
| `from` | no | Where the item came from, who added it, and when |
| `log` | no | The agent's own short notes, newest last. The scheduler keeps only the last 5 |

The file is meant to be edited by hand, so it is read and written leniently:

- Any other `- key: value` line is kept as is.
- Humans may edit the file freely, and the scheduler re-reads it on every tick.
- The scheduler's own writes take a lock and re-read the file first.
- A line it cannot parse is left alone, and the agent is told about it once.

## 4. Agent-facing tools

These are bus tools, available in **every** session. That way the agent can add an item from any conversation the moment it decides "I should come back to this", and a session woken by an event can close the item that event settles.

| Tool | Arguments | Effect |
|---|---|---|
| `agenda_add` | `what`, `look`, `done_when?`, `run?` | Creates an item. `run` is the calling session unless given (`"heartbeat"` or another session key). `from` is filled in. Returns the id |
| `agenda_update` | `id`, any of `what` / `look` / `done_when` / `run` / `note` | `note` appends a log line. `look: "now"` makes the item due at once, subject to `minDelay` |
| `agenda_done` | `id`, `reason` | Removes the item. It stays on a "recently closed" list, with its reason, for 7 days, so it is not re-added by mistake |
| `agenda_list` | `due_only?`, `run?` | Lists items |
| `heartbeat_next` | `delaySeconds`, `reason`, `noop` | Used only in the `heartbeat` session, at the end of a beat (§5.4) |

The system prompt fragment that comes with these tools gives principles, not rules:

- When to add an item: "When you tell someone you will follow up, when you are waiting for something outside your control, or when something someone said deserves a later check, add an agenda item. You don't need permission."
- Where it should run: "Usually right here, so the follow-up happens in this conversation. Use `heartbeat` for things that belong to no conversation."
- A light line on privacy: "Mind where you bring things up. Something said in one chat may not be meant for another."

## 5. How beats run

### 5.1 Waking and grouping

On every tick (1 minute), the scheduler collects the due items and **groups them by `run` target**. Each target with due items gets one beat, carrying only that target's due items. The `heartbeat` session also wakes when the delay from its own `heartbeat_next` has passed, even if none of its items are due.

Before any model call, a gate skips the beat if:

- it is quiet hours;
- the profile is at its usage limit; or
- today's beat cap is used up (§7).

A skipped beat costs nothing, and its items stay due.

### 5.2 A busy target

If a target is busy (a turn is running or input is queued), only that target's beat is deferred, until the target is idle. A worker that a human is currently driving counts as busy. The other targets go ahead. While an item waits, it stays due, so it is picked up at the first tick after the target goes idle.

### 5.3 A target that is gone

A target is "gone" when its key no longer resolves: a removed worker, an expired A2A context, a chat whose platform is no longer configured, or an internal session that was forgotten. A chat session that is merely closed is not gone; core reopens it on input, as it does today.

A gone target's due items go to `heartbeat`, with a note: "Item a7 was meant to run in worker:report-bot, which no longer exists. It came from telegram:116013788." The agent can then move it somewhere sensible with `agenda_update run`, act on it itself, or close it.

The same fallback applies when the target has no access to the agenda tools, for example in a chat whose `channels` policy restricts tools. Otherwise that session could not close or reschedule what it was asked to look at.

### 5.4 Pacing: `heartbeat_next` exists only in the `heartbeat` session

In a chat session, a beat is just another turn among the human's turns. Pacing there is done **only through the items' `look` times**: the agent reschedules with `agenda_update look`, or closes the item. There is no per-session next-wake.

Why this is simpler:

- **No hidden loops.** Every wake of a chat session is tied to a visible item with a stated time. A chat session can never keep itself awake with nothing on its agenda.
- **No extra state.** There is one clock per item and one for the internal session. There are no per-chat timers to keep consistent across restarts, closes, or a session moving to another provider.
- **It is what a chat beat needs.** A chat beat already knows exactly which items brought it there.

The `heartbeat` session keeps full self-pacing for things that belong to no conversation, such as general watching ("anything worth telling Hans today?"):

- `heartbeat_next` sets its next wake, clamped to `[minDelay, maxDelay]`.
- The `reason` is shown in the console and in `/heartbeat list`.
- If the agent forgets to call it, the next delay is the last one doubled, up to `maxDelay`, and the miss is logged.

### 5.5 What the beat looks like to the agent

A beat is enqueued like a scheduled job, through the existing `fireScheduled` path with origin `{ kind: "scheduler", job: "agenda" }`. It is never a human origin, so the approval judge, `output.toolStatus` (off for scheduler turns) and recall hints treat it as a scheduled turn. The input is visibly marked, in the same style as other system notices:

```
[UniQlaw agenda — not a message from the user. Items you asked to look at again:]
- a7 · Promised Hans the Q4 report by Friday (look was Thu 09:00; done-when: report sent). Log: 12-12 drafted outline
[Outreach in this chat: your last message here was 3 days ago, unanswered; 2 of your last 3 went unanswered.
 Closed here recently: "remind me about the gym", asked to stop.]
Decide whether anything needs doing now. Update or close each item with agenda_update / agenda_done.
If nothing is worth saying, reply NO_REPLY.
```

How the reply is handled:

- **In a chat session**, the reply goes to that chat (`deliverTo` is the chat itself). `NO_REPLY` posts nothing, as it does today. A silent beat leaves only the agent's item updates behind; there is no streak counter in chats.
- **In `heartbeat`**, the reply follows `replyTo` / `backgroundNotify`, as today. `noop: true` beats post nothing, and consecutive noops collapse into one "quiet ×N" line in the console, with the streak kept in kv.

## 6. Etiquette: information, not policy

The harness does **not** enforce manners. There is no minimum gap per chat, no holding of messages after unanswered outreach, and no urgency flag. Following "give the model information, not hard policy" (Freehand, arXiv 2612.02442), the harness tells the agent what it needs in order to judge, and leaves the judging to the agent.

**Information in every beat prompt**, for each chat the due items touch:

- when the agent last reached out there from an agenda or heartbeat beat;
- whether the human has written since;
- how many of the recent outreaches went unanswered;
- which items from that chat were recently closed because the human asked to stop.

Core already sees every post and every human message, so this is a small per-chat record (§9), not a policy engine.

**Guidance in the prompt fragment** consists of principles without numbers:

- Follow up the way a thoughtful friend or colleague would: when it helps the person, not because a timer fired.
- Silence is an answer. If earlier messages went unanswered, wait longer, change the approach, or let it go.
- If someone asks you to stop, stop: close the item with the reason "asked to stop", and save the preference to memory.
- Write the way you would write in that conversation. Never explain the machinery ("my agenda reminded me…"). Say nothing when nothing is worth saying.

**The human's override** is a set of deterministic chat commands, not a harness policy:

- `/heartbeat pause [duration]`
- `/heartbeat list`
- `/heartbeat drop <id>`

## 7. Cost guards

These protect money, not manners.

| Setting | Default | Meaning |
|---|---|---|
| `minDelay` | 5 min | Floor for any wake, including `look: "now"` and `heartbeat_next` |
| `maxDelay` | 2 h | Ceiling for `heartbeat_next`. A tick with nothing due costs nothing |
| `maxBeatsPerDay` | 24 | Beats across all targets. Past it, beats are skipped until local midnight |
| `excludeWindows` | — | Quiet hours, as today. A beat that falls due during quiet hours runs when they end |
| `profile` / `model` | — | As today, applied to beats in `heartbeat`. Chat-session beats use that chat's own profile |

There are no idle beats. A target with nothing due is not woken. The only exception is the `heartbeat` session after its own explicit `heartbeat_next`.

## 8. Relationship to cron and to event wakes

- **Cron is unchanged and stays separate.** Cron runs at an exact time, keeps no state, and does a fixed task ("weekdays at 08:00, send the digest"). The agenda keeps state and calls for judgement ("is anything worth attending to now?"). The two share no files and no coupling. A cron turn has the agenda tools like any other turn, and nothing more.
- **Event wakes stay where they are.** A background job ending, a worker report, a peer answer and a human message all wake the session they concern. The agenda never polls for them.
  - When an event settles an item, the session that event woke closes or updates the item itself.
  - An item can still act as a backstop for an event that may never come: "if no reply by Tuesday, look again".

## 9. Examples, from the agent's side

| Situation | Item (`run`) | What a beat does |
|---|---|---|
| A commitment: "I'll have the Q4 report for you by Friday" | `Promised Hans the Q4 report by Friday` · look: Thu 09:00 · done-when: report sent (`run`: Hans's DM) | Thursday in the DM: works on the draft, or says early that it will be late |
| Waiting for a reply: the landlord was asked about the lease renewal | `Waiting for the landlord's answer on renewal` · look: in 3 d (`run`: Hans's DM) | Still no answer: offers Hans a polite nudge to send, then moves `look` 4 days out |
| A life reminder: the passport expires in March | `Hans's passport expires 2027-03-14; renewal takes ~6 weeks` · look: 2027-01-10 (`run`: Hans's DM) | Raises it once in January and logs that. The next mention waits until Hans brings it up or the date gets close |
| Watching for a change: a price, a web page, the weather | `Flight TPE→NRT on 2/3 was NT$12,400; Hans would buy under 10k` · look: every 1 d · done-when: bought, or 2/1 (`run`: `heartbeat`) | Checks the price with web tools. Unchanged: `noop`. Under 10k: tells Hans |
| A companion check-in: Hans said he is exhausted this week | `Hans said he's exhausted this week; ask how he's doing` · look: Mon 19:00 · done-when: asked once (`run`: Hans's DM) | Monday evening in the DM, with the whole conversation at hand: asks how the week turned out. One message, then closes the item |
| Engineering: "the release CI is flaky; see if the rerun passes" | `Release CI rerun on PR #41` · look: in 30 min · done-when: green, or failed twice (`run`: the worker that started it) | If the worker still exists, it checks and reports there. If it was removed, the beat falls back to `heartbeat` with a note on where the item came from |

## 10. Migration

- `plugins.heartbeat.mode` is `"legacy"` (the default) or `"agenda"`.
- **`legacy`** keeps today's behaviour exactly. The agenda tools and the fragment are not registered.
- **`agenda`** turns on the tools, the fragment, and item-driven beats.
  - `interval` becomes the default `maxDelay`.
  - The text of the existing `templateFile` is added as standing instructions to `heartbeat`-session beats.
  - `target`, `replyTo`, `profile`, `model` and `excludeWindows` keep their meaning for the `heartbeat` session.
- Switching back to `legacy` leaves `AGENDA.md` in place, unused.

## 11. Size estimate

| Part | Lines (approx.) |
|---|---|
| Agenda file: parse, write, lock, tolerant of hand edits | 150 |
| Scheduler: grouping by `run`, per-target busy/defer, fallback for gone targets, clamps, daily cap, `heartbeat` self-pacing and streak | 230 |
| Bus tools (`agenda_*`, `heartbeat_next`) and the prompt fragment | 170 |
| Core: per-chat outreach record (read-only info) and the beat's input marker | 60 |
| Chat commands (`/heartbeat pause/list/drop`) and a console view | 100 |
| Docs and settings docs | 70 |
| Tests: scheduler clock and grouping, fallback, file round-trips, tools, outreach info | 380 |

Roughly 1,160 lines, about 4 days. The hard etiquette machinery (held posts, gaps, urgency) is gone. Routing adds a little.

## 12. Open questions

1. **Recently active chats.** Should a chat-session beat also wait while the human has been talking there in the last few minutes, even if no turn is running? This would avoid cutting into a live exchange. It could equally be left to the agent's judgement, since the outreach info shows the agent the last human message.
2. **Workers and other non-chat sessions as targets.** A worker beat interrupts no one, but its reply goes to whoever owns the worker. Should `run: worker:<name>` be allowed by default, or only when the agent asks for it explicitly?
3. **Items added during a `heartbeat` beat.** These default to `run: heartbeat`. Should the agent be nudged to route them to the conversation they are about?
4. **Model choice for chat-session beats.** They use the chat's own profile, which may be expensive. Should the `heartbeat` `model` override also apply to them, at the cost of a live model switch inside a human's session?
5. **Several assistants sharing a project directory.** Do they get one agenda each (keyed by assistant), or a single file with an `owner` key?
