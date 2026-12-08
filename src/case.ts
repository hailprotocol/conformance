// Case type, runner and the two result formats: a Markdown table for people
// and JSON for machines (including a shields.io endpoint badge).

import { Failure, Skip, type World } from "./world.ts";

/** Conformance levels of spec/15 Section 1. */
export type Level = "core" | "group" | "bridge";

export interface Case {
  /** Stable ID, such as `signature.replay`. */
  id: string;
  /** Section of the specification, such as `05 §3.1 step 5`. */
  section: string;
  title: string;
  /** `negative` cases check a refusal. Default `positive`. */
  kind?: "positive" | "negative";
  run: (w: World) => Promise<void>;
}

export interface LevelCases {
  level: Level;
  cases: Case[];
}

export type Outcome = "pass" | "fail" | "skip";

export interface CaseResult {
  id: string;
  level: Level;
  section: string;
  title: string;
  kind: "positive" | "negative";
  outcome: Outcome;
  ms: number;
  message?: string;
}

export interface LevelSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Every case passed, none skipped. */
  conformant: boolean;
}

export interface Report {
  suite: { name: string; version: string; specification: string };
  target: {
    serverName: string;
    apiHost: string;
    software?: { name: string; version: string };
    claims: string[];
  };
  startedAt: string;
  levels: Record<Level, LevelSummary>;
  results: CaseResult[];
}

const TIMEOUT_MS = 60_000;

async function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      p,
      new Promise<void>((_, fail) => {
        timer = setTimeout(() => fail(new Failure(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the cases. A level the target does not claim is skipped, except Core. */
export async function runCases(
  w: World,
  levels: LevelCases[],
  options: { only?: RegExp; log?: (r: CaseResult) => void } = {},
): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  const claims = new Set(["core", ...w.target.info.levels]);
  for (const { level, cases } of levels) {
    for (const c of cases) {
      if (options.only && !options.only.test(c.id)) continue;
      const base = {
        id: c.id,
        level,
        section: c.section,
        title: c.title,
        kind: c.kind ?? "positive",
      } as const;
      const start = Date.now();
      let result: CaseResult;
      if (!claims.has(level)) {
        result = {
          ...base,
          outcome: "skip",
          ms: 0,
          message: `the target does not claim Hail ${title(level)}`,
        };
      } else {
        try {
          await withTimeout(c.run(w), TIMEOUT_MS);
          result = { ...base, outcome: "pass", ms: Date.now() - start };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          result = {
            ...base,
            outcome: e instanceof Skip ? "skip" : "fail",
            ms: Date.now() - start,
            message: e instanceof Failure || e instanceof Skip ? message : `error: ${message}`,
          };
        }
      }
      out.push(result);
      options.log?.(result);
    }
  }
  return out;
}

export function title(level: Level): string {
  return level === "core" ? "Core" : level === "group" ? "Group" : "Bridge";
}

export function summarize(results: CaseResult[]): Record<Level, LevelSummary> {
  const levels = {} as Record<Level, LevelSummary>;
  for (const level of ["core", "group", "bridge"] as Level[]) {
    const mine = results.filter((r) => r.level === level);
    const passed = mine.filter((r) => r.outcome === "pass").length;
    const failed = mine.filter((r) => r.outcome === "fail").length;
    const skipped = mine.filter((r) => r.outcome === "skip").length;
    levels[level] = {
      total: mine.length,
      passed,
      failed,
      skipped,
      conformant: mine.length > 0 && passed === mine.length,
    };
  }
  return levels;
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** A Markdown report. */
export function markdown(report: Report): string {
  const lines: string[] = [];
  const sw = report.target.software
    ? ` (${report.target.software.name} ${report.target.software.version})`
    : "";
  lines.push(`# Hail conformance: ${report.target.serverName}${sw}`);
  lines.push("");
  const when = report.startedAt === "pinned" ? "" : `, run ${report.startedAt}`;
  lines.push(
    `Suite ${report.suite.version}, specification ${report.suite.specification.slice(0, 12)}${when}.`,
  );
  lines.push("");
  lines.push("| Level | Passed | Failed | Skipped | Total | Result |");
  lines.push("|---|---|---|---|---|---|");
  for (const level of ["core", "group", "bridge"] as Level[]) {
    const s = report.levels[level];
    const verdict = s.conformant ? "conformant" : s.failed > 0 ? "not conformant" : "not claimed";
    lines.push(
      `| Hail ${title(level)} | ${s.passed} | ${s.failed} | ${s.skipped} | ${s.total} | ${verdict} |`,
    );
  }
  lines.push("");
  lines.push("| Result | Level | Case | Kind | Section | What it checks | Note |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of report.results) {
    const mark = r.outcome === "pass" ? "pass" : r.outcome === "fail" ? "**FAIL**" : "skip";
    lines.push(
      `| ${mark} | ${title(r.level)} | \`${r.id}\` | ${r.kind} | ${cell(r.section)} | ${cell(r.title)} | ${cell(r.message ?? "")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** A shields.io endpoint badge for one level. */
export function badge(report: Report, level: Level = "core"): Record<string, unknown> {
  const s = report.levels[level];
  return {
    schemaVersion: 1,
    label: `Hail ${title(level)}`,
    message: `${s.passed}/${s.total} passed`,
    color: s.conformant ? "brightgreen" : s.failed > 0 ? "red" : "lightgrey",
  };
}
