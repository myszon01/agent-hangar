# Draft: feature request for Codex (not sent)

A draft for the maintainer to send, or not, to the Codex project. Hangar doesn't post it
([architecture 6.13](../architecture.md#613-account-usage)).

---

**Title:** Expose the plan's rate-limit snapshot in the `notify` payload (or a documented command)

**What we'd like.** The `rate_limits` snapshot Codex already has after each turn (`primary` and `secondary` with
`used_percent`, `window_minutes` and `resets_at`, and `plan_type`) in a documented place a local tool can read
without parsing the session log. Either of these would do:

1. **In the `notify` payload** of `agent-turn-complete`, as an optional `rate-limits` field with the same shape
   as `RateLimitSnapshot` (`codex-rs/protocol`), omitted when there is none (an API-key sign-in). Tools that run
   `notify` already get it with no extra process or file access.
2. **A documented command** such as `codex usage --json` that prints the latest snapshot for the signed-in
   account and exits, without starting a session.

**Why.** Tools that run several Codex sessions side by side (dashboards, terminal multiplexers) want to warn
before a plan window runs out. Today the only local source is the `token_count` event in
`~/.codex/sessions/.../rollout-*.jsonl`. That file also holds the whole conversation, so reading it at all is more
than such a tool should need, and its format isn't documented, so it can change in any release.

**What we'd keep as it is.** No new network calls and no credentials: only what Codex has already received. The
field would be optional and versioned like the rest of the `notify` payload.

**Context.** Agent Hangar reads the snapshot from the session log today, off by default, gated on the Codex
versions it was tested with (0.180.x), keeping only those numbers and dropping every other line at once. A
documented source would let it drop the log reader and the version gate.
