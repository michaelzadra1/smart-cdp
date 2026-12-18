# AGENTS.md

- Validate changes with `bun run format && bun run format:check && bun run typecheck && bun run test`. `scripts/source-rules.test.ts` enforces zero runtime dependencies, typed `*InPage` programs via `inPageCall`, no source-string CDP calls, visible-Chrome tests, focus rules, no machine-specific paths, and `SKILL.md` link/version sync.
- Keep `README.md` to what the repo is and how to clone it: put usage and setup in `SKILL.md` or `references/` so instructions don't duplicate or drift.
- Test against visible Chrome (matches how the skill avoids headless anti-bot blocks); pass `--headless` only when testing `--headless` itself or a fixture that must not steal OS focus.
- Export every serialized page program as `*InPage` and pass all dependencies as parameters so `scripts/source-rules.test.ts` can verify it runs with a page-only scope chain.
- Keep the skill generic: nothing specific to one machine, Chrome profile, or personal project — users name a profile in their prompt with zero config.
- After editing `extension/`, reload it manually at `chrome://extensions` in each profile that uses it (Chrome blocks programmatic reloads of unpacked extensions).
