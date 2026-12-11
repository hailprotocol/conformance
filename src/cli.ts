// hail-conformance: runs the suite against one target and writes the report.
//
//   hail-conformance --target "<command>"         start the target, then test it
//   hail-conformance --attach <api>:<control>      test a target that already runs
//   options: --out <dir> (default out/), --only <regex>, --name <label>,
//   --stable (no times, so the report of the same code is the same bytes)

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  badge,
  type LevelCases,
  markdown,
  type Report,
  runCases,
  summarize,
  title,
} from "./case.ts";
import { coreCases } from "./cases/core.ts";
import { bridgeCases, groupCases } from "./cases/levels.ts";
import { Target } from "./target.ts";
import { World } from "./world.ts";

export const SUITE_VERSION = "0.1.0";
/** Specification commit the cases follow. */
export const SPECIFICATION = "6b37923ea64b02d6c88a2a8d5cf2aa381387b4b9";

export const LEVELS: LevelCases[] = [
  { level: "core", cases: coreCases },
  { level: "group", cases: groupCases },
  { level: "bridge", cases: bridgeCases },
];

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      attach: { type: "string" },
      out: { type: "string", default: "out" },
      only: { type: "string" },
      name: { type: "string" },
      stable: { type: "boolean", default: false },
    },
  });
  if (!values.target && !values.attach) {
    process.stderr.write(
      'usage: hail-conformance --target "<command>" | --attach <api>:<control>\n',
    );
    return 2;
  }
  const target = values.target
    ? await Target.start(values.target)
    : await (() => {
        const [api, control] = String(values.attach).split(":").map(Number);
        return Target.attach(api as number, control as number);
      })();
  const world = await World.create(target);
  const startedAt = values.stable ? "pinned" : new Date().toISOString();
  try {
    const results = await runCases(world, LEVELS, {
      ...(values.only ? { only: new RegExp(values.only) } : {}),
      log: (r) => {
        const mark = r.outcome === "pass" ? "pass" : r.outcome === "fail" ? "FAIL" : "skip";
        process.stdout.write(
          `${mark.padEnd(4)}  ${title(r.level).padEnd(6)}  ${r.id.padEnd(38)} ${r.message ?? ""}\n`,
        );
      },
    });
    const report: Report = {
      suite: {
        name: "hailprotocol-conformance",
        version: SUITE_VERSION,
        specification: SPECIFICATION,
      },
      target: {
        serverName: target.info.serverName,
        apiHost: target.info.apiHost,
        ...(target.info.software ? { software: target.info.software } : {}),
        claims: ["core", ...target.info.levels.filter((l) => l !== "core")],
      },
      startedAt,
      levels: summarize(results),
      results: values.stable ? results.map((r) => ({ ...r, ms: 0 })) : results,
    };
    const dir = values.name ? join(values.out, values.name) : values.out;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(dir, "report.md"), markdown(report));
    writeFileSync(join(dir, "badge.json"), `${JSON.stringify(badge(report), null, 2)}\n`);
    const c = report.levels.core;
    process.stdout.write(
      `\nHail Core: ${c.passed}/${c.total} passed, ${c.failed} failed. Report in ${dir}/\n`,
    );
    return c.conformant ? 0 : 1;
  } finally {
    await world.stop();
    await target.stop();
  }
}

process.exitCode = await main();
