# provider-pi: notes for core / daemon

No core changes were required. Items for other packages:

1. **Daemon registration.** Add `pi: () => import("@uniqlaw/provider-pi")` to the daemon's built-in plugin map
   (not done here: packages/daemon was out of scope for this change).
2. **`PI_CODING_AGENT_DIR` is process-global.** pi's MCP OAuth store reads it directly, so provider-pi sets it to
   `<stateDir>/pi-agent/<instanceId>`. One daemon = one instance, so this is fine; running two instances in one
   process would need pi to accept the dir per session.
3. **User-level skills load by default.** Even with an isolated agent dir, pi discovers Agent Skills from
   `~/.agents/skills` (seen in tests). This matches Claude loading user skills; profiles can opt out with
   `options.skills: false`, or add dirs with `options.skillPaths`. Project-level `.pi/` resources only load with
   `options.trustProject: true` (default false; provider-pi always passes `resolveProjectTrust`).
4. **Credential scoping.** Each session gets its own `ModelRuntime` with an in-memory credential store holding only
   that profile's credential. Provider-scoped env (AWS profile/region/keys, GCP project/location/ADC file, Azure
   endpoint) goes into the stored credential's `env`, which pi reads before `process.env`. Ambient daemon env is
   still a fallback inside pi (e.g. an unset AWS region falls back to `AWS_REGION` of the daemon process).
5. **Bus tools.** If `spec.nativeTools` is given they are registered in-process and MCP is skipped; otherwise
   `spec.mcp` is attached per session via `registerMcpServer` (tool names `mcp__uniqlaw__<tool>`). Bus tools
   bypass the permission gate. pi passes tool schemas to Gemini / Vertex unchanged (`parametersJsonSchema`), and they
   answer 400 to a loop of required `$ref`s: a `before_provider_request` handler opens those first (`forGemini`).
6. **`detach()`** is not implemented: pi runs in-process, so a daemon restart always re-opens from the persisted
   session file (`<stateDir>/pi-sessions/`).
7. **System limits pi leaves open** (arXiv 2612.05657, `src/limits.ts`, `src/jobs.ts`). pi 1.8's bash tool has no
   default timeout (a hung command blocks the turn forever) and on a timeout it can only kill the process tree.
   provider-pi runs every bash call as a job of a per-session registry, through pi's own `operations` hook (pi still
   builds env, cwd and output): each job is its own process group with a log file under
   `<stateDir>/pi-jobs/<session>/`.
   - A call still running after `options.bashTimeoutSec` (default 120 s; the model's own `timeout` overrides it)
     moves to the background instead of being killed: the result has the output so far, the job id and how to use
     `bash_output` / `bash_kill`. `run_in_background: true` starts one there at once.
   - No call blocks the turn longer than `options.bashForegroundMaxSec` (default 600 s), whatever `timeout` the model
     gives: it moves to the background then (the `timeout` parameter says so).
   - `options.bashMaxTimeoutSec` (default 1800 s) is the hard maximum per job, foreground or background: the group
     is killed and the model is told (the call's error, or a note).
   - `options.bashMaxJobs` (default 4) background jobs at once: `run_in_background` past it is refused, a call
     reaching its timeout is killed instead. `options.bashJobOutputMaxBytes` (default 16 MB) per log; the rest is
     read and dropped, never blocking the job.
   - When a background job ends and the model has not seen it end (via `bash_output` / `bash_kill`), the model is
     told at once, as the other providers' agents are about their own background tasks (`options.bashWakeOnJobEnd`,
     default true). Endings within 1 s go out as one note:
     `[Background jobs: job bg-1 (`cmd`) exited with code 0 after 312s; …]`.
     - Mid-turn: the note is steered into the running turn (pi delivers it before the next model call and keeps the
       run going for it). A note steered just as the run ended is sent again in a wake; after an interrupt it waits
       for the next input instead.
     - Idle: the provider emits `unsolicited_turn` (source `background`) and prompts pi with the note, prefixed
       "[UniQlaw: background job update. This is not a message from the user.]". Core gives the turn the origin
       system/background and routes its reply by `backgroundNotify` (`NO_REPLY` keeps it silent). Input arriving
       while that turn runs joins it as a steer.
     - No rate limit (none of the other providers has one); closing the session cancels a pending wake.
     - `bashWakeOnJobEnd: false`: the note is added to the session's next input or steer, after its text.
   - A foreground call returns once its shell exited and the output went quiet (150 ms), as pi's own bash does. If
     processes the shell started still hold the output open (`cmd &`, a daemon), they are not dropped: they stay
     tracked as a background job (the result names it), their later output goes to its log, and bash_output,
     bash_kill, the hard max and close reach them. Past `bashMaxJobs` they are killed instead, and the result says so.
     A job's log stays open until its pipes really close (pi's bash, by contrast, drops output written after that
     quiet spell).
   - A job counts as running while its shell runs or while processes it started still hold its output open (the
     group is still in use), so `bash_kill`, the hard max and close reach those too. A non-positive `timeout` is
     refused (as pi does). Ended background jobs the model has seen are pruned past 8, with their logs.
   - Interrupt kills the foreground command only; background jobs keep running. Closing the session kills every job
     (SIGTERM, SIGKILL after 2 s) and removes the logs; a process `exit` hook SIGKILLs what is left. Jobs do not
     survive a daemon restart (pi runs in-process). Each running job writes `<id>.group.json` (pgid, the leader's
     `/proc/<pid>/stat` start time, boot id, owner daemon pid + start time) next to its log; it is removed when the
     job ends. A provider starting up reaps markers whose owner daemon is gone: it SIGKILLs the group only if the
     leader is still the recorded process (same start time and boot; never a reused pid), then deletes the marker
     and log. A group whose leader already exited (a lingering child) is not killed by the reaper.
   - Permissions: `bash_output` is read-only (always allowed); `bash_kill` can only reach jobs this session started,
     each from a bash call the gate already let through, so it needs no approval of its own. `denyTools` still
     applies to both, and neither exists when `bash` is excluded (strict / locked / denied). The approval summary
     shows `bash (background): …` for `run_in_background`. Core needs no change: the judge only sees calls the
     gate asks about, and pi does not claim `capabilities.toolPolicy`, so core already refuses channel tool policies.
   - `options.bashBackground: false` keeps pi's plain bash tool with the two timeouts (killed at the timeout).
   For images, pi already resizes each image to 4.5 MB base64, but it never enforces a request-wide budget
   (`inputLimits.maxRequestBytes` / `images.maxPerRequest` are declared and never read), so screenshots pile up past
   providers' ~30 MB request cap. provider-pi lowers the per-image target through `model.inputLimits`
   (`options.imageMaxBytes`, default 750 000; re-applied on `setModel`). It also adds a `context` hook that keeps
   each request's images under `options.requestImageBytes` (default 20 MB): the oldest images are replaced with a
   text note until the total is back to 3/4 of the budget, and they stay out so the prompt-cache prefix is stable.
   It works on pi's per-request copy, so the history keeps them. Evictions are keyed on the message (tool call id /
   timestamp), so re-reading an evicted file gets through. `0` turns an image limit off; `bashTimeoutSec: 0` falls
   back to the maximum, and only both bash options at 0 restore pi's wait-forever behaviour.
