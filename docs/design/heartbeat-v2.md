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
- **Run target**: the session a beat runs in. It is one of exactly two things: the session that added the item, so the follow-up happens where the conversation is, or the internal session `heartbeat`. No session can place an item in another session.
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
| `look` | yes | An ISO time, `every <n><m\|h\|d\|w>`, `<time> then every <n>`, `after-reply`, or `after-reply or <time>` (§5.1) |
| `run` | yes | The key of the session that added the item (such as `telegram:<chatId>`, `worker:<name>` or `cron:<job>`), or `heartbeat`. Items written by hand without it go to `heartbeat` |
| `done-when` | no | Free text |
| `from` | no | Where the item came from, who added it, and when |
| `log` | no | The agent's own short notes, newest last. The scheduler keeps only the last 5 |
| `looked` | — | Written by the scheduler: the exact instant a beat last delivered the item (`YYYY-MM-DD HH:MM:SS[.mmm]`; a hand-written `HH:MM` is still read). Changing `look`, by tool or by hand, clears it |

The file is meant to be edited by hand, so it is read and written leniently:

- Any other `- key: value` line is kept as is.
- Humans may edit the file freely, and the scheduler re-reads it on every tick.
- The scheduler's own writes take a lock and re-read the file first.
- A line it cannot parse is left alone, and the agent is told about it once.

## 4. Agent-facing tools

These are bus tools, available in **every session that may use scheduling tools**. That way the agent can add an item from any conversation the moment it decides "I should come back to this", and a session woken by an event can close the item that event settles.

They belong to the `cron` tool group, which is an admin group (`channels` policies). A chat restricted by `channels` without `cron` does not get them. Otherwise text from such a chat could be planted into the unrestricted `heartbeat` session. Unrestricted chats, internal sessions and workers have them.

| Tool | Arguments | Effect |
|---|---|---|
| `agenda_add` | `what`, `look`, `done_when?`, `run?` | Creates an item. `run` is `"self"` (the default) or `"heartbeat"`. `from` is filled in. Returns the id |
| `agenda_update` | `id`, any of `what` / `look` / `done_when` / `run` / `note` | `note` appends a log line. `look: "now"` makes the item due at once, subject to `minDelay`. `run` takes the same two values; `"self"` means the calling session |
| `agenda_done` | `id`, `reason` | Removes the item. It stays on a "recently closed" list, with its reason, for 7 days, so it is not re-added by mistake |
| `agenda_list` | `due_only?`, `run?` | Lists items |
| `heartbeat_next` | `delaySeconds`, `reason`, `noop` | Used only in the `heartbeat` session, at the end of a beat (§5.4) |

**No silent rewrites.** The tools never quietly change where an item runs. In these cases they reject the call with a clear error instead:

- `run` names any other session: "run can only be this session or heartbeat; you can set run: heartbeat".
- The calling session may not own items: "this session can't own agenda items; you can set run: heartbeat". This covers transient sessions that will not exist when a beat fires: A2A contexts and the one-shot `complete()` sessions that plugins discard after use.

- `look: "after-reply"` (alone or with a backstop time) on an item whose target has no chat, such as `heartbeat` or a worker: "after-reply needs a chat to reply in; use a time".

Workers follow the same rule. A worker can keep items for itself or put them in `heartbeat`. No other session can put items in a worker.

The system prompt fragment that comes with these tools gives principles, not rules:

- When to add an item: "When you tell someone you will follow up, when you are waiting for something outside your control, or when something someone said deserves a later check, add an agenda item. You don't need permission."
- Where it should run: "Usually right here, so the follow-up happens in this conversation. Use `heartbeat` for things that belong to no conversation."
- A light line on privacy: "Mind where you bring things up. Something said in one chat may not be meant for another."
- For `heartbeat` beats only: "If an item really belongs to a conversation, ask that conversation's session to add it there (`agent_trigger`), then close yours." This round trip is the accepted pattern. `heartbeat` itself can only keep items for itself.

## 5. How beats run

### 5.1 Waking and grouping

On every tick (1 minute), the scheduler collects the due items and **groups them by `run` target**. Each target with due items gets one beat, carrying only that target's due items. The `heartbeat` session also wakes when the delay from its own `heartbeat_next` has passed, even if none of its items are due.

Before any model call, a gate skips the beat if:

- it is quiet hours;
- the profile is at its usage limit; or
- today's beat cap is used up (§7).

A skipped beat costs nothing, and its items stay due.

**When an item is due.** The scheduler stamps `looked: <time>` on every item a beat delivers. An item fires again only according to its kind of `look`:

| `look` | Due when | After a beat that left it untouched |
|---|---|---|
| `<time>` | that time has passed and the item was not looked at since | **Fire once.** It stays in the agenda, dormant, until the agent or a human changes `look` or closes it |
| `every <d>` | `looked + d` has passed; with no `looked`, `armed + d` has passed | Due again at `looked + d` |
| `<time> then every <d>` | `<time>` has passed, then every `d` after `looked` | Due again at `looked + d` |
| `after-reply` | a human message arrived in the target chat after `looked` (or after it was armed) | Re-armed: due after the next human message |
| `after-reply or <time>` | whichever of those comes first | The reply part re-arms. The time part fires once |

Nothing re-fires automatically and nothing backs off. To keep a dormant item from being dropped silently, its existence is reported (information, not policy):

- `heartbeat`-session beats list dormant items briefly: "Dormant items, delivered and untouched: 3 (a7 tg:1, looked 12-14; a9 heartbeat, looked 12-15; …)", with at most 10 ids, each with its run target and when it was delivered;
- `/heartbeat list` marks them as dormant.

`look: "now"` is stored as the current time, so it is a one-shot time and fires once. The tools also take `in <d>` (e.g. `in 3d`), stored as that time.

**Armed time.** The baseline for "since" is the later of `looked` and the time the current `look` was set (*armed*): exact for tool calls, so a human message in the same minute as `agenda_add` doesn't count as the reply; for a look written or changed by hand, the time UniQlaw first sees it (a new hand-written item: its `from` time). Changing `look` re-arms from now: an old item switched to `every 1d` is due a day later, not at once. A `looked` from before the current look was armed belongs to the old look and is ignored (and removed from the file), so a hand edit to a time at or before the last delivery fires again.

**Items with problems** (an unreadable `look` or `looked`, a duplicate id) are never scheduled. They are logged once and shown in `/heartbeat list` with the problem, until fixed.

### 5.2 Deferral and interruptions

The harness can't tell whether the last exchange in a chat is finished, or whether interrupting is OK. So the work is split in two: a cheap mechanical deferral, then the agent's own judgement.

**Mechanical deferral, with no judgement involved.** A target's beat waits while:

- a turn is running there;
- input is queued there;
- a human is driving the worker; or
- less than `idleWindow` has passed since the last human or agent message in that chat (default 10 min, configurable).

The `idleWindow` check applies only to chat targets. Only that target waits; the others go ahead. The deferred items stay due and are picked up at the first tick after the target is free.

**The agent judges.** The beat runs in the same session, so the agent sees the whole conversation. The beat prompt asks it first: "Is the conversation still going on or unresolved? If now isn't a good moment, push `look` later and reply NO_REPLY." A chat beat is invisible unless the agent posts, so a beat that decides "not now" interrupts nothing. The only cost is a few seconds of queueing if the human types during the beat.

### 5.3 A target that is gone (the only fallback)

Changing an item's target at fire time is the one place the design ever does so, and it is never silent.

A target is "gone" when its key no longer resolves when the beat fires. Examples: a removed worker, a chat whose platform is no longer configured, or an internal session that was forgotten. A chat session that is merely closed is not gone; core reopens it on input, as it does today.

A gone target's due items go to `heartbeat`, with a note: "Item a7 was meant to run in worker:report-bot, which no longer exists. It came from telegram:116013788." The agent can then:

- act on it itself;
- close it;
- or keep it in `heartbeat` (`run: heartbeat`), since `heartbeat` cannot hand it to another session.

The same fallback, with the same kind of note, applies when the target can no longer use the agenda tools at fire time. For example, the chat's `channels` policy may have been tightened since the item was added, or a hand edit may name a session without them. Without the fallback, that session could not close or reschedule the item.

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

A beat is enqueued like a scheduled job, through the existing `fireScheduled` path with origin `{ kind: "scheduler", job: "agenda" }`. It is never a human origin, so `output.toolStatus` (off for scheduler turns) and recall hints treat it as a scheduled turn.

The approval judge gives it the same trust as a cron job: the beat prompt is its `scheduledTask`. That trust is defined as written by the operator, or by an agent in a session the operator drove, and the agenda tools sit behind the same admin group as `cron_save`. If a human message is queued into the same turn, the turn is a normal human turn. The input is visibly marked, in the same style as other system notices:

```
[UniQlaw agenda — not a message from the user. Items you asked to look at again:]
First: is the conversation here still going on or unresolved? If now isn't a good moment, push look later and reply NO_REPLY.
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

Core already sees every post and every human message, so this is a small per-chat record, not a policy engine.

**What counts as outreach.** A post to a chat counts as outreach when it comes from a turn whose origins are all non-human and include an agenda or heartbeat beat. That covers the beat's own reply, plus posts that turn sends with `notify` or causes with `agent_trigger`. A beat that ends up merged with a human message in the queue is a normal human turn and does not count.

**Guidance in the prompt fragment** consists of principles without numbers:

- Follow up the way a thoughtful friend or colleague would: when it helps the person, not because a timer fired.
- Silence is an answer. If earlier messages went unanswered, wait longer, change the approach, or let it go.
- If someone asks you to stop, stop: close the item with the reason "asked to stop", and save the preference to memory.
- Write the way you would write in that conversation. Never explain the machinery ("my agenda reminded me…"). Say nothing when nothing is worth saying.

**The human's override** is a set of deterministic chat commands, not a harness policy:

- `/heartbeat pause [duration]` (no duration: until `/heartbeat resume`)
- `/heartbeat resume`
- `/heartbeat list`
- `/heartbeat drop <id>`

They are for trusted senders only; anyone else's `/heartbeat` goes to the agent as a normal message.

## 7. Cost guards

These protect money, not manners.

| Setting | Default | Meaning |
|---|---|---|
| `minDelay` | 5 min | Floor for any wake, including `look: "now"` and `heartbeat_next`; also the minimum gap between two beats of one session |
| `maxDelay` | `interval` (60 min unless set) | Ceiling for `heartbeat_next`. A tick with nothing due costs nothing |
| `maxBeatsPerDay` | 24 | Beats across all targets. Past it, beats are skipped until local midnight |
| `excludeWindows` | — | Quiet hours, as today. A beat that falls due during quiet hours runs when they end |
| `profile` / `model` | — | As today, for beats in `heartbeat` only. A beat in a chat or worker runs on that session's own profile and model, with no model switch |
| `idleWindow` | 10 min | A chat beat waits this long after the last human or agent message there (§5.2). It is a timing guard, not an etiquette rule |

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
| Engineering: "the release CI is flaky; see if the rerun passes" | The worker that started the rerun adds, for itself: `Release CI rerun on PR #41` · look: in 30 min · done-when: green, or failed twice (`run`: self, which is the worker) | If the worker still exists, it checks and reports to its owner. If the worker was removed, the beat falls back to `heartbeat` with a note on where the item came from |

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
| Scheduler: grouping by `run`, per-target deferral (busy, queued input, `idleWindow`), fallback for gone targets, clamps, daily cap, `heartbeat` self-pacing and streak | 220 |
| Bus tools (`agenda_*`, `heartbeat_next`), `run` validation with errors, and the prompt fragment | 160 |
| Core: per-chat outreach and last-message record (read-only info) and the beat's input marker | 60 |
| Chat commands (`/heartbeat pause/list/drop`) and a console view | 100 |
| Docs and settings docs | 70 |
| Tests: scheduler clock and grouping, deferral, fallback, `run` rejections, file round-trips, tools, outreach info | 360 |

Roughly 1,120 lines, about 4 days. Allowing only `self` or `heartbeat` as a target removes the cross-session cases. The idle window and `run` validation add a little back.

## 12. Resolved decisions and future work

**Resolved** (2026-12-12):

- **Not-now hints.** There is no separate `agenda_hold`. `look: "after-reply"` (optionally `after-reply or <time>` as a backstop) covers "wait until the human speaks". It still goes through `idleWindow`, the agent's own check and `minDelay`.
- **Items about a conversation, added in `heartbeat`.** These go through the `agent_trigger` round trip. It is written into the prompt fragment for `heartbeat` beats.
- **`idleWindow` scope.** It applies to chat targets only.
- **Untouched items.** One-shot items fire once and then go dormant. Dormant items are reported to `heartbeat` beats and in `/heartbeat list`. There is no re-firing and no back-off.
- **Tool group.** The agenda tools are in the `cron` admin group, so restricted chats do not get them.
- **Judge trust.** Beats get the same trust as cron jobs.
- **Outreach.** The definition is in §6.
- **Out of scope.**
  - Several assistants sharing one project directory: one assistant per project is assumed.
  - Model switches for chat-session beats: they run on the chat's own profile and model.

**Implementation choices** (made while building it):

- The agenda path is a setting, `file` (default `heartbeat/AGENDA.md`).
- The armed time (§5.1) replaces "added" as the baseline, so same-minute replies and look changes behave.
- Schedulers can add system prompt guidance (`promptFragment`) and chat commands; the heartbeat plugin uses both only in agenda mode.
- Outreach attribution: a reply a heartbeat beat delivers to a chat through `replyTo` counts as outreach there.
- `fireScheduled` now reports whether it queued the turn; a skipped fire (worker held, usage limit) leaves the items due.

**Known limitations:**

- Which `agent_trigger` tasks a beat started, which sessions are ephemeral and where beats deliver are kept in memory: after a restart, a reply still in flight is recorded as a plain agent message, not outreach.
- Per-item kv records (`arm:<id>`) and daily beat counters are not pruned yet. They are small.
- Outreach attribution by delivery target is per chat: a cron job's post to a chat while a heartbeat beat delivering there is running would also count as outreach.

**Future work:**

- A console view of the agenda. `/heartbeat list` and the file itself cover it for now.
- Suppressing a `noop: true` reply at the harness level. Today the agent is asked to reply `NO_REPLY` with it.
