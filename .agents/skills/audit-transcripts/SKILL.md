---
name: audit-transcripts
description: >-
  Audits local Claude Code and Antigravity transcripts since the last recorded
  audit timestamp (or latest commit) to find smart-cdp errors, retries, doc
  gaps, and recurring boilerplate, then turns confirmed findings into tested
  repo improvements. Use when asked to review recent transcripts for smart-cdp
  issues, see how agents used smart-cdp lately, or iterate on this repo from
  recent runs.
metadata:
  author: Michael Zadra
  version: "1.0.0"
---

# Audit smart-cdp transcripts

Inspect recent Claude Code and Antigravity transcripts for real `smart-cdp`
failures, misleading errors, doc gaps, and repeated agent workarounds, then fix
the confirmed ones in this repo and advance the local audit watermark.

## Gotchas

- **Filter per event, not by file mtime alone.** Multi-day conversations often
  have a recent mtime while most of their `probe.ts` calls predate the last
  commit. Always use the bundled extractor (`scripts/extract.ts`), which filters
  individual Claude `timestamp` and Antigravity `created_at` entries against
  the cutoff.
- **Backgrounded Antigravity probes hide errors in `task-*.log`.** When a probe
  runs past the sync wait window, `transcript.jsonl` records only the
  background-task notice; the extractor inlines referenced `task-*.log` files
  automatically.
- **A probe that succeeded can still show a defect.** Compare each call's
  `took Ns` with the timeouts in its code: a time that matches one is a wait
  that never ended, and only its duration shows it.
- **Keep the watermark out of git.** State lives per machine in
  `~/.local/state/smart-cdp-audit/state.json` (overridable with `--state` or
  `SMART_CDP_AUDIT_STATE`), falling back to `git log -1 --format=%cI` on the
  first run. Advance it only after the audit finishes, using the extraction's
  `scanStartedAt` timestamp so transcripts written mid-audit are not missed next
  time.
- **Separate `smart-cdp` defects from external noise.** Skip target-site
  outages, missing user auth/permissions, agent JS typos, and already-fixed
  issues (`git log` and current `scripts/` are the source of truth).
- **Keep `smart-cdp` generic and lean.** Follow the repo's `AGENTS.md`:
  zero runtime dependencies, typed `*InPage` exports via `inPageCall`, no
  site-specific API wrappers (Slack/Snowflake/etc. belong in `references/`),
  and no machine-specific paths.

## Workflow

1. **Extract post-cutoff transcripts.** Run the bundled extractor from the repo
   root, passing `--exclude <current-conversation-id>` so this session is
   skipped (add `--since <iso|git-ref>` only if the user asks for a custom
   range):

   ```sh
   bun .agents/skills/audit-transcripts/scripts/extract.ts --exclude "<current-id>"
   ```

   Run with `--help` to inspect all flags (`status`, `mark`, `--out`,
   `--since`, `--json`).

2. **Short-circuit if nothing new ran.** If `totalProbeCalls` is `0`, report the
   cutoff and source (`state` or `git-head`), advance the watermark to
   `scanStartedAt`, and stop.

3. **Analyze extracted sessions.** Read `INDEX.md` and the per-session extracts
   in `outDir`. When more than ~5 sessions match, fan out across parallel
   read-only subagents (on a fast/low-cost model) grouped by source/size,
   asking each for exact errors, flags, retries, workarounds, and repeated
   boilerplate.

4. **Verify against current code and triage.** Check every candidate finding
   against `scripts/`, `SKILL.md`, `references/`, and recent commits so you
   only act on issues still present on `HEAD`. Classify each finding as:
   - **Fix:** reproducible bug, missing ARIA/DOM coverage, misleading error or
     doc claim, or generic boilerplate repeated across multiple sessions.
   - **Skip:** external/site issue, agent mistake unrelated to `smart-cdp`, or
     one-off helper that would bloat `PageContext`.

5. **Implement and validate** (or report first if the user asked for analysis
   only):
   - Apply focused fixes to `scripts/`, `SKILL.md`, and `references/`.
   - Bump `version` together in `package.json` and `SKILL.md` when behavior or
     helpers change.
   - Add unit tests and visible-Chrome integration tests covering every fix.
   - Run the full check once:
     `bun run format && bun run format:check && bun run typecheck && bun run test`.

6. **Advance the watermark.** Once the audit (and any fixes) is done, record
   `scanStartedAt` from step 1 so the next run picks up cleanly from here:

   ```sh
   bun .agents/skills/audit-transcripts/scripts/extract.ts mark --at "<scanStartedAt>" --note "<short summary>"
   ```

   Leave changes uncommitted unless the user asks to commit or push.
