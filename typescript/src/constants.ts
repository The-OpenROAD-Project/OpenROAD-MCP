export const EXIT_CODE_ERROR = 1;
export const EXIT_CODE_KEYBOARD_INTERRUPT = 130;

export const MAX_COMMAND_COMPLETION_WINDOW = 0.1;

export const PROCESS_SHUTDOWN_TIMEOUT = 2.0;
export const FORCE_EXIT_DELAY_SECONDS = 2;

export const RECENT_OUTPUT_LINES = 20;
export const LAST_COMMANDS_COUNT = 5;

export const BYTES_TO_MB = 1024 * 1024;

export const UTILIZATION_PERCENTAGE_BASE = 100;
export const LARGE_BUFFER_THRESHOLD = 10 * 1024 * 1024;
export const SIGNIFICANT_LOG_THRESHOLD = 100_000;

export const CHUNK_JOIN_THRESHOLD = 100;

/** Per-session retention limits for searchable command output (oldest evicted first). */
export const OUTPUT_HISTORY_DEFAULTS = {
  MAX_CHARS: 256 * 1024,
  MAX_COMMANDS: 50,
} as const;

/**
 * Defaults for background ORFS make runs: route takes hours, and MAX_JOBS is
 * small because flow runs are heavy and otherwise unbounded on the server.
 */
export const FLOW_RUN_DEFAULTS = {
  TIMEOUT_SECONDS: 6 * 60 * 60,
  MAX_JOBS: 2,
  /** Grace period between SIGTERM and SIGKILL when stopping a run. */
  KILL_GRACE_MS: 5000,
} as const;

/** QoR dashboard API base URL used when `check_qor` is enabled. */
export const DEFAULT_QOR_API_URL = "https://dashboard.precisioninno.com/api";

/**
 * Platforms that `check_qor` may send to the QoR dashboard: the platform
 * directories of the public ORFS repository (`flow/platforms`, without `common`).
 * Any other platform may carry private PDK data, so its metrics stay local.
 * Add a platform here when ORFS adds a public one.
 */
export const PUBLIC_QOR_PLATFORMS: readonly string[] = [
  "asap7",
  "gf180",
  "gt2n",
  "ihp-sg13g2",
  "nangate45",
  "sky130hd",
  "sky130hs",
  "sky130io",
  "sky130ram",
];

/**
 * Report-image payload ceiling (base64 KB) and longest-edge resize bounds (px).
 * MAX_DIMENSION matches the ceiling vision models downsample to, so larger
 * images cost payload without adding detail.
 */
export const IMAGE_DEFAULTS = {
  MAX_BASE64_KB: 1024,
  MAX_DIMENSION: 1568,
  MIN_DIMENSION: 512,
} as const;

/** Banner prepended to truncated command output so callers cannot mistake a partial tail for complete output. */
export function truncationNotice(
  discarded: number,
  total: number,
  retained: number,
): string {
  const n = (v: number): string => v.toLocaleString("en-US");
  return (
    `[TRUNCATED: ${n(discarded)} of ${n(total)} characters were discarded from the START of this output.\n` +
    ` What follows is the LAST ${n(retained)} characters only, and may begin mid-line. Any error or\n` +
    ` warning printed before this point is NOT visible here. Narrow the query and re-run.]\n` +
    `---\n`
  );
}

export const LARGE_IO_THRESHOLD = 10_000;
export const SLOW_OPERATION_THRESHOLD = 1.0;

export const MAX_COMMAND_HISTORY = 1000;

/** Wide PTY width and TERM=dumb prevent OpenROAD's line editor from horizontally scrolling and redrawing long commands. */
export const PTY_COLS = 4096;
export const PTY_ROWS = 24;
export const PTY_TERM = "dumb";

/** Raw-mode line editors bind CR (not LF) to accept-line. */
export const PTY_LINE_TERMINATOR = "\r";

/** Startup handshake budget covering cold OpenROAD launch plus probe round-trip. */
export const SESSION_HANDSHAKE_TIMEOUT_MS = 10_000;
