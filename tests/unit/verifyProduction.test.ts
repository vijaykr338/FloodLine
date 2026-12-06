/**
 * Release verification orchestration (Req 11.1, 11.2, 11.3, 11.4, 11.6).
 * Uses real child processes (`node -e`) as fake checks; no mocks.
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CHECKS,
  buildInvocation,
  parseArguments,
  runVerification,
  type CheckDefinition,
} from "../../scripts/verifyProduction";

const node = process.execPath;

function fake(name: string, script: string, extra: Partial<CheckDefinition> = {}): CheckDefinition {
  return { name, description: name, file: node, args: ["-e", script], requirements: ["11.6"], required: true, ...extra };
}

const quiet = { log: () => undefined };

describe("verifyProduction", () => {
  it("lists the checks in the documented order with requirement mapping", () => {
    const names = DEFAULT_CHECKS.map((check) => check.name);
    expect(names.slice(0, 5)).toEqual(["graph-asset", "typecheck", "build", "unit-and-property", "browser-smoke"]);
    const byName = new Map(DEFAULT_CHECKS.map((check) => [check.name, check]));
    expect(byName.get("build")?.requirements).toContain("11.1");
    expect(byName.get("typecheck")?.requirements).toContain("11.2");
    expect(byName.get("browser-smoke")?.requirements).toEqual(expect.arrayContaining(["11.3", "11.4"]));
  });

  it("passes when every check exits 0", async () => {
    const report = await runVerification({ ...quiet, checks: [fake("a", "console.log('ok')"), fake("b", "process.exit(0)")] });
    expect(report.ok).toBe(true);
    expect(report.failedChecks).toEqual([]);
    expect(report.summary).toContain("verify:production: PASSED");
  });

  it("fails with the failing check name, exit status, and bounded diagnostics, skipping the rest", async () => {
    const noisy = "for (let i = 1; i <= 200; i++) console.error('line ' + i); process.exit(3)";
    const report = await runVerification({
      ...quiet,
      tailLines: 5,
      checks: [fake("first", "process.exit(0)"), fake("broken", noisy), fake("never", "process.exit(0)")],
    });
    expect(report.ok).toBe(false);
    expect(report.failedChecks).toEqual(["broken"]);
    expect(report.skippedChecks).toEqual(["never"]);
    const broken = report.results.find((r) => r.name === "broken");
    expect(broken?.exitCode).toBe(3);
    expect(broken?.diagnostics).toEqual(["line 196", "line 197", "line 198", "line 199", "line 200"]);
    expect(report.summary).toContain("verify:production: FAILED - failing check(s): broken; not run: never");
    expect(report.summary.trimEnd().split("\n").at(-1)).toContain("broken");
  });

  it("continues after a failure with --keep-going but skips checks whose dependency failed", async () => {
    const report = await runVerification({
      ...quiet,
      keepGoing: true,
      checks: [
        fake("build", "process.exit(1)"),
        fake("independent", "process.exit(0)"),
        fake("needs-build", "process.exit(0)", { dependsOn: ["build"] }),
      ],
    });
    expect(report.results.map((r) => [r.name, r.status])).toEqual([
      ["build", "failed"],
      ["independent", "passed"],
      ["needs-build", "skipped"],
    ]);
    expect(report.ok).toBe(false);
    expect(report.failedChecks).toEqual(["build"]);
  });

  it("does not fail the release for a failing non-required check", async () => {
    const report = await runVerification({ ...quiet, checks: [fake("advisory", "process.exit(1)", { required: false })], keepGoing: true });
    expect(report.ok).toBe(true);
    expect(report.failedChecks).toEqual([]);
  });

  it("selects checks with --only and rejects unknown names", async () => {
    const checks = [fake("a", "process.exit(1)"), fake("b", "process.exit(0)")];
    const report = await runVerification({ ...quiet, checks, only: ["b"] });
    expect(report.results.map((r) => r.name)).toEqual(["b"]);
    await expect(runVerification({ ...quiet, checks, only: ["nope"] })).rejects.toThrow(/unknown check name/);
  });

  it("reports a command that cannot start as a failure", async () => {
    const report = await runVerification({
      ...quiet,
      checks: [{ ...fake("missing", ""), file: "definitely-not-a-real-command-xyz", args: [] }],
    });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.reason).toMatch(/could not start/);
  });

  it("kills a check that exceeds its timeout", async () => {
    const report = await runVerification({ ...quiet, checks: [fake("slow", "setTimeout(() => {}, 60000)", { timeoutMs: 300 })] });
    expect(report.results[0]?.status).toBe("timed-out");
    expect(report.failedChecks).toEqual(["slow"]);
  });

  it("routes npm and npx through cmd.exe on Windows only, rejecting unsafe tokens", () => {
    expect(buildInvocation("npm", ["run", "typecheck"], "linux")).toMatchObject({ file: "npm", windowsVerbatimArguments: false });
    expect(buildInvocation("npm", ["run", "typecheck"], "win32", "cmd.exe")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", '"npm run typecheck"'],
      windowsVerbatimArguments: true,
    });
    expect(() => buildInvocation("npm", ["run", "x & calc"], "win32")).toThrow(/unsafe token/);
  });

  it("parses the command line options", () => {
    expect(parseArguments(["--keep-going", "--only", "build,typecheck", "--with-performance", "--tail=10"]).options).toMatchObject({
      keepGoing: true,
      only: ["build", "typecheck"],
      withPerformance: true,
      tailLines: 10,
    });
    expect(parseArguments(["--list"]).list).toBe(true);
    expect(() => parseArguments(["--bogus"])).toThrow(/unknown argument/);
    expect(() => parseArguments(["--only"])).toThrow(/requires a value/);
  });
});
