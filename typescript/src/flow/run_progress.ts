import fs from "node:fs";
import path from "node:path";

/** Tail window read per poll so multi-MB route logs are never read in full. */
export const LOG_TAIL_BYTES = 64 * 1024;

export const DEFAULT_RECENT_LINES = 50;

const ITERATION_LINE = /Start (\d+)(?:st|nd|rd|th) optimization iteration/g;
const COMPLETING_LINE = /Completing (\d+)% with (\d+) violations/g;
const VIOLATION_TOTAL_LINE = /Number of violations = (\d+)/g;
// [INFO DRT-0267] cpu time = 00:00:13, elapsed time = 00:00:04, memory = 557.72 (MB), peak = 570.05 (MB)
const RESOURCE_LINE =
  /cpu time = (\d+):(\d+):(\d+), elapsed time = (\d+):(\d+):(\d+), memory = ([\d.]+) \(MB\), peak = ([\d.]+) \(MB\)/g;

function lastMatch(text: string, re: RegExp): RegExpMatchArray | null {
  re.lastIndex = 0;
  let last: RegExpMatchArray | null = null;
  for (;;) {
    const m = re.exec(text);
    if (m === null) return last;
    last = m;
  }
}

function toSeconds(h: string, m: string, s: string): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

export interface RunProgress {
  /** ORFS stage currently executing, from the newest `*.tmp.log`. */
  currentStage: string | null;
  iteration: number | null;
  percent: number | null;
  violations: number | null;
  /** Violation total reported at the end of an iteration. */
  iterationViolations: number | null;
  cpuSeconds: number | null;
  elapsedSeconds: number | null;
  memoryMb: number | null;
  peakMemoryMb: number | null;
}

/** Parse progress and DRT-0267 resource metrics from a run log tail (`pidusage` on `make` misses grandchild `openroad`). */
export function parseRunProgress(tail: string, currentStage: string | null): RunProgress {
  const iterationMatch = lastMatch(tail, ITERATION_LINE);
  const completingMatch = lastMatch(tail, COMPLETING_LINE);
  const violationMatch = lastMatch(tail, VIOLATION_TOTAL_LINE);
  const resourceMatch = lastMatch(tail, RESOURCE_LINE);

  return {
    currentStage,
    iteration: iterationMatch ? Number(iterationMatch[1]) : null,
    percent: completingMatch ? Number(completingMatch[1]) : null,
    violations: completingMatch ? Number(completingMatch[2]) : null,
    iterationViolations: violationMatch ? Number(violationMatch[1]) : null,
    cpuSeconds: resourceMatch
      ? toSeconds(resourceMatch[1]!, resourceMatch[2]!, resourceMatch[3]!)
      : null,
    elapsedSeconds: resourceMatch
      ? toSeconds(resourceMatch[4]!, resourceMatch[5]!, resourceMatch[6]!)
      : null,
    memoryMb: resourceMatch ? Number(resourceMatch[7]) : null,
    peakMemoryMb: resourceMatch ? Number(resourceMatch[8]) : null,
  };
}

/** Return the newest `*.tmp.log` stem in `logsDir`, which ORFS renames to `*.log` on stage completion. */
export function detectCurrentStage(logsDir: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(logsDir);
  } catch {
    return null;
  }

  let newest: { stem: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!entry.endsWith(".tmp.log")) continue;
    const stem = entry.slice(0, -".tmp.log".length);
    try {
      const { mtimeMs } = fs.statSync(path.join(logsDir, entry));
      if (newest === null || mtimeMs > newest.mtimeMs) newest = { stem, mtimeMs };
    } catch {
      /* raced with rename to .log */
    }
  }
  return newest?.stem ?? null;
}

export interface LogTail {
  lines: string[];
  totalBytes: number;
  truncated: boolean;
}

/** Read the last `maxLines` lines of a log without loading the whole file. */
export function readLogTail(logPath: string, maxLines = DEFAULT_RECENT_LINES): LogTail {
  let fd: number;
  let totalBytes: number;
  try {
    totalBytes = fs.statSync(logPath).size;
    fd = fs.openSync(logPath, "r");
  } catch {
    return { lines: [], totalBytes: 0, truncated: false };
  }

  try {
    const readBytes = Math.min(totalBytes, LOG_TAIL_BYTES);
    const buffer = Buffer.allocUnsafe(readBytes);
    fs.readSync(fd, buffer, 0, readBytes, totalBytes - readBytes);
    const text = buffer.toString("utf8");
    // Drop the first line when reading from a nonzero offset, because it may be partial.
    const all = text.split(/\r?\n/);
    if (readBytes < totalBytes && all.length > 0) all.shift();
    while (all.length > 0 && all[all.length - 1] === "") all.pop();

    const lines = all.slice(-maxLines);
    return {
      lines,
      totalBytes,
      truncated: readBytes < totalBytes || all.length > lines.length,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readLogTailText(logPath: string): string {
  return readLogTail(logPath, Number.MAX_SAFE_INTEGER).lines.join("\n");
}
