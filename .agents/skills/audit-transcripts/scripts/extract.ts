#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import type { Dirent } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

export type AuditHistoryEntry = {
  auditedAt: string;
  recordedAt: string;
  note?: string;
};

export type AuditState = {
  lastAuditAt: string;
  updatedAt: string;
  note?: string;
  history?: AuditHistoryEntry[];
};

export type ResolvedSince = {
  since: string;
  sinceMs: number;
  source: "flag" | "state" | "git-head";
  statePath: string;
};

export type ExtractedSession = {
  source: "claude" | "antigravity";
  id: string;
  label: string;
  modifiedAt: string;
  probeCalls: number;
  errorLike: number;
  taskLogsResolved: number;
  firstUser: string;
  outFile: string;
};

export type ExtractSummary = {
  since: string;
  sinceSource: ResolvedSince["source"];
  scanStartedAt: string;
  statePath: string;
  outDir: string;
  claudeSessions: number;
  antigravitySessions: number;
  totalProbeCalls: number;
  totalErrorLike: number;
  sessions: ExtractedSession[];
};

const PROBE_MARKER = /probe\.ts/;
/** Longer than 95% of probe commands, so an extract shows the whole probe. */
const COMMAND_CHARS = 4000;
const ERROR_SIGNAL =
  /Error:|timed out|exited with code [1-9]|Exit code [1-9]|CdpProtocolError|Unanswered CDP|Lost the browser|is busy:|Cannot |Failed|Timeout|ECONNREFUSED|matched no element|No node found/i;
const COMMENTARY_SIGNAL =
  /probe\.ts|smart-cdp|cdp|timeout|timed out|hang|stuck|error|failed|blocked|personal|extension|session|click|waitFor|snapshot|goto|settle|viewport|iframe|download/i;
const TASK_LOG_RE = /task-(\d+)\.log|task id:\s*[a-f0-9-]+\/task-(\d+)/i;

const USAGE = `Usage:
  bun .agents/skills/audit-transcripts/scripts/extract.ts [options]
  bun .agents/skills/audit-transcripts/scripts/extract.ts status [--state <path>]
  bun .agents/skills/audit-transcripts/scripts/extract.ts mark [--at <iso>] [--note <text>] [--state <path>]

Extracts post-cutoff smart-cdp probe calls, errors, and background task logs
from local Claude Code and Antigravity transcripts.

Options:
  --out <dir>         Directory for INDEX.md and per-session extracts (default: temp dir)
  --since <iso|ref>   Override cutoff with an ISO timestamp or git commit/ref
  --state <path>      Override watermark state file (default: ~/.local/state/smart-cdp-audit/state.json)
  --exclude <id>      Skip a conversation or session ID (repeatable)
  --claude-dir <dir>  Override Claude projects transcript directory
  --agy-dir <dir>     Override Antigravity brain directory
  --json              Output JSON summary only
  --help              Show this help

Mark options:
  --at <iso>          Timestamp to record (use scanStartedAt from extraction; default: now)
  --note <text>       Optional short note stored in audit history`;

export function defaultStatePath(): string {
  if (process.env.SMART_CDP_AUDIT_STATE)
    return resolve(process.env.SMART_CDP_AUDIT_STATE);
  const stateHome =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "smart-cdp-audit", "state.json");
}

export async function readAuditState(
  statePath = defaultStatePath()
): Promise<AuditState | null> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<AuditState>;
    if (typeof parsed.lastAuditAt !== "string") return null;
    if (Number.isNaN(Date.parse(parsed.lastAuditAt))) return null;
    return {
      lastAuditAt: parsed.lastAuditAt,
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : parsed.lastAuditAt,
      ...(typeof parsed.note === "string" ? { note: parsed.note } : {}),
      ...(Array.isArray(parsed.history) ? { history: parsed.history } : {}),
    };
  } catch {
    return null;
  }
}

export async function markAudit({
  at = new Date().toISOString(),
  note,
  statePath = defaultStatePath(),
}: {
  at?: string;
  note?: string;
  statePath?: string;
} = {}): Promise<AuditState> {
  const parsed = Date.parse(at);
  if (Number.isNaN(parsed))
    throw new Error(`mark: invalid ISO timestamp ${JSON.stringify(at)}`);
  const iso = new Date(parsed).toISOString();
  const prev = await readAuditState(statePath);
  const recordedAt = new Date().toISOString();
  const entry: AuditHistoryEntry = {
    auditedAt: iso,
    recordedAt,
    ...(note ? { note } : {}),
  };
  const history = [...(prev?.history ?? []), entry].slice(-20);
  const next: AuditState = {
    lastAuditAt: iso,
    updatedAt: recordedAt,
    ...(note ? { note } : {}),
    history,
  };
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o600,
  });
  return next;
}

function gitCommitIso(ref = "HEAD", cwd = process.cwd()): string {
  const out = execFileSync("git", ["log", "-1", "--format=%cI", ref], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!out || Number.isNaN(Date.parse(out)))
    throw new Error(`Could not resolve git commit timestamp for ${ref}`);
  return new Date(Date.parse(out)).toISOString();
}

export async function resolveSince({
  sinceFlag,
  statePath = defaultStatePath(),
  cwd = process.cwd(),
}: {
  sinceFlag?: string;
  statePath?: string;
  cwd?: string;
} = {}): Promise<ResolvedSince> {
  if (sinceFlag) {
    const ms = Date.parse(sinceFlag);
    if (!Number.isNaN(ms)) {
      return {
        since: new Date(ms).toISOString(),
        sinceMs: ms,
        source: "flag",
        statePath,
      };
    }
    try {
      const iso = gitCommitIso(sinceFlag, cwd);
      return {
        since: iso,
        sinceMs: Date.parse(iso),
        source: "flag",
        statePath,
      };
    } catch {
      throw new Error(
        `--since ${JSON.stringify(sinceFlag)} is neither a valid ISO timestamp nor a git ref`
      );
    }
  }
  const state = await readAuditState(statePath);
  if (state) {
    return {
      since: state.lastAuditAt,
      sinceMs: Date.parse(state.lastAuditAt),
      source: "state",
      statePath,
    };
  }
  const iso = gitCommitIso("HEAD", cwd);
  return {
    since: iso,
    sinceMs: Date.parse(iso),
    source: "git-head",
    statePath,
  };
}

function clip(value: string, max = 1400): string {
  if (value.length <= max) return value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n... [truncated ${value.length - max} chars] ...\n${value.slice(-half)}`;
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function isAfterCutoff(raw: unknown, sinceMs: number): boolean {
  const ms = parseIsoMs(raw);
  return ms === null || ms >= sinceMs;
}

/**
 * Whether a tool call's shell command runs smart-cdp's probe.ts, by path or
 * through a variable (`P=…/scripts/probe.ts; bun "$P"`). Reading, editing or
 * mentioning the file does not count, nor does another project's probe.ts.
 */
export function runsProbe(command: unknown): command is string {
  if (typeof command !== "string") return false;
  const line = command.replace(/\\\n/g, " ");
  const scripts = ["scripts/probe\\.ts"];
  for (const [, name] of line.matchAll(
    /\b(\w+)=["']?[^\s"';]*scripts\/probe\.ts/g
  ))
    scripts.push(`\\$\\{?${name}\\b`);
  return new RegExp(
    `\\bbun\\s+(?!(?:test|check|lint|fmt|build)\\b)[^;|&\\n]*(?:${scripts.join("|")})`
  ).test(line);
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

async function walkJsonlFiles(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  const subdirs: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) subdirs.push(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
  }
  if (subdirs.length) {
    const nested = await Promise.all(subdirs.map(walkJsonlFiles));
    for (const group of nested) files.push(...group);
  }
  return files;
}

type ClaudeToolEvent = {
  kind: "tool";
  at: string;
  name: string;
  cmd: string;
  result: string | null;
  isError: boolean;
  /** Seconds from the call to its result. */
  seconds?: number;
};

type ClaudeNoteEvent = {
  kind: "user" | "assistant";
  at: string;
  text: string;
};

type ClaudeEvent = ClaudeToolEvent | ClaudeNoteEvent;

function parseClaudeTranscript(text: string, sinceMs: number) {
  let firstUser = "";
  const events: ClaudeEvent[] = [];
  const toolById = new Map<string, ClaudeToolEvent>();

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = obj.type;
    const msg = obj.message;
    if (typeof msg !== "object" || msg === null) continue;
    const content = (msg as { content?: unknown }).content;
    const at = typeof obj.timestamp === "string" ? obj.timestamp : "";
    const recent = isAfterCutoff(at, sinceMs);

    if (type === "user") {
      if (typeof content === "string") {
        const trimmed = content.trim();
        if (
          !firstUser &&
          trimmed &&
          !/^<(?:local-command-|command-|system-reminder)/.test(trimmed)
        ) {
          firstUser = trimmed.slice(0, 400);
        }
        if (recent && COMMENTARY_SIGNAL.test(content)) {
          events.push({ kind: "user", at, text: clip(content, 800) });
        }
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (typeof rawBlock !== "object" || rawBlock === null) continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "text" && typeof block.text === "string") {
            if (
              !firstUser &&
              block.text.trim() &&
              !block.text.trimStart().startsWith("<")
            ) {
              firstUser = block.text.trim().slice(0, 400);
            }
          } else if (
            block.type === "tool_result" &&
            typeof block.tool_use_id === "string"
          ) {
            const rec = toolById.get(block.tool_use_id);
            if (!rec) continue;
            let resText = "";
            if (typeof block.content === "string") {
              resText = block.content;
            } else if (Array.isArray(block.content)) {
              resText = block.content
                .map((item) =>
                  typeof item === "object" &&
                  item !== null &&
                  typeof (item as { text?: unknown }).text === "string"
                    ? (item as { text: string }).text
                    : ""
                )
                .filter(Boolean)
                .join("\n");
            }
            rec.result = clip(resText, 1600);
            rec.isError = Boolean(block.is_error);
            const ms = Date.parse(at) - Date.parse(rec.at);
            if (!Number.isNaN(ms)) rec.seconds = ms / 1000;
          }
        }
      }
    } else if (type === "assistant" && Array.isArray(content) && recent) {
      for (const rawBlock of content) {
        if (typeof rawBlock !== "object" || rawBlock === null) continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "text" && typeof block.text === "string") {
          if (COMMENTARY_SIGNAL.test(block.text)) {
            events.push({ kind: "assistant", at, text: clip(block.text, 800) });
          }
        } else if (block.type === "tool_use") {
          const name = typeof block.name === "string" ? block.name : "tool";
          const cmd = (block.input as { command?: unknown } | null)?.command;
          if (!runsProbe(cmd)) continue;
          const rec: ClaudeToolEvent = {
            kind: "tool",
            at,
            name,
            cmd: clip(cmd, COMMAND_CHARS),
            result: null,
            isError: false,
          };
          if (typeof block.id === "string") toolById.set(block.id, rec);
          events.push(rec);
        }
      }
    }
  }

  const tools = events.filter((e): e is ClaudeToolEvent => e.kind === "tool");
  const errors = tools.filter(
    (e) => e.isError || (e.result !== null && ERROR_SIGNAL.test(e.result))
  );
  return { firstUser, events, probeCalls: tools.length, errors: errors.length };
}

type AgyToolCall = {
  kind: "tool_call";
  step: string;
  at: string;
  name: string;
  cmd: string;
};

type AgyToolResult = {
  kind: "tool_result";
  step: string;
  at: string;
  exitCode: string | number | null;
  text: string;
  taskLog?: { name: string; content: string };
};

type AgyNote = {
  kind: "user" | "assistant";
  step: string;
  at: string;
  text: string;
};

type AgyEvent = AgyToolCall | AgyToolResult | AgyNote;

async function parseAgyTranscript(
  transcriptPath: string,
  sinceMs: number,
  preloadedRaw?: string
): Promise<{
  firstUser: string;
  events: AgyEvent[];
  probeCalls: number;
  errors: number;
  taskLogsResolved: number;
}> {
  const raw = preloadedRaw ?? (await readFile(transcriptPath, "utf8"));
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* ignore malformed line */
    }
  }

  const fullMap = new Map<string, Record<string, unknown>>();
  const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
  try {
    const fullRaw = await readFile(fullPath, "utf8");
    for (const line of fullRaw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (obj.step_index !== undefined) {
          fullMap.set(String(obj.step_index), obj);
        }
      } catch {
        /* ignore malformed line */
      }
    }
  } catch {
    /* transcript_full.jsonl is optional */
  }

  const tasksDir = join(dirname(dirname(transcriptPath)), "tasks");
  const taskLogCache = new Map<string, string | null>();
  const readTaskLog = async (num: string): Promise<string | null> => {
    if (taskLogCache.has(num)) return taskLogCache.get(num) ?? null;
    try {
      const content = await readFile(join(tasksDir, `task-${num}.log`), "utf8");
      taskLogCache.set(num, content);
      return content;
    } catch {
      taskLogCache.set(num, null);
      return null;
    }
  };

  let firstUser = "";
  const events: AgyEvent[] = [];
  const probeRowIndices: number[] = [];
  let taskLogsResolved = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const type = typeof row.type === "string" ? row.type : "";
    const step =
      row.step_index !== undefined ? String(row.step_index) : String(i);
    const at = typeof row.created_at === "string" ? row.created_at : "";
    const recent = isAfterCutoff(at, sinceMs);

    if (type === "USER_INPUT") {
      const content = typeof row.content === "string" ? row.content : "";
      if (!firstUser && content.trim())
        firstUser = content.trim().slice(0, 400);
      if (recent && content.trim()) {
        events.push({ kind: "user", step, at, text: clip(content, 800) });
      }
    } else if (type === "PLANNER_RESPONSE" && recent) {
      const content = typeof row.content === "string" ? row.content : "";
      if (content && COMMENTARY_SIGNAL.test(content)) {
        events.push({ kind: "assistant", step, at, text: clip(content, 800) });
      }
      const fullRow = fullMap.get(step) ?? row;
      const toolCalls = Array.isArray(fullRow.tool_calls)
        ? fullRow.tool_calls
        : Array.isArray(row.tool_calls)
          ? row.tool_calls
          : [];
      for (const rawTc of toolCalls) {
        if (typeof rawTc !== "object" || rawTc === null) continue;
        const tc = rawTc as { name?: unknown; args?: Record<string, unknown> };
        const name = typeof tc.name === "string" ? tc.name : "tool";
        const cmd = tc.args?.CommandLine;
        if (!runsProbe(cmd)) continue;
        events.push({
          kind: "tool_call",
          step,
          at,
          name,
          cmd: clip(cmd, COMMAND_CHARS),
        });
        probeRowIndices.push(i);
      }
    } else if (
      recent &&
      (type === "RUN_COMMAND" ||
        type === "GENERIC" ||
        type === "COMMAND_STATUS" ||
        "exit_code" in row)
    ) {
      const fullRow = fullMap.get(step) ?? row;
      const content =
        typeof fullRow.content === "string"
          ? fullRow.content
          : typeof row.content === "string"
            ? row.content
            : "";
      const nearProbe = probeRowIndices.some((pi) => i > pi && i - pi <= 6);
      if (
        !nearProbe &&
        !PROBE_MARKER.test(content) &&
        !content.includes("Claimed browser") &&
        !content.includes("Owned Chrome") &&
        !content.includes("Released browser")
      ) {
        continue;
      }
      const exitCode =
        typeof row.exit_code === "number" || typeof row.exit_code === "string"
          ? row.exit_code
          : null;
      const resEvent: AgyToolResult = {
        kind: "tool_result",
        step,
        at,
        exitCode,
        text: clip(content, 1600),
      };
      const match = TASK_LOG_RE.exec(content);
      const taskNum = match?.[1] ?? match?.[2];
      if (taskNum) {
        const logText = await readTaskLog(taskNum);
        if (logText !== null) {
          taskLogsResolved++;
          resEvent.taskLog = {
            name: `task-${taskNum}.log`,
            content: clip(logText, 1600),
          };
        }
      }
      events.push(resEvent);
    }
  }

  const probeCalls = events.filter((e) => e.kind === "tool_call").length;
  const errors = events.filter((e): e is AgyToolResult => {
    if (e.kind !== "tool_result") return false;
    const nonZeroExit =
      e.exitCode !== null && e.exitCode !== 0 && e.exitCode !== "0";
    const logErr = e.taskLog ? ERROR_SIGNAL.test(e.taskLog.content) : false;
    return nonZeroExit || ERROR_SIGNAL.test(e.text) || logErr;
  }).length;

  return { firstUser, events, probeCalls, errors, taskLogsResolved };
}

function renderClaudeMarkdown(
  label: string,
  modifiedAt: string,
  since: string,
  parsed: ReturnType<typeof parseClaudeTranscript>
): string {
  const lines = [
    `# Claude: ${label}`,
    `Modified: ${modifiedAt} | Cutoff: ${since}`,
    `Post-cutoff probe calls: ${parsed.probeCalls} | Error-like: ${parsed.errors}`,
    "",
    "## First user message",
    parsed.firstUser || "(none)",
    "",
    "## Post-cutoff events",
  ];
  for (const ev of parsed.events) {
    if (ev.kind === "tool") {
      lines.push(
        "",
        `### TOOL ${ev.name} (${ev.at || "no-ts"}, ${ev.seconds === undefined ? "" : `took ${ev.seconds.toFixed(1)}s, `}is_error=${ev.isError})`,
        "```sh",
        ev.cmd,
        "```",
        "**Result:**",
        "```",
        ev.result ?? "(no result recorded)",
        "```"
      );
    } else {
      lines.push(
        "",
        `**${ev.kind.toUpperCase()} (${ev.at || "no-ts"}):** ${ev.text}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderAgyMarkdown(
  convId: string,
  modifiedAt: string,
  since: string,
  parsed: Awaited<ReturnType<typeof parseAgyTranscript>>
): string {
  const lines = [
    `# Antigravity: ${convId}`,
    `Modified: ${modifiedAt} | Cutoff: ${since}`,
    `Post-cutoff probe calls: ${parsed.probeCalls} | Error-like: ${parsed.errors} | Task logs inlined: ${parsed.taskLogsResolved}`,
    "",
    "## First user message",
    parsed.firstUser || "(none)",
    "",
    "## Post-cutoff events",
  ];
  for (const ev of parsed.events) {
    if (ev.kind === "tool_call") {
      lines.push(
        "",
        `### STEP ${ev.step} TOOL ${ev.name} (${ev.at || "no-ts"})`,
        "```sh",
        ev.cmd,
        "```"
      );
    } else if (ev.kind === "tool_result") {
      lines.push(
        "",
        `**STEP ${ev.step} RESULT (exit=${ev.exitCode}, ${ev.at || "no-ts"}):**`,
        "```",
        ev.text,
        "```"
      );
      if (ev.taskLog) {
        lines.push(
          "",
          `**Inlined ${ev.taskLog.name}:**`,
          "```",
          ev.taskLog.content,
          "```"
        );
      }
    } else {
      lines.push(
        "",
        `**STEP ${ev.step} ${ev.kind.toUpperCase()} (${ev.at || "no-ts"}):** ${ev.text}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function extractTranscripts({
  outDir,
  sinceFlag,
  statePath = defaultStatePath(),
  exclude = [],
  claudeDir = join(homedir(), ".claude", "projects"),
  agyDir = join(homedir(), ".gemini", "antigravity-cli", "brain"),
  cwd = process.cwd(),
}: {
  outDir?: string;
  sinceFlag?: string;
  statePath?: string;
  exclude?: string[];
  claudeDir?: string;
  agyDir?: string;
  cwd?: string;
} = {}): Promise<ExtractSummary> {
  const scanStartedAt = new Date().toISOString();
  const resolved = await resolveSince({ sinceFlag, statePath, cwd });
  const targetDir = outDir
    ? resolve(outDir)
    : await mkdtemp(join(tmpdir(), "smart-cdp-audit-"));
  await mkdir(targetDir, { recursive: true });

  const isExcluded = (idOrPath: string) =>
    exclude.some((ex) => ex && idOrPath.includes(ex));

  const sessions: ExtractedSession[] = [];

  // 1. Scan Claude Code transcripts
  const claudeFiles = (await walkJsonlFiles(claudeDir)).filter(
    (filePath) => !isExcluded(filePath)
  );
  const claudeCandidates = (
    await mapPool(claudeFiles, 32, async (filePath) => {
      try {
        const st = await stat(filePath);
        return st.mtimeMs >= resolved.sinceMs
          ? { mtimeMs: st.mtimeMs, path: filePath }
          : null;
      } catch {
        return null;
      }
    })
  )
    .filter((item): item is { mtimeMs: number; path: string } => item !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const claudeParsed = (
    await mapPool(claudeCandidates, 16, async (item) => {
      let raw: string;
      try {
        raw = await readFile(item.path, "utf8");
      } catch {
        return null;
      }
      if (!PROBE_MARKER.test(raw)) return null;
      const parsed = parseClaudeTranscript(raw, resolved.sinceMs);
      if (parsed.probeCalls === 0) return null;
      return { item, parsed };
    })
  ).filter((entry) => entry !== null);

  await Promise.all(
    claudeParsed.map(async ({ item, parsed }, idx) => {
      const rel = relative(claudeDir, item.path);
      const id = basename(item.path, ".jsonl");
      const modifiedAt = new Date(item.mtimeMs).toISOString();
      const outFile = join(
        targetDir,
        `claude_${String(idx).padStart(2, "0")}_${id.slice(0, 12)}.md`
      );
      await writeFile(
        outFile,
        renderClaudeMarkdown(rel, modifiedAt, resolved.since, parsed),
        "utf8"
      );
      sessions.push({
        source: "claude",
        id,
        label: rel,
        modifiedAt,
        probeCalls: parsed.probeCalls,
        errorLike: parsed.errors,
        taskLogsResolved: 0,
        firstUser: parsed.firstUser,
        outFile,
      });
    })
  );
  sessions.sort((a, b) =>
    basename(a.outFile).localeCompare(basename(b.outFile))
  );

  // 2. Scan Antigravity transcripts (transcript.jsonl only, skipping chunks/duplicates)
  let agyEntries: Dirent[] = [];
  try {
    agyEntries = await readdir(agyDir, { withFileTypes: true });
  } catch {
    agyEntries = [];
  }
  const agyDirs = agyEntries.filter(
    (entry) => entry.isDirectory() && !isExcluded(entry.name)
  );
  const agyCandidates = (
    await mapPool(agyDirs, 32, async (entry) => {
      const transcriptPath = join(
        agyDir,
        entry.name,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      try {
        const st = await stat(transcriptPath);
        return st.mtimeMs >= resolved.sinceMs
          ? { mtimeMs: st.mtimeMs, convId: entry.name, path: transcriptPath }
          : null;
      } catch {
        return null;
      }
    })
  )
    .filter(
      (item): item is { mtimeMs: number; convId: string; path: string } =>
        item !== null
    )
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const agyParsed = (
    await mapPool(agyCandidates, 16, async (item) => {
      let raw: string;
      try {
        raw = await readFile(item.path, "utf8");
      } catch {
        return null;
      }
      if (!PROBE_MARKER.test(raw)) return null;
      const parsed = await parseAgyTranscript(item.path, resolved.sinceMs, raw);
      if (parsed.probeCalls === 0) return null;
      return { item, parsed };
    })
  ).filter((entry) => entry !== null);

  const agySessions: ExtractedSession[] = new Array(agyParsed.length);
  await Promise.all(
    agyParsed.map(async ({ item, parsed }, idx) => {
      const modifiedAt = new Date(item.mtimeMs).toISOString();
      const outFile = join(
        targetDir,
        `agy_${String(idx).padStart(2, "0")}_${item.convId.slice(0, 12)}.md`
      );
      await writeFile(
        outFile,
        renderAgyMarkdown(item.convId, modifiedAt, resolved.since, parsed),
        "utf8"
      );
      agySessions[idx] = {
        source: "antigravity",
        id: item.convId,
        label: item.convId,
        modifiedAt,
        probeCalls: parsed.probeCalls,
        errorLike: parsed.errors,
        taskLogsResolved: parsed.taskLogsResolved,
        firstUser: parsed.firstUser,
        outFile,
      };
    })
  );
  sessions.push(...agySessions);

  const summary: ExtractSummary = {
    since: resolved.since,
    sinceSource: resolved.source,
    scanStartedAt,
    statePath: resolved.statePath,
    outDir: targetDir,
    claudeSessions: sessions.filter((s) => s.source === "claude").length,
    antigravitySessions: sessions.filter((s) => s.source === "antigravity")
      .length,
    totalProbeCalls: sessions.reduce((acc, s) => acc + s.probeCalls, 0),
    totalErrorLike: sessions.reduce((acc, s) => acc + s.errorLike, 0),
    sessions,
  };

  const indexLines = [
    `# Smart-CDP Transcript Audit Extract`,
    "",
    `- Cutoff (\`since\`): \`${summary.since}\` (source: \`${summary.sinceSource}\`)`,
    `- Scan started at: \`${summary.scanStartedAt}\``,
    `- State file: \`${summary.statePath}\``,
    `- Matched: ${summary.claudeSessions} Claude + ${summary.antigravitySessions} Antigravity sessions (${summary.totalProbeCalls} post-cutoff probe calls, ${summary.totalErrorLike} error-like)`,
    "",
  ];
  if (sessions.length === 0) {
    indexLines.push("No post-cutoff `probe.ts` calls found.");
  } else {
    indexLines.push(
      "| Source | Modified | Probes | Errors | Task logs | File | Topic |",
      "| --- | --- | ---: | ---: | ---: | --- | --- |"
    );
    for (const s of sessions) {
      const topic = s.firstUser
        .replace(/[\r\n|]+/g, " ")
        .trim()
        .slice(0, 80);
      indexLines.push(
        `| ${s.source} | ${s.modifiedAt.slice(0, 16)} | ${s.probeCalls} | ${s.errorLike} | ${s.taskLogsResolved} | \`${basename(s.outFile)}\` | ${topic} |`
      );
    }
  }
  indexLines.push(
    "",
    "Advance watermark when the audit finishes:",
    "```sh",
    `bun .agents/skills/audit-transcripts/scripts/extract.ts mark --at ${summary.scanStartedAt}`,
    "```"
  );
  await writeFile(join(targetDir, "INDEX.md"), `${indexLines.join("\n")}\n`);
  return summary;
}

async function main() {
  const argv = process.argv.slice(2);
  const subcommand = argv[0] && !argv[0].startsWith("-") ? argv[0] : "extract";
  const flagArgs =
    subcommand === "extract" && argv[0]?.startsWith("-")
      ? argv
      : argv.slice(subcommand === "extract" && !argv[0] ? 0 : 1);

  const { values } = parseArgs({
    args: flagArgs,
    options: {
      help: { type: "boolean", short: "h" },
      out: { type: "string" },
      since: { type: "string" },
      state: { type: "string" },
      exclude: { type: "string", multiple: true },
      "claude-dir": { type: "string" },
      "agy-dir": { type: "string" },
      at: { type: "string" },
      note: { type: "string" },
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    return;
  }

  const statePath = values.state ? resolve(values.state) : defaultStatePath();

  if (subcommand === "status") {
    const resolved = await resolveSince({ sinceFlag: values.since, statePath });
    const state = await readAuditState(statePath);
    console.log(
      JSON.stringify(
        {
          since: resolved.since,
          sinceSource: resolved.source,
          statePath: resolved.statePath,
          historyCount: state?.history?.length ?? 0,
          recentHistory: (state?.history ?? []).slice(-5),
        },
        null,
        2
      )
    );
    return;
  }

  if (subcommand === "mark") {
    const saved = await markAudit({
      at: values.at,
      note: values.note,
      statePath,
    });
    console.log(JSON.stringify({ statePath, ...saved }, null, 2));
    return;
  }

  if (subcommand !== "extract") {
    throw new Error(
      `Unknown subcommand ${JSON.stringify(subcommand)}; use extract, status, or mark`
    );
  }

  const summary = await extractTranscripts({
    outDir: values.out,
    sinceFlag: values.since,
    statePath,
    exclude: values.exclude ?? [],
    claudeDir: values["claude-dir"],
    agyDir: values["agy-dir"],
  });

  if (values.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const index = await readFile(join(summary.outDir, "INDEX.md"), "utf8");
  console.log(index);
  console.log(
    JSON.stringify({
      since: summary.since,
      sinceSource: summary.sinceSource,
      scanStartedAt: summary.scanStartedAt,
      outDir: summary.outDir,
      claudeSessions: summary.claudeSessions,
      antigravitySessions: summary.antigravitySessions,
      totalProbeCalls: summary.totalProbeCalls,
      totalErrorLike: summary.totalErrorLike,
    })
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
