import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractTranscripts,
  markAudit,
  readAuditState,
  resolveSince,
  runsProbe,
} from "./extract";

test("runsProbe counts commands that run smart-cdp's probe.ts, not ones that read or mention a probe.ts", () => {
  const runs = [
    "bun smart-cdp/scripts/probe.ts --once <<'JS'\nreturn 1\nJS",
    'cd /tmp; bun "$SKILL/scripts/probe.ts" --once -e "return 1"',
    "bun --env-file .env ~/.claude/skills/smart-cdp/scripts/probe.ts --once",
    "bun \\\n  smart-cdp/scripts/probe.ts --once",
    'P="/skills/smart-cdp/scripts/probe.ts"\nbun "$P" --once',
    "P=/skills/smart-cdp/scripts/probe.ts; bun run $P --once",
  ];
  const others = [
    "cat smart-cdp/scripts/probe.ts",
    "bun test && grep -n click smart-cdp/scripts/probe.ts",
    "bun check smart-cdp/scripts/probe.ts",
    "cat > probe.ts <<'E'\nexport {}\nE\nbun probe.ts",
    "bun scripts/member.probe.ts",
    "P=/skills/smart-cdp/scripts/probe.ts; wc -l $P",
    undefined,
  ];
  expect(runs.filter((command) => !runsProbe(command))).toEqual([]);
  expect(others.filter(runsProbe)).toEqual([]);
});

test("resolveSince falls back to git-head, then uses saved watermark state, and honors --since overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "smart-cdp-audit-state-"));
  const statePath = join(dir, "state.json");
  try {
    const first = await resolveSince({ statePath });
    expect(first.source).toBe("git-head");
    expect(Number.isNaN(first.sinceMs)).toBe(false);

    const saved = await markAudit({
      at: "2026-12-20T16:30:00.000Z",
      note: "first audit",
      statePath,
    });
    expect(saved.lastAuditAt).toBe("2026-12-20T16:30:00.000Z");
    expect(saved.history?.length).toBe(1);

    const loaded = await readAuditState(statePath);
    expect(loaded?.lastAuditAt).toBe("2026-12-20T16:30:00.000Z");

    const fromState = await resolveSince({ statePath });
    expect(fromState.source).toBe("state");
    expect(fromState.since).toBe("2026-12-20T16:30:00.000Z");

    const fromIso = await resolveSince({
      sinceFlag: "2026-12-21T00:00:00Z",
      statePath,
    });
    expect(fromIso.source).toBe("flag");
    expect(fromIso.since).toBe("2026-12-21T00:00:00.000Z");

    const fromRef = await resolveSince({ sinceFlag: "HEAD", statePath });
    expect(fromRef.source).toBe("flag");
    expect(fromRef.since).toBe(first.since);

    await expect(markAudit({ at: "not-a-date", statePath })).rejects.toThrow(
      /invalid ISO timestamp/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extractTranscripts filters per-event timestamps, resolves full commands and task logs, and respects excludes", async () => {
  const root = await mkdtemp(join(tmpdir(), "smart-cdp-audit-fixture-"));
  const claudeDir = join(root, "claude");
  const agyDir = join(root, "agy");
  const outDir = join(root, "out");
  const statePath = join(root, "state.json");
  try {
    await mkdir(join(claudeDir, "proj-a"), { recursive: true });
    await mkdir(join(agyDir, "conv-keep", ".system_generated", "logs"), {
      recursive: true,
    });
    await mkdir(join(agyDir, "conv-keep", ".system_generated", "tasks"), {
      recursive: true,
    });
    await mkdir(join(agyDir, "conv-skip", ".system_generated", "logs"), {
      recursive: true,
    });
    await mkdir(join(agyDir, "conv-skill-only", ".system_generated", "logs"), {
      recursive: true,
    });

    // Claude session spanning before and after cutoff: only post-cutoff probe should appear.
    const claudeLines = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-19T10:00:00Z",
        message: { content: "Check login page with smart-cdp" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-19T10:01:00Z",
        message: {
          content: [
            {
              type: "tool_use",
              id: "old-tool",
              name: "Bash",
              input: {
                command: "bun smart-cdp/scripts/probe.ts --once -e 'return 1'",
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-19T10:01:05Z",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "old-tool",
              is_error: true,
              content: "OLD_ERROR_SHOULD_NOT_APPEAR",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-21T12:00:00Z",
        message: {
          content: [
            {
              type: "tool_use",
              id: "new-tool",
              name: "Bash",
              input: {
                command:
                  "bun smart-cdp/scripts/probe.ts --once -e 'await click(\"#go\")'",
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-21T12:00:10Z",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "new-tool",
              is_error: true,
              content: "click timed out after 10000ms: #go matched no element",
            },
          ],
        },
      }),
    ];
    await writeFile(
      join(claudeDir, "proj-a", "sess-1.jsonl"),
      `${claudeLines.join("\n")}\n`
    );

    // Claude session with ONLY pre-cutoff probe calls (recent mtime, should be ignored).
    await writeFile(
      join(claudeDir, "proj-a", "sess-old.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-18T10:00:00Z",
        message: {
          content: [
            {
              type: "tool_use",
              id: "stale",
              name: "Bash",
              input: { command: "bun smart-cdp/scripts/probe.ts --once" },
            },
          ],
        },
      })}\n`
    );

    // A session that reads smart-cdp's source, with no probe run.
    await writeFile(
      join(claudeDir, "proj-a", "sess-reader.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-21T12:00:00Z",
        message: {
          content: [
            {
              type: "tool_use",
              id: "read",
              name: "Read",
              input: { file_path: "/x/smart-cdp/scripts/probe.ts" },
            },
            {
              type: "tool_use",
              id: "grep",
              name: "Bash",
              input: { command: "grep -n click smart-cdp/scripts/probe.ts" },
            },
          ],
        },
      })}\n`
    );

    // Antigravity session with truncated command + backgrounded task log containing an error.
    const agyCompact = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-21T13:00:00Z",
        content: "Inspect dashboard with smart-cdp",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-21T13:00:05Z",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "bun smart-cdp/scripts/probe.ts ..." },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-12-21T13:00:15Z",
        content:
          "Tool is running as a background task with task id: conv-keep/task-2\nTask logs are available at: .../task-2.log",
      }),
    ];
    const agyFull = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-21T13:00:05Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine:
                "bun smart-cdp/scripts/probe.ts --once -e 'FULL_UNTRUNCATED_PROBE_CMD'",
            },
          },
        ],
      }),
    ];
    await writeFile(
      join(
        agyDir,
        "conv-keep",
        ".system_generated",
        "logs",
        "transcript.jsonl"
      ),
      `${agyCompact.join("\n")}\n`
    );
    await writeFile(
      join(
        agyDir,
        "conv-keep",
        ".system_generated",
        "logs",
        "transcript_full.jsonl"
      ),
      `${agyFull.join("\n")}\n`
    );
    await writeFile(
      join(agyDir, "conv-keep", ".system_generated", "tasks", "task-2.log"),
      "Owned Chrome pid=123\nwaitFor timed out after 15000ms on https://example.com\n"
    );

    // Antigravity session excluded by --exclude.
    await writeFile(
      join(
        agyDir,
        "conv-skip",
        ".system_generated",
        "logs",
        "transcript.jsonl"
      ),
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-21T14:00:00Z",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "bun smart-cdp/scripts/probe.ts --once" },
          },
        ],
      })}\n`
    );

    // Antigravity session mentioning only SKILL.md (not probe.ts): should be ignored.
    await writeFile(
      join(
        agyDir,
        "conv-skill-only",
        ".system_generated",
        "logs",
        "transcript.jsonl"
      ),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-21T14:00:00Z",
        content: "Available skills: smart-cdp (/path/smart-cdp/SKILL.md)",
      })}\n`
    );

    const summary = await extractTranscripts({
      outDir,
      sinceFlag: "2026-12-20T00:00:00Z",
      statePath,
      exclude: ["conv-skip"],
      claudeDir,
      agyDir,
    });

    expect(summary.claudeSessions).toBe(1);
    expect(summary.antigravitySessions).toBe(1);
    expect(summary.totalProbeCalls).toBe(2);
    expect(summary.totalErrorLike).toBe(2);

    const claudeSession = summary.sessions.find((s) => s.source === "claude");
    const agySession = summary.sessions.find((s) => s.source === "antigravity");
    expect(claudeSession).toBeDefined();
    expect(agySession).toBeDefined();
    expect(agySession?.taskLogsResolved).toBe(1);

    const claudeMd = await readFile(claudeSession?.outFile ?? "", "utf8");
    expect(claudeMd).toContain('await click("#go")');
    expect(claudeMd).toContain("took 10.0s, is_error=true");
    expect(claudeMd).not.toContain("OLD_ERROR_SHOULD_NOT_APPEAR");

    const agyMd = await readFile(agySession?.outFile ?? "", "utf8");
    expect(agyMd).toContain("FULL_UNTRUNCATED_PROBE_CMD");
    expect(agyMd).toContain("Inlined task-2.log");
    expect(agyMd).toContain("waitFor timed out after 15000ms");

    const indexMd = await readFile(join(outDir, "INDEX.md"), "utf8");
    expect(indexMd).toContain(`mark --at ${summary.scanStartedAt}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
