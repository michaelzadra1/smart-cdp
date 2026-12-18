import { expect, test } from "bun:test";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

// Rules for the code in scripts/ that a scan can check; AGENTS.md states them.
const sources = await Promise.all(
  (await readdir(import.meta.dir))
    .filter((file) => file.endsWith(".ts") && file !== "source-rules.test.ts")
    .map(async (file) => ({
      file,
      source: await readFile(join(import.meta.dir, file), "utf8"),
    }))
);

function stripComments(source: string) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[\s;{)])\/\/[^\n]*/gm, "$1");
}

function headingSlug(heading: string) {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

// Every program that ships to Chrome's renderer as toString() output: each
// `*InPage` export. Found by scanning exports, so a new one cannot skip the
// guard, and imported only from modules that have one, since some modules
// run as scripts. A free variable in a program compiles here and fails only
// when the page calls it, so the real-Chrome tests call each of them too.
const transpiler = new Bun.Transpiler({ loader: "ts" });
const inPagePrograms = (
  await Promise.all(
    sources
      .filter(({ file }) => !file.includes(".test."))
      .map(async ({ file, source }) => {
        const names = transpiler
          .scan(source)
          .exports.filter((name) => name.endsWith("InPage"));
        if (!names.length) return [];
        const module = await import(join(import.meta.dir, file));
        return names.map(
          (name) =>
            [name, module[name] as (...args: never[]) => unknown] as const
        );
      })
  )
).flat();

// SCREAMING_SNAKE names the source uses but never declares: a module-scope
// constant, the one self-containment slip that type checking cannot see,
// because the page has no such binding. Comments are stripped first.
function freeModuleConstants(source: string) {
  const code = stripComments(source);
  const NAME = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+";
  const declared = new Set(
    [
      ...code.matchAll(
        new RegExp(`(?:const|let|var|function)\\s+(${NAME})\\b`, "g")
      ),
    ].map((match) => match[1])
  );
  const used = [
    ...code.matchAll(new RegExp(`(?<![.\\w$"'])${NAME}\\b`, "g")),
  ].map((match) => match[0]);
  return [...new Set(used.filter((name) => !declared.has(name)))];
}

test("in-page programs are self-contained", () => {
  expect(inPagePrograms.length).toBeGreaterThan(0);
  const offenders: Record<string, string[]> = {};
  for (const [name, fn] of inPagePrograms) {
    const free = freeModuleConstants(fn.toString());
    if (free.length) offenders[name] = free;
    // new Function compiles with a global-only scope chain, as the page does;
    // a serialized method shorthand, for one, does not parse there.
    expect(() => new Function(`return (${fn})`)(), name).not.toThrow();
  }
  expect(offenders).toEqual({});
});

test("no code or test takes the user's focus from a launched Chrome", () => {
  // The CDP client opens new tabs in the background (cdp.ts); these are the
  // explicit ways to make Chrome the frontmost app (SKILL.md, Boundaries).
  // cdp.test.ts sends its background: false to a fake server, not Chrome.
  const offenders = sources
    .filter(({ file }) => file !== "cdp.test.ts")
    .flatMap(({ file, source }) =>
      [
        ...source.matchAll(/activateTarget|bringToFront|background: false/g),
      ].map((match) => `${file}: ${match[0]}`)
    );
  expect(offenders).toEqual([]);
});

test("scripts stay free of runtime dependencies", async () => {
  const pkg = JSON.parse(
    await readFile(join(ROOT, "package.json"), "utf8")
  ) as { dependencies?: Record<string, string> };
  // devtools-protocol is type-only; Bun.Transpiler strips type-only imports.
  expect(Object.keys(pkg.dependencies ?? {})).toEqual(["devtools-protocol"]);

  const offenders = sources
    .filter(({ file }) => !file.includes(".test."))
    .flatMap(({ file, source }) =>
      transpiler
        .scan(source)
        .imports.filter(
          ({ path }) =>
            !path.startsWith(".") && !path.startsWith("node:") && path !== "bun"
        )
        .map(({ path }) => `${file}: ${path}`)
    );
  expect(offenders).toEqual([]);
});

/** Returns the trimmed text of the 0-based `index`-th argument of a call starting at `openParen`. */
function callArg(code: string, openParen: number, index: number): string {
  let depth = 0;
  let current = 0;
  let start = openParen + 1;
  let quote: string | undefined;
  for (let i = openParen; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        return current === index ? code.slice(start, i).trim() : "";
      }
    } else if (ch === "," && depth === 1) {
      if (current === index) return code.slice(start, i).trim();
      current++;
      start = i + 1;
    }
  }
  return "";
}

test("tests run visible Chrome and pass typed functions to runProbe", () => {
  const offenders: string[] = [];
  for (const { file, source } of sources) {
    const code = stripComments(source);
    if (file.includes(".test.") && /\bheadless\s*:\s*true\b/.test(code)) {
      offenders.push(`${file}: headless: true`);
    }
    if (file !== "probe.ts") {
      for (const match of code.matchAll(/\brunProbe\s*\(/g)) {
        const secondArg = callArg(
          code,
          (match.index ?? 0) + match[0].length - 1,
          1
        );
        if (/^["'`]/.test(secondArg)) {
          offenders.push(`${file}: runProbe with source string`);
        }
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("SKILL.md links resolve and its version matches package.json", async () => {
  const skill = await readFile(join(ROOT, "SKILL.md"), "utf8");
  const pkg = JSON.parse(
    await readFile(join(ROOT, "package.json"), "utf8")
  ) as { version?: string };
  const skillVersion = /^\s*version:\s*"([^"]+)"/m.exec(skill)?.[1];
  expect(skillVersion).toBeDefined();
  expect(pkg.version).toBe(skillVersion);

  const headingCache = new Map<string, Set<string>>();
  const headingsIn = async (path: string) => {
    const cached = headingCache.get(path);
    if (cached) return cached;
    const text = await readFile(path, "utf8");
    const slugs = new Set(
      [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) =>
        headingSlug(m[1] ?? "")
      )
    );
    headingCache.set(path, slugs);
    return slugs;
  };

  for (const [, target] of skill.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    if (!target || /^https?:\/\//.test(target)) continue;
    const [relPath = "", anchor] = target.split("#");
    const filePath = relPath ? join(ROOT, relPath) : join(ROOT, "SKILL.md");
    await expect(
      access(filePath).then(
        () => true,
        () => false
      ),
      target
    ).resolves.toBe(true);
    if (anchor) {
      const slugs = await headingsIn(filePath);
      expect(slugs.has(anchor), `${target} missing #${anchor}`).toBe(true);
    }
  }
});

test("skill files contain no machine-specific home paths", async () => {
  const refFiles = (await readdir(join(ROOT, "references")))
    .filter((f) => f.endsWith(".md"))
    .map((f) => join("references", f));
  const checked = [
    "SKILL.md",
    "AGENTS.md",
    "README.md",
    "extension/manifest.json",
    "extension/background.js",
    ...refFiles,
    ...sources.map(({ file }) => join("scripts", file)),
  ];
  const offenders: string[] = [];
  for (const rel of checked) {
    const text = await readFile(join(ROOT, rel), "utf8");
    if (/\/(?:Users|home)\/[A-Za-z0-9._-]+\//.test(text)) {
      offenders.push(rel);
    }
  }
  expect(offenders).toEqual([]);
});
