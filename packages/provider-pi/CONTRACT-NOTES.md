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
   bypass the permission gate.
6. **`detach()`** is not implemented: pi runs in-process, so a daemon restart always re-opens from the persisted
   session file (`<stateDir>/pi-sessions/`).
7. **System limits pi leaves open** (arXiv 2612.05657, `src/limits.ts`). pi 1.8's bash tool has no default timeout,
   so a hung command blocks the turn forever. provider-pi wraps it: `options.bashTimeoutSec` (default 300) applies
   when the model gives no `timeout`, and `options.bashMaxTimeoutSec` (default 1800) caps any timeout. pi kills the
   process tree and returns the partial output; the result says which limit was hit and how to ask for more.
   For images, pi already resizes each image to 4.5 MB base64, but it never enforces a request-wide budget
   (`inputLimits.maxRequestBytes` / `images.maxPerRequest` are declared and never read), so screenshots pile up past
   providers' ~30 MB request cap. provider-pi lowers the per-image target through `model.inputLimits`
   (`options.imageMaxBytes`, default 750 000; re-applied on `setModel`). It also adds a `context` hook that keeps
   each request's images under `options.requestImageBytes` (default 20 MB): the oldest images are replaced with a
   text note until the total is back to 3/4 of the budget, and they stay out so the prompt-cache prefix is stable.
   It works on pi's per-request copy, so the history keeps them. Evictions are keyed on the message (tool call id /
   timestamp), so re-reading an evicted file gets through. `0` turns an image limit off; `bashTimeoutSec: 0` falls
   back to the maximum, and only both bash options at 0 restore pi's wait-forever behaviour.
