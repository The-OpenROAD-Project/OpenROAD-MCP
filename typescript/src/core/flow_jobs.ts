import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSettings } from "../config/settings.js";
import { FLOW_RUN_DEFAULTS } from "../constants.js";
import {
  DEFAULT_RECENT_LINES,
  detectCurrentStage,
  parseRunProgress,
  readLogTail,
  readLogTailText,
} from "../flow/run_progress.js";
import type { RunProgress } from "../flow/run_progress.js";
import { getLogger } from "../utils/logging.js";

const logger = getLogger("flow.jobs");

export type FlowJobStatus = "running" | "succeeded" | "failed" | "cancelled" | "timed_out";

export interface FlowJobSpec {
  platform: string;
  design: string;
  variant: string;
  target: string;
  overrides: Record<string, string>;
  jobs?: number | undefined;
  dryRun?: boolean | undefined;
  timeoutSeconds?: number | undefined;
}

export interface FlowJob {
  jobId: string;
  spec: FlowJobSpec;
  argv: string[];
  status: FlowJobStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt: string | null;
  logPath: string;
  statusPath: string;
  logsDir: string;
  /** Pre-run mtimeMs of existing `*.json` files in logsDir, compared against post-run mtimes to avoid wall-clock races. */
  preRunMetricsMtimes: Record<string, number>;
  pid: number | null;
  /** False once the run log could not be written; progress goes blind, the run does not. */
  logWritable: boolean;
  error: string | null;
}

/** Build make argv; CLI assignments override both environment and Makefile. */
export function buildMakeArgv(spec: FlowJobSpec): string[] {
  const argv: string[] = [];
  if (spec.dryRun === true) argv.push("-n");
  if (spec.jobs !== undefined && spec.jobs > 0) argv.push(`-j${spec.jobs}`);
  argv.push(spec.target);
  argv.push(`DESIGN_CONFIG=./designs/${spec.platform}/${spec.design}/config.mk`);
  argv.push(`FLOW_VARIANT=${spec.variant}`);
  for (const [key, value] of Object.entries(spec.overrides)) {
    argv.push(`${key}=${value}`);
  }
  return argv;
}

function snapshotMetricsMtimes(logsDir: string): Record<string, number> {
  const mtimes: Record<string, number> = {};
  let entries: string[];
  try {
    entries = fs.readdirSync(logsDir).filter((e) => e.endsWith(".json"));
  } catch {
    return mtimes;
  }
  for (const entry of entries) {
    try {
      mtimes[entry.slice(0, -".json".length)] = fs.statSync(path.join(logsDir, entry)).mtimeMs;
    } catch {
      // Removed between readdir and stat.
    }
  }
  return mtimes;
}

export class FlowJobLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowJobLimitError";
  }
}

export class FlowJobNotFoundError extends Error {
  constructor(jobId: string) {
    super(`Flow job '${jobId}' not found`);
    this.name = "FlowJobNotFoundError";
  }
}

/** Tracks background ORFS make runs, streaming output to disk instead of the session buffer. */
export class FlowJobRegistry {
  private readonly jobs = new Map<string, FlowJob>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly makeBinary = "make") {}

  get size(): number {
    return this.jobs.size;
  }

  activeCount(): number {
    let n = 0;
    for (const job of this.jobs.values()) if (job.status === "running") n += 1;
    return n;
  }

  start(spec: FlowJobSpec, cwd: string): FlowJob {
    const settings = getSettings();
    const maxJobs = settings.MAX_FLOW_JOBS ?? FLOW_RUN_DEFAULTS.MAX_JOBS;
    if (this.activeCount() >= maxJobs) {
      throw new FlowJobLimitError(
        `${this.activeCount()} flow run(s) already in progress (limit ${maxJobs}). ` +
          `Wait for one to finish or cancel it, or raise OPENROAD_MAX_FLOW_JOBS.`,
      );
    }

    const jobId = randomUUID().slice(0, 8);
    const logDir = settings.RUN_LOG_DIR;
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${jobId}.log`);
    const statusPath = path.join(logDir, `${jobId}.status`);
    const argv = buildMakeArgv(spec);
    const logsDir = path.join(cwd, "logs", spec.platform, spec.design, spec.variant);

    const job: FlowJob = {
      jobId,
      spec,
      argv: [this.makeBinary, ...argv],
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      logPath,
      statusPath,
      logsDir,
      preRunMetricsMtimes: snapshotMetricsMtimes(logsDir),
      pid: null,
      logWritable: true,
      error: null,
    };
    this.jobs.set(jobId, job);

    const stream = fs.createWriteStream(logPath, { flags: "a" });
    // Handle async open/write errors so an unwritable log does not crash the server or abort the run.
    let streamFailed = false;
    stream.on("error", (err: Error) => {
      streamFailed = true;
      job.logWritable = false;
      if (job.error === null) job.error = `Run log unavailable: ${err.message}`;
      logger.warn(`Flow job ${jobId}: run log ${logPath} could not be written: ${err.message}`);
    });
    stream.write(`$ ${this.makeBinary} ${argv.join(" ")}\n`);

    let child: ChildProcess;
    try {
      child = spawn(this.makeBinary, argv, {
        cwd,
        // Pass overrides directly to make without shell interpolation. The caller validates them separately.
        shell: false,
        // Create a process group so cancellation can signal OpenROAD grandchildren.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      stream.end();
      this._finish(job, "failed", null, null, (e as Error).message);
      return job;
    }

    job.pid = child.pid ?? null;
    this.children.set(jobId, child);
    child.stdout?.pipe(stream, { end: false });
    child.stderr?.pipe(stream, { end: false });

    child.on("error", (err) => {
      // Let queued log writes finish before settling a spawn error when the stream is healthy.
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this._finish(job, "failed", null, null, err.message);
      };
      if (streamFailed || stream.destroyed) {
        done();
        return;
      }
      stream.once("error", done);
      stream.end(done);
    });

    child.on("close", (code, signal) => {
      const status: FlowJobStatus =
        job.status === "cancelled" || job.status === "timed_out"
          ? job.status
          : code === 0
            ? "succeeded"
            : "failed";

      // Wait for queued log writes before finalizing the job when the log stream is healthy.
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this._finish(job, status, code, signal, null);
      };

      if (streamFailed || stream.destroyed) {
        done();
        return;
      }
      // An errored stream never emits `finish`, so listen for both.
      stream.once("error", done);
      stream.end(done);
    });

    const timeoutSeconds = spec.timeoutSeconds ?? settings.FLOW_RUN_TIMEOUT;
    if (timeoutSeconds > 0) {
      const timer = setTimeout(() => {
        if (job.status !== "running") return;
        job.status = "timed_out";
        job.error = `Flow run exceeded ${timeoutSeconds}s and was terminated`;
        this._killTree(jobId);
      }, timeoutSeconds * 1000);
      timer.unref?.();
      this.timers.set(jobId, timer);
    }

    logger.info(`Started flow job ${jobId}: make ${argv.join(" ")}`);
    return job;
  }

  get(jobId: string): FlowJob {
    const job = this.jobs.get(jobId);
    if (job === undefined) throw new FlowJobNotFoundError(jobId);
    return job;
  }

  list(): FlowJob[] {
    return [...this.jobs.values()];
  }

  /** Signal the whole process group, escalating to SIGKILL after a grace period. */
  cancel(jobId: string): FlowJob {
    const job = this.get(jobId);
    if (job.status !== "running") return job;
    job.status = "cancelled";
    job.error = "Cancelled by request";
    this._killTree(jobId);
    return job;
  }

  /** Resolve once the job leaves `running`, or after `timeoutMs`. */
  async waitFor(jobId: string, timeoutMs: number): Promise<FlowJob> {
    const job = this.get(jobId);
    if (job.status !== "running" || timeoutMs <= 0) return job;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      const list = this.waiters.get(jobId) ?? [];
      list.push(done);
      this.waiters.set(jobId, list);
    });

    return this.get(jobId);
  }

  /** Live progress plus the tail of the run log. */
  inspect(jobId: string, recentLines = DEFAULT_RECENT_LINES): {
    job: FlowJob;
    progress: RunProgress;
    recentLines: string[];
    logBytes: number;
    logTruncated: boolean;
    elapsedSeconds: number;
  } {
    const job = this.get(jobId);
    const tail = readLogTail(job.logPath, recentLines);
    const stage = detectCurrentStage(job.logsDir);
    const end = job.finishedAt === null ? Date.now() : Date.parse(job.finishedAt);

    return {
      job,
      progress: parseRunProgress(readLogTailText(job.logPath), stage),
      recentLines: tail.lines,
      logBytes: tail.totalBytes,
      logTruncated: tail.truncated,
      elapsedSeconds: Math.max(0, (end - Date.parse(job.startedAt)) / 1000),
    };
  }

  /** Terminate every running job. Used on server shutdown. */
  async shutdown(): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        job.status = "cancelled";
        job.error = "Server shutting down";
        this._killTree(job.jobId);
      }
    }
  }

  private _killTree(jobId: string): void {
    const child = this.children.get(jobId);
    const job = this.jobs.get(jobId);
    if (child === undefined || job?.pid == null) return;

    // Negative pid signals the entire detached process group, including child openroad processes.
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-job.pid!, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };

    signalGroup("SIGTERM");
    const killTimer = setTimeout(() => {
      if (this.children.has(jobId)) signalGroup("SIGKILL");
    }, FLOW_RUN_DEFAULTS.KILL_GRACE_MS);
    killTimer.unref?.();
  }

  private _finish(
    job: FlowJob,
    status: FlowJobStatus,
    code: number | null,
    signal: NodeJS.Signals | string | null,
    error: string | null,
  ): void {
    if (job.finishedAt !== null) return;
    job.status = status;
    job.exitCode = code;
    job.signal = signal === null ? null : String(signal);
    job.finishedAt = new Date().toISOString();
    if (error !== null) job.error = error;

    const timer = this.timers.get(job.jobId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(job.jobId);
    }
    this.children.delete(job.jobId);

    try {
      fs.writeFileSync(job.statusPath, `RC=${code ?? ""}\nSTATUS=${status}\n`);
    } catch {
      /* best effort */
    }

    for (const resolve of this.waiters.get(job.jobId) ?? []) resolve();
    this.waiters.delete(job.jobId);
    logger.info(`Flow job ${job.jobId} ${status} (exit ${String(code)})`);
  }
}

export const flowJobs = new FlowJobRegistry();
