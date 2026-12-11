# Heartbeat v2: an agenda the agent keeps and paces itself

Status: design, not built. Applies to the `scheduler` package's heartbeat and a few core hooks. It does not change cron.

## 1. Motivation

Today the heartbeat (`packages/scheduler/src/heartbeat-plugin.ts`, `plugins.heartbeat`) works like this:

- A 60 s timer fires a fixed prompt into the internal session `heartbeat` every `interval` minutes (default 60).
- It skips quiet hours (`excludeWindows`), a busy target, and a profile at its usage limit.
- The prompt is `prompts/heartbeat/HEARTBEAT.md`, or a built-in "review pending tasks … reply HEARTBEAT_OK".
- The reply follows `replyTo` / `backgroundNotify`. `HEARTBEAT_OK` keeps it silent.

The gaps:

1. **No state.** Every beat asks the same question and the agent has to rebuild "what was I keeping an eye on?" from memory. The result is either nothing useful or the same thing repeated.
2. **Fixed pace.** The beat costs a model turn every hour even when nothing is pending, yet is too slow when something is about to happen.
3. **No way to say "come back to this".** When the agent tells someone "I'll check on Friday", nothing makes that happen.
4. **No manners.** Nothing stops the agent from nudging the same person about the same thing every hour, or from carrying on after it was asked to stop.

## 2. Concepts

- **Item**: something the agent is keeping an eye on. It has:
  - **What**: free text, in the agent's own words.
  - **Look again**: a time, a cadence, or both.
  - **Done-when**: optional, in free text. The agent itself judges when it is met.

  Items have no types and no domain fields. How to check, and what to do about it, is left to the agent's tools and judgement. The scheduler only says "it is time to look".
- **Agenda**: the assistant's list of items, kept as one Markdown file.
- **Beat**: one turn in which the agent looks at the items that are due, acts or does nothing, and picks its next wake.
- **Self-pacing**: like Claude Code's `/loop` dynamic mode. Every beat ends with the agent choosing its next wake (a delay, a one-sentence reason, and a noop flag). The scheduler clamps the delay. It never polls on a fixed short interval.
- **Event wake**: something that happens wakes the session it belongs to directly (§7). Examples are a background job finishing, a worker report, or a human message. The heartbeat is for things nobody will tell the agent about.

## 3. The agenda file

There is one file per assistant: `<projectDir>/heartbeat/AGENDA.md`. Items come from every conversation, and the assistant is one being across chats, just like UniQlaw memory.

```markdown
## a7 · Promised Hans the Q4 report by Friday
- look: 2026-12-18 09:00
- done-when: report sent to Hans
- from: telegram:116013788 · agent · 2026-12-12
- log: 12-12 drafted outline
```

The fields:

| Field | Required | Meaning |
|---|---|---|
| Heading | yes | `## <id> · <what>` |
| `look` | yes | An ISO time, `every <n><m\|h\|d\|w>`, or `<time> then every <n>` |
| `done-when` | no | Free text |
| `from` | no | The chat it came from, who added it, and when. Used for etiquette (§8) and to know whose conversation it belongs to |
| `log` | no | The agent's own short notes, newest last; the scheduler keeps only the last 5 |

Any other `- key: value` line is kept as is. Humans may edit the file freely. The scheduler re-reads it on every tick, and its own writes go through a lock with a re-read before writing. A line it cannot parse is left alone and reported to the agent once ("I couldn't read item a9's `look`").

## 4. Agent-facing tools

These are bus tools, available in **every** session, not only the heartbeat one. That way the agent can add an item from any conversation the moment it decides "I should come back to this".

| Tool | Arguments | Effect |
|---|---|---|
| `agenda_add` | `what`, `look`, `done_when?` | Creates an item; `from` is filled in from the calling session. Returns the id |
| `agenda_update` | `id`, any of `what` / `look` / `done_when` / `note` | `note` appends a log line. `look: "now"` makes the item due at once and pulls the next beat forward, subject to the minimum gap |
| `agenda_done` | `id`, `reason` | Removes the item. The reason is kept in a short "recently closed" list for 7 days, so the agent doesn't re-add it |
| `agenda_list` | `due_only?` | Lists the items |
| `heartbeat_next` | `delaySeconds`, `reason`, `noop` | Only meaningful at the end of a beat (§5) |

The system prompt fragment that comes with the tools teaches *when* to add an item, without naming any domain: "When you tell someone you will follow up, when you are waiting for something outside your control, or when something someone said deserves a later check, add an agenda item. Don't ask permission for that."

## 5. The life of a beat

1. **Wake.** The scheduler wakes at the earlier of:
   - the time the agent asked for in `heartbeat_next`;
   - the earliest `look` time among the items.

   Either way, the time is clamped to `[minDelay, maxDelay]` (§6).
2. **Gate, without a model call.** The beat is skipped if:
   - nothing is due and this wake was not one the agent asked for; or
   - it is quiet hours, the target is busy, the profile is at its usage limit, or today's cap is used up.

   A skipped beat costs nothing. The next check is `maxDelay` later or at the next due `look`, whichever is earlier.
3. **Prompt.** The beat's turn gets:
   - the due items in full;
   - a count of the items that are not due;
   - the noop streak;
   - per-chat etiquette state (§8);
   - the standing instruction: "For each due item, decide whether anything needs doing now. Act with your tools, update or close the item, then call `heartbeat_next`. If nothing needs doing, call it with `noop: true`."
4. **Act or noop.** The agent may:
   - check things with any tool;
   - message people;
   - log progress with `agenda_update`;
   - reschedule items with `agenda_update`;
   - close items with `agenda_done`.

   Messages to a person go to the chat the item came from. The preferred route is `agent_trigger`, so that chat's own session, which has the conversational context, does the talking. The other route is `notify`.
5. **Schedule the next wake** with `heartbeat_next`:
   - The `reason` is shown in the console, and in the chat when the operator asks `/heartbeat`.
   - `noop: true` beats post nothing. Consecutive noops collapse into one "quiet ×N" line, and the streak count is kept in kv.
   - If the agent forgets to call `heartbeat_next`, the next delay is double the last one, up to `maxDelay`, and it is logged as a miss.

## 6. Clamps and cost guards

| Setting | Default | Meaning |
|---|---|---|
| `minDelay` | 5 min | Lower bound for any wake, including `look: "now"` |
| `maxDelay` | 2 h | Upper bound: the longest the agenda goes unchecked. Checks with nothing due are free, because no model turn runs |
| `maxBeatsPerDay` | 24 | Beats past this are skipped until local midnight |
| `excludeWindows` | — | Unchanged from today. A beat due during quiet hours runs when they end |
| `profile` / `model` | — | Unchanged from today. A cheap model is usually enough to decide "is anything due worth acting on" |

Two more rules:

- **No idle beats.** A beat with nothing due runs only if the agent asked for it explicitly. A long run of noops therefore costs one turn per agent-chosen delay, and with nothing due, nothing at all.
- **Usage-limit skip.** Kept as today (`fireScheduled`).

## 7. Relationship to cron and to event wakes

- **Cron is unchanged and stays separate.** Cron jobs run at an exact time, have no state, and do a fixed task ("every weekday 08:00, send the digest"). The heartbeat holds state and makes judgement calls ("is anything worth attending to now?"). There is no coupling between the two: no cron-fed items and no shared files. A cron turn has the agenda tools like any other turn, and nothing more.
- **Event wakes stay where they are.** A background job ending, a worker report, a peer answer or a human message all wake the session they concern, through the providers' unsolicited turns or normal input. The heartbeat never polls for them.
- **When an event touches an item,** the woken session updates or closes the item itself with `agenda_update` / `agenda_done`. This is why the tools are in every session.
- **Waiting on an event is still an item.** If the agent is waiting on something that will produce an event, it can still keep an item as a backstop, for example "if no reply by Tuesday, look again".

## 8. Etiquette: following up without being a nuisance

The scheduler cannot know which items involve a person, so these guards attach to **outreach**: a heartbeat-origin message posted to a human chat. Core records each such post per chat, and records whether a human message arrived in that chat after it.

1. **Per-chat minimum gap.** At most one heartbeat-origin message per chat per `outreachGap` (default 12 h), unless the agent sets `urgent: true` on that message. Urgent messages are logged and capped at one a day.
2. **Back off when nobody answers.** After a heartbeat message gets no reply, the beat prompt says so for that chat: "Your last 2 messages to Hans got no reply." After `maxUnanswered` (default 2), further outreach to that chat is held, not sent, until the human writes again. The agent is told this, and should push its items' `look` times later.
3. **"Stop" means stop.** Two ways:
   - A human can say it in plain words ("stop checking on that", "don't remind me about X"). The agent then closes the matching item with `agenda_done`, giving the reason "asked to stop", and saves the preference to memory. The 7-day closed list keeps it from coming back right away.
   - The deterministic chat commands also work: `/heartbeat pause [duration]`, `/heartbeat list`, `/heartbeat drop <id>`.
4. **Quiet hours apply to outreach,** even when a beat itself runs (an urgent check, for example).
5. **Tone.** The prompt fragment asks the agent to:
   - write as it would in the conversation itself;
   - never explain the machinery ("my agenda reminded me…");
   - say nothing when nothing is worth saying.

## 9. Examples, from the agent's side

| Situation | Item the agent adds | What a beat does |
|---|---|---|
| A commitment: "I'll have the Q4 report for you by Friday" | `Promised Hans the Q4 report by Friday` · look: Thu 09:00, then every 4 h · done-when: report sent | Thursday: checks the draft and works on it, or tells Hans early that it will be late |
| Waiting for a reply: the landlord was asked about the lease renewal | `Waiting for the landlord's answer on renewal` · look: in 3 d · done-when: they answer | No answer yet: drafts a polite nudge for Hans to send, then looks again in 4 d |
| A life reminder: the passport expires in March | `Hans's passport expires 2027-03-14; renewal takes ~6 weeks` · look: 2027-01-10 | Raises it once in January, logs that, then backs off unless Hans asks |
| Watching for a change: a price, a web page or the weather | `Flight TPE→NRT on 2/3 was NT$12,400; Hans would buy under 10k` · look: every 1 d · done-when: bought, or 2/1 | Checks the price with web tools: `noop` if it's unchanged; tells Hans if it drops below 10k |
| A companion check-in: "Hans said he's exhausted this week" | `Hans said he's exhausted this week; ask how he's doing` · look: Mon 19:00 · done-when: asked once | Monday evening: asks, in the DM's own session via `agent_trigger`, how the week turned out. One message, then done |
| Engineering (CI): "the release CI is flaky, see if the rerun passes" | `Release CI rerun on PR #41` · look: in 30 min · done-when: green or failed twice | Checks once: reports if it is green or failed again, otherwise looks again in 30 min. If the job was started in a session that will get a completion event, that event usually settles it first |

## 10. Migration

- `plugins.heartbeat.mode` takes `"legacy"` (the default) or `"agenda"`.
- **`legacy`** keeps today's behaviour exactly. The agenda tools and the prompt fragment are not registered.
- **`agenda`** turns on the tools and the fragment. It also changes how existing settings are used:
  - `interval` becomes the default `maxDelay`;
  - the existing `templateFile` text, if present, is added to the beat prompt as standing instructions;
  - `target`, `replyTo`, `profile`, `model` and `excludeWindows` keep their meaning.
- Moving back to `legacy` leaves `AGENDA.md` in place but unused.
- **v2 import:** nothing to migrate. v2 had no item state.

## 11. Size estimate

| Part | Lines (approx.) |
|---|---|
| Agenda file: parse, write, lock, tolerant of human edits | 150 |
| Scheduler: wake computation, clamps, gate, daily cap, streak | 200 |
| Bus tools (`agenda_*`, `heartbeat_next`) and the prompt fragment | 170 |
| Core: per-chat outreach records, unanswered count, held posts, noop collapse | 140 |
| Chat commands (`/heartbeat pause/list/drop`) and the console view | 100 |
| Docs and settings docs | 80 |
| Tests (scheduler clock, file round-trips, etiquette, tools) | 400 |

That is roughly 1,250 lines, about 4 to 5 days of work.

## 12. Open questions

1. **Which session runs beats?**
   - The internal `heartbeat` session (the current default) is clean and cheap, but has no conversational context, so it depends on `agent_trigger` to speak.
   - Running beats in the main DM gives context, but mixes beat turns into the chat's history.
2. **Privacy across chats.** One agenda per assistant means an item added from a group chat is visible to the heartbeat session, which may then act on it elsewhere. Possible approaches:
   - restrict items from group chats to that group;
   - leave out the `from` text of group items when the beat prompt is for another chat.
3. **Telling the human.** Should the agent mention it when it adds a personal item ("I'll check in on Monday")? That is more transparent, but it is also a promise. The proposed default: let the agent decide, with a hint toward saying so for commitments it makes to the person.
4. **What counts as a reply in a group chat:** any human message, or only one from the person the outreach was aimed at?
5. **Several heartbeat targets** (for example, a team assistant): one agenda each, or one shared agenda with an `owner` key?
6. **`urgent` abuse.** Is a daily cap on urgent messages enough, or should urgent outreach need a reason that the operator sees?
