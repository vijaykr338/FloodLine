/**
 * Release verification orchestration (Requirements 11.1, 11.2, 11.3, 11.4, 11.6).
 *
 * Runs the release checks in a fixed order, each as a child process, and reports
 * the check name, command, exit status, duration, mapped requirement ids, and a
 * bounded tail of the child's output for every failure. Application type errors
 * and browser errors are never filtered: the diagnostics are the child's own
 * output.
 *
 * Order (each check lists the requirement it evidences):
 *   1. graph-asset        npm run verify:graph        11.4, 11.6
 *   2. typecheck          npm run typecheck           11.2
 *   3. build              npx vite build              11.1
 *   4. unit-and-property  npm test                    11.6
 *   5. browser-smoke      Playwright smoke + recovery 11.3, 11.4, 11.5, 11.6
 *   opt-in: browser-performance (--with-performance), release-tests (--with-release-tests)
 *
 * Why `build` runs `npx vite build` and not `npm run build`: `npm run build` is
 * `verify:graph && typecheck && vite build`, so it would repeat the first two
 * checks (the typecheck alone takes a noticeable share of the run). `build` only
 * runs after `graph-asset` and `typecheck` have passed, so a passing `build`
 * check is equivalent to `npm run build` exiting 0 (Requirement 11.1).
 *
 * Failure policy: by default the run stops at the first failing required check
 * and the remaining checks are reported as skipped. `--keep-going` continues
 * with every check whose dependencies passed (browser checks never run against
 * a build that failed). The process exits 1 when any required check fails, and
 * the last output line names the failing checks (Requirement 11.6).
 *
 * The orchestrator never prints environment variables.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CheckDefinition {
  /** Stable check name used in reports, `--only`, and the failure line. */
  readonly name: string;
  /** One-line description for `--list`. */
  readonly description: string;
  /** Executable. `npm` and `npx` are resolved through the Windows command shell. */
  readonly file: string;
  readonly args: readonly string[];
  /** Requirement ids this check provides evidence for, e.g. `["11.2"]`. */
  readonly requirements: readonly string[];
  /** A failing required check fails the release verification. */
  readonly required: boolean;
  /** Checks that must have passed in this run before this one starts. */
  readonly dependsOn?: readonly string[];
  /** Included in the default run. Opt-in checks need a flag or `--only`. */
  readonly optIn?: "performance" | "release";
  /** Reads `dist/`; Playwright is told to skip its own rebuild when `build` ran. */
  readonly usesBuildOutput?: boolean;
  /** Extra environment for the child. Never printed. */
  readonly env?: Readonly<Record<string, string>>;
  /** Kill the child after this long (default 20 minutes). */
  readonly timeoutMs?: number;
  /** Output lines to keep in the report when the check passes (default none). */
  readonly successTailLines?: number;
}

export type CheckStatus = "passed" | "failed" | "timed-out" | "skipped";

export interface CheckResult {
  readonly name: string;
  /** Printable command line, including environment overrides. */
  readonly command: string;
  readonly requirements: readonly string[];
  readonly required: boolean;
  readonly status: CheckStatus;
  /** Child exit code, or null when it did not exit normally or never started. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  /** Bounded tail of combined stdout/stderr (failures; see `successTailLines`). */
  readonly diagnostics: readonly string[];
  /** Why the check did not run, or why it could not be started. */
  readonly reason?: string;
}

export interface VerificationReport {
  readonly ok: boolean;
  readonly results: readonly CheckResult[];
  /** Required checks that failed or timed out, in run order. */
  readonly failedChecks: readonly string[];
  /** Checks that did not run because an earlier check failed. */
  readonly skippedChecks: readonly string[];
  readonly notes: readonly string[];
  readonly durationMs: number;
  /** Failure diagnostics, summary table, and final line, ready to print. */
  readonly summary: string;
}

export interface VerifyProductionOptions {
  /** Project root; defaults to the repository root. */
  readonly rootDir?: string;
  /** Check catalogue override (test seam). Defaults to the release checks. */
  readonly checks?: readonly CheckDefinition[];
  /** Run only these checks, in catalogue order, ignoring dependencies. */
  readonly only?: readonly string[];
  /** Continue after a failing check instead of stopping. */
  readonly keepGoing?: boolean;
  /** Include `tests/browser/performance.spec.ts`. */
  readonly withPerformance?: boolean;
  /** Include `npm run test:release` when `tests/release` exists. */
  readonly withReleaseTests?: boolean;
  /** Lines of child output kept per check (default 60). */
  readonly tailLines?: number;
  /** Stream child output live (default false: output is only kept as a tail). */
  readonly verbose?: boolean;
  /** Progress sink (default: console.log). */
  readonly log?: (line: string) => void;
}

// ---------------------------------------------------------------------------
// Check catalogue
// ---------------------------------------------------------------------------

const DEFAULT_TAIL_LINES = 60;
const DEFAULT_TIMEOUT_MS = 20 * 60_000;
const MAX_LINE_LENGTH = 400;

export const SMOKE_SPECS = ["tests/browser/browserLoadSmoke.spec.ts", "tests/browser/mapAndRecovery.spec.ts"] as const;
export const PERFORMANCE_SPEC = "tests/browser/performance.spec.ts";

export const DEFAULT_CHECKS: readonly CheckDefinition[] = [
  {
    name: "graph-asset",
    description: "Generated graph manifest and records match the audited contract (20,896 / 477 / 46,401 / 477).",
    file: "npm",
    args: ["run", "verify:graph"],
    requirements: ["11.4", "11.6"],
    required: true,
    successTailLines: 3,
  },
  {
    name: "typecheck",
    description: "Strict application and Node-script type checking with no compiler bypass.",
    file: "npm",
    args: ["run", "typecheck"],
    requirements: ["11.2"],
    required: true,
  },
  {
    name: "build",
    description: "Production build (`vite build`); runs after graph-asset and typecheck, matching `npm run build`.",
    file: "npx",
    args: ["vite", "build"],
    requirements: ["11.1"],
    required: true,
    dependsOn: ["graph-asset", "typecheck"],
    successTailLines: 3,
  },
  {
    name: "unit-and-property",
    description: "Unit, property, integration, and release Vitest suites.",
    file: "npm",
    args: ["test"],
    requirements: ["11.6"],
    required: true,
    successTailLines: 6,
  },
  {
    name: "browser-smoke",
    description: "Production-preview load smoke (graph-ready, audited counts, zero browser errors) and recovery specs.",
    file: "npx",
    args: ["playwright", "test", ...SMOKE_SPECS],
    requirements: ["11.3", "11.4", "11.5", "11.6"],
    required: true,
    dependsOn: ["build"],
    usesBuildOutput: true,
    timeoutMs: 30 * 60_000,
    successTailLines: 3,
  },
  {
    name: "browser-performance",
    description: "Warm viewport and KPI-update performance budgets on the Reference_Device profile.",
    file: "npx",
    args: ["playwright", "test", PERFORMANCE_SPEC],
    requirements: ["3.3", "8.2", "11.6"],
    required: true,
    dependsOn: ["build"],
    optIn: "performance",
    usesBuildOutput: true,
    timeoutMs: 30 * 60_000,
    successTailLines: 3,
  },
  {
    name: "release-tests",
    description: "Production output inspection (`npm run test:release`, tests/release).",
    file: "npm",
    args: ["run", "test:release"],
    requirements: ["11.1", "11.3"],
    required: true,
    dependsOn: ["build"],
    optIn: "release",
    successTailLines: 3,
  },
];

// ---------------------------------------------------------------------------
// Process execution
// ---------------------------------------------------------------------------

/** Tokens allowed in arguments that pass through the Windows command shell. */
const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_:./@=+-]+$/;
const WINDOWS_WRAPPERS = new Set(["npm", "npx"]);

interface Invocation {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

/**
 * On Windows `npm` and `npx` are `.cmd` wrappers that cannot be spawned without
 * a shell. The command line is fixed text from the catalogue, validated against
 * a strict token pattern, and run through `cmd.exe /d /s /c` without the
 * `shell` option (which Node deprecates when combined with an argument array).
 */
export function buildInvocation(
  file: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env["ComSpec"] ?? "cmd.exe",
): Invocation {
  if (platform === "win32" && WINDOWS_WRAPPERS.has(file)) {
    for (const token of [file, ...args]) {
      if (!SAFE_SHELL_TOKEN.test(token)) {
        throw new Error(`refusing to pass unsafe token through the command shell: ${JSON.stringify(token)}`);
      }
    }
    return { file: comSpec, args: ["/d", "/s", "/c", `"${[file, ...args].join(" ")}"`], windowsVerbatimArguments: true };
  }
  return { file, args, windowsVerbatimArguments: false };
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

/** Keeps the last `maxLines` lines of a stream, each truncated, without unbounded growth. */
class TailBuffer {
  private readonly lines: string[] = [];
  private partial = "";

  constructor(private readonly maxLines: number) {}

  push(chunk: string): void {
    const text = this.partial + chunk.replace(ANSI_PATTERN, "").replace(/\r\n?/g, "\n");
    const parts = text.split("\n");
    this.partial = parts.pop() ?? "";
    if (this.partial.length > MAX_LINE_LENGTH * 4) this.partial = this.partial.slice(-MAX_LINE_LENGTH * 4);
    for (const line of parts) this.add(line);
  }

  finish(): string[] {
    if (this.partial.length > 0) this.add(this.partial);
    this.partial = "";
    // Drop trailing blank lines so the tail ends on the last real output.
    while (this.lines.length > 0 && this.lines[this.lines.length - 1]!.trim() === "") this.lines.pop();
    return [...this.lines];
  }

  private add(line: string): void {
    this.lines.push(line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}...` : line.trimEnd());
    if (this.lines.length > this.maxLines) this.lines.shift();
  }
}

interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly spawnError?: string;
  readonly tail: string[];
}

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

function runProcess(
  invocation: Invocation,
  cwd: string,
  env: NodeJS.ProcessEnv,
  tailLines: number,
  timeoutMs: number,
  stream: ((text: string) => void) | undefined,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const tail = new TailBuffer(tailLines);
    let settled = false;
    let timedOut = false;

    const finish = (outcome: Omit<ProcessOutcome, "tail" | "timedOut">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...outcome, timedOut, tail: tail.finish() });
    };

    let child;
    try {
      child = spawn(invocation.file, [...invocation.args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({ exitCode: null, signal: null, timedOut: false, spawnError: (error as Error).message, tail: [] });
      return;
    }

    const onData = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      tail.push(text);
      stream?.(text);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.on("error", (error) => finish({ exitCode: null, signal: null, spawnError: error.message }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

function formatCommand(check: CheckDefinition, env: Readonly<Record<string, string>>): string {
  const prefix = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return [...prefix, check.file, ...check.args].join(" ");
}

function selectChecks(
  catalogue: readonly CheckDefinition[],
  options: VerifyProductionOptions,
  rootDir: string,
  notes: string[],
): CheckDefinition[] {
  if (options.only !== undefined && options.only.length > 0) {
    const known = new Set(catalogue.map((check) => check.name));
    const unknown = options.only.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new Error(`unknown check name(s): ${unknown.join(", ")}. Known checks: ${[...known].join(", ")}`);
    }
    const wanted = new Set(options.only);
    return catalogue.filter((check) => wanted.has(check.name));
  }
  return catalogue.filter((check) => {
    if (check.optIn === undefined) return true;
    if (check.optIn === "performance") return options.withPerformance === true;
    if (options.withReleaseTests !== true) return false;
    if (!existsSync(path.join(rootDir, "tests", "release"))) {
      notes.push("release-tests requested but tests/release does not exist; check not run.");
      return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export function defaultRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export async function runVerification(options: VerifyProductionOptions = {}): Promise<VerificationReport> {
  const rootDir = options.rootDir ?? defaultRootDir();
  const catalogue = options.checks ?? DEFAULT_CHECKS;
  const log = options.log ?? ((line: string) => console.log(line));
  const tailLines = Math.max(1, options.tailLines ?? DEFAULT_TAIL_LINES);
  const notes: string[] = [];
  const plan = selectChecks(catalogue, options, rootDir, notes);
  const buildPlanned = plan.some((check) => check.name === "build");
  const startedAt = Date.now();

  const results: CheckResult[] = [];
  const outcomes = new Map<string, CheckStatus>();
  let stoppedBy: string | undefined;

  for (const [index, check] of plan.entries()) {
    const env: Record<string, string> = { ...(check.env ?? {}) };
    // Playwright rebuilds by default; the build check has just produced dist/.
    if (check.usesBuildOutput === true && buildPlanned) env["PLAYWRIGHT_SKIP_BUILD"] = "1";
    const command = formatCommand(check, env);
    const label = `[${index + 1}/${plan.length}] ${check.name}`;

    const skip = (reason: string): void => {
      log(`${label}: SKIPPED (${reason})`);
      outcomes.set(check.name, "skipped");
      results.push({
        name: check.name,
        command,
        requirements: check.requirements,
        required: check.required,
        status: "skipped",
        exitCode: null,
        signal: null,
        durationMs: 0,
        diagnostics: [],
        reason,
      });
    };

    if (stoppedBy !== undefined) {
      skip(`not run after ${stoppedBy} failed`);
      continue;
    }
    const blocker = (check.dependsOn ?? []).find((name) => outcomes.has(name) && outcomes.get(name) !== "passed");
    if (blocker !== undefined) {
      skip(`dependency ${blocker} did not pass`);
      continue;
    }

    log(`${label}: running ${command}`);
    const started = Date.now();
    let invocation: Invocation;
    try {
      invocation = buildInvocation(check.file, check.args);
    } catch (error) {
      const reason = (error as Error).message;
      outcomes.set(check.name, "failed");
      results.push({
        name: check.name,
        command,
        requirements: check.requirements,
        required: check.required,
        status: "failed",
        exitCode: null,
        signal: null,
        durationMs: 0,
        diagnostics: [],
        reason,
      });
      log(`${label}: FAILED (${reason})`);
      if (check.required && options.keepGoing !== true) stoppedBy = check.name;
      continue;
    }

    const outcome = await runProcess(
      invocation,
      rootDir,
      { ...process.env, ...env },
      tailLines,
      check.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.verbose === true ? (text) => process.stdout.write(text) : undefined,
    );
    const durationMs = Date.now() - started;

    let status: CheckStatus;
    let reason: string | undefined;
    if (outcome.spawnError !== undefined) {
      status = "failed";
      reason = `could not start: ${outcome.spawnError}`;
    } else if (outcome.timedOut) {
      status = "timed-out";
      reason = `killed after ${formatDuration(check.timeoutMs ?? DEFAULT_TIMEOUT_MS)}`;
    } else if (outcome.exitCode === 0) {
      status = "passed";
    } else {
      status = "failed";
      reason = outcome.signal !== null ? `terminated by ${outcome.signal}` : `exit code ${String(outcome.exitCode)}`;
    }

    const keepLines = status === "passed" ? (check.successTailLines ?? 0) : tailLines;
    const tailSource = status === "passed" ? outcome.tail.filter((line) => line.trim() !== "") : outcome.tail;
    const diagnostics = keepLines > 0 ? tailSource.slice(-keepLines) : [];
    outcomes.set(check.name, status);
    results.push({
      name: check.name,
      command,
      requirements: check.requirements,
      required: check.required,
      status,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      durationMs,
      diagnostics,
      ...(reason !== undefined ? { reason } : {}),
    });
    log(`${label}: ${status.toUpperCase()}${reason !== undefined ? ` (${reason})` : ""} in ${formatDuration(durationMs)}`);

    if (status !== "passed" && check.required && options.keepGoing !== true) stoppedBy = check.name;
  }

  const failedChecks = results.filter((r) => r.required && (r.status === "failed" || r.status === "timed-out")).map((r) => r.name);
  const skippedChecks = results.filter((r) => r.status === "skipped").map((r) => r.name);
  const ok = failedChecks.length === 0 && !results.some((r) => r.required && r.status === "skipped");
  const durationMs = Date.now() - startedAt;

  const report: Omit<VerificationReport, "summary"> = { ok, results, failedChecks, skippedChecks, notes, durationMs };
  return { ...report, summary: formatReport(report) };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

function exitText(result: CheckResult): string {
  if (result.status === "skipped") return "-";
  if (result.exitCode !== null) return String(result.exitCode);
  return result.signal ?? "none";
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export function formatReport(report: Omit<VerificationReport, "summary">): string {
  const lines: string[] = [];

  const failures = report.results.filter((r) => r.status === "failed" || r.status === "timed-out");
  for (const result of failures) {
    lines.push("", `--- ${result.name} FAILED: ${result.command} (exit ${exitText(result)}${result.reason && !result.reason.startsWith("exit code") ? `; ${result.reason}` : ""}) ---`);
    if (result.diagnostics.length === 0) lines.push("(no output captured)");
    else lines.push(`last ${result.diagnostics.length} output line(s):`, ...result.diagnostics.map((line) => `  | ${line}`));
  }

  const highlights = report.results.filter((r) => r.status === "passed" && r.diagnostics.length > 0);
  if (highlights.length > 0) {
    lines.push("", "Check output (passing checks, trailing lines):");
    for (const result of highlights) {
      lines.push(`  ${result.name}:`, ...result.diagnostics.map((line) => `    | ${line}`));
    }
  }

  const rows = report.results.map((r) => ({
    check: r.name,
    status: r.status.toUpperCase(),
    exit: exitText(r),
    time: r.status === "skipped" ? "-" : formatDuration(r.durationMs),
    reqs: r.requirements.join(","),
    command: r.command,
  }));
  const header = { check: "CHECK", status: "STATUS", exit: "EXIT", time: "TIME", reqs: "REQ", command: "COMMAND" };
  const widths = {
    check: Math.max(header.check.length, ...rows.map((r) => r.check.length)),
    status: Math.max(header.status.length, ...rows.map((r) => r.status.length)),
    exit: Math.max(header.exit.length, ...rows.map((r) => r.exit.length)),
    time: Math.max(header.time.length, ...rows.map((r) => r.time.length)),
    reqs: Math.max(header.reqs.length, ...rows.map((r) => r.reqs.length)),
  };
  const formatRow = (r: typeof header): string =>
    `${pad(r.check, widths.check)}  ${pad(r.status, widths.status)}  ${pad(r.exit, widths.exit)}  ${pad(r.time, widths.time)}  ${pad(r.reqs, widths.reqs)}  ${r.command}`;

  lines.push("", "Release verification summary", formatRow(header), ...rows.map(formatRow));
  for (const note of report.notes) lines.push(`note: ${note}`);

  const total = formatDuration(report.durationMs);
  if (report.ok) {
    lines.push("", `verify:production: PASSED - ${report.results.length} check(s) passed in ${total}`);
  } else {
    const skipped = report.skippedChecks.length > 0 ? `; not run: ${report.skippedChecks.join(", ")}` : "";
    lines.push("", `verify:production: FAILED - failing check(s): ${report.failedChecks.join(", ") || "(none; required checks were skipped)"}${skipped} (${total})`);
  }
  return lines.join("\n");
}

export function formatCheckList(checks: readonly CheckDefinition[] = DEFAULT_CHECKS): string {
  const lines: string[] = ["Release checks, in run order:"];
  for (const check of checks) {
    const flag = check.optIn === "performance" ? " [opt-in: --with-performance]" : check.optIn === "release" ? " [opt-in: --with-release-tests]" : "";
    lines.push(
      `  ${check.name}${flag}`,
      `    command:      ${[check.file, ...check.args].join(" ")}`,
      `    requirements: ${check.requirements.join(", ")}`,
      ...(check.dependsOn !== undefined ? [`    depends on:   ${check.dependsOn.join(", ")}`] : []),
      `    ${check.description}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: npm run verify:production -- [options]

Runs graph verification, typecheck, build, unit/property tests, and the
production-preview browser smoke checks in order.

Options:
  --list                  Print the checks and exit.
  --only <check>          Run only the named check (repeatable, or comma-separated).
                          Dependencies are not run or enforced.
  --keep-going            Continue after a failure (checks whose dependencies
                          did not pass are still skipped).
  --with-performance      Also run tests/browser/performance.spec.ts.
  --with-release-tests    Also run \`npm run test:release\` when tests/release exists.
  --tail <n>              Output lines kept per check for diagnostics (default ${DEFAULT_TAIL_LINES}).
  --verbose               Stream each check's output live.
  --help                  Show this help.`;

export interface CliArguments {
  readonly list: boolean;
  readonly help: boolean;
  readonly options: VerifyProductionOptions;
}

export function parseArguments(argv: readonly string[]): CliArguments {
  let list = false;
  let help = false;
  const only: string[] = [];
  let keepGoing = false;
  let withPerformance = false;
  let withReleaseTests = false;
  let verbose = false;
  let tailLines: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = (): string => {
      const next = inline ?? argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} requires a value`);
      return next;
    };
    switch (flag) {
      case "--list":
        list = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      case "--only":
        only.push(...value().split(",").map((name) => name.trim()).filter((name) => name.length > 0));
        break;
      case "--keep-going":
        keepGoing = true;
        break;
      case "--with-performance":
        withPerformance = true;
        break;
      case "--with-release-tests":
        withReleaseTests = true;
        break;
      case "--verbose":
        verbose = true;
        break;
      case "--tail": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) throw new Error("--tail must be an integer from 1 to 1000");
        tailLines = parsed;
        break;
      }
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  return {
    list,
    help,
    options: {
      ...(only.length > 0 ? { only } : {}),
      keepGoing,
      withPerformance,
      withReleaseTests,
      verbose,
      ...(tailLines !== undefined ? { tailLines } : {}),
    },
  };
}

async function main(): Promise<void> {
  let parsed: CliArguments;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`verify:production: ${(error as Error).message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  if (parsed.list) {
    console.log(formatCheckList());
    return;
  }

  let report: VerificationReport;
  try {
    report = await runVerification(parsed.options);
  } catch (error) {
    console.error(`verify:production: FAILED - ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }
  if (report.ok) console.log(report.summary);
  else console.error(report.summary);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  void main();
}
