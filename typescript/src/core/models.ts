import { z } from "zod";

export enum SessionState {
  CREATING = "creating",
  ACTIVE = "active",
  TERMINATED = "terminated",
  ERROR = "error",
}

export enum ProcessState {
  STOPPED = "stopped",
  STARTING = "starting",
  RUNNING = "running",
  ERROR = "error",
}

export interface InteractiveSessionInfo {
  sessionId: string;
  createdAt: string;
  isAlive: boolean;
  commandCount: number;
  bufferSize: number;
  uptimeSeconds: number | null;
  state: SessionState | null;
  error?: string | null;
}

export interface InteractiveExecResult {
  output: string;
  sessionId: string | null;
  timestamp: string;
  executionTime: number;
  commandCount: number;
  /** Session buffer capacity in characters (unlike InteractiveSessionInfo.bufferSize, which is live residual size). */
  bufferSize: number;
  truncated: boolean;
  /** Characters dropped from the START of the output. 0 when complete. */
  bytesDiscarded: number;
  /** Total raw characters produced before ANSI and sentinel stripping. */
  totalBytes: number;
  error?: string | null;
}

export interface CommandHistoryEntry {
  command: string;
  timestamp: string;
  commandNumber: number;
  executionStart: number;
  executionTime?: number;
  outputLength?: number;
}

export interface SessionDetailedMetrics {
  sessionId: string;
  state: string;
  isAlive: boolean;
  createdAt: string;
  lastActivity: string;
  uptimeSeconds: number;
  idleSeconds: number;
  commands: {
    totalExecuted: number;
    currentCount: number;
    historyLength: number;
  };
  performance: {
    totalCpuTime: number;
    peakMemoryMb: number;
    currentMemoryMb: number;
  };
  buffer: {
    currentSize: number;
    maxSize: number;
    utilizationPercent: number;
  };
  timeout: {
    configuredSeconds: number | null;
    isTimedOut: boolean;
  };
}

export interface ManagerMetrics {
  manager: {
    totalSessions: number;
    activeSessions: number;
    terminatedSessions: number;
    maxSessions: number;
    utilizationPercent: number;
  };
  aggregate: {
    totalCommands: number;
    totalCpuTime: number;
    totalMemoryMb: number;
    avgMemoryPerSession: number;
  };
  sessions: SessionDetailedMetrics[];
}

const errorField = z.string().nullable().default(null);

export const InteractiveSessionListResult = z.object({
  sessions: z.array(z.custom<InteractiveSessionInfo>()).default([]),
  totalCount: z.number().default(0),
  activeCount: z.number().default(0),
  error: errorField,
});
export type InteractiveSessionListResult = z.infer<typeof InteractiveSessionListResult>;

export const SessionTerminationResult = z.object({
  sessionId: z.string(),
  terminated: z.boolean(),
  wasAlive: z.boolean().default(false),
  force: z.boolean().default(false),
  error: errorField,
});
export type SessionTerminationResult = z.infer<typeof SessionTerminationResult>;

export const SessionInspectionResult = z.object({
  sessionId: z.string(),
  metrics: z.custom<SessionDetailedMetrics>().nullable().default(null),
  error: errorField,
});
export type SessionInspectionResult = z.infer<typeof SessionInspectionResult>;

export const SessionHistoryResult = z.object({
  sessionId: z.string(),
  history: z.array(z.custom<CommandHistoryEntry>()).default([]),
  totalCommands: z.number().default(0),
  limit: z.number().nullable().default(null),
  search: z.string().nullable().default(null),
  error: errorField,
});
export type SessionHistoryResult = z.infer<typeof SessionHistoryResult>;

export const SessionMetricsResult = z.object({
  metrics: z.custom<ManagerMetrics>().nullable().default(null),
  error: errorField,
});
export type SessionMetricsResult = z.infer<typeof SessionMetricsResult>;

export interface SessionOutputRecord {
  commandNumber: number;
  command: string;
  timestamp: string;
  output: string;
  truncated: boolean;
}

export interface SessionGrepMatch {
  commandNumber: number;
  command: string;
  /** 1-based line number within that command's output. */
  lineNumber: number;
  line: string;
  before?: string[];
  after?: string[];
}

export interface SessionGrepResult {
  matches: SessionGrepMatch[];
  totalMatches: number;
  truncated: boolean;
  /** Applied as regex, literal (invalid regex), or literal fallback after zero regex matches. */
  patternKind: "regex" | "substring" | "substring-fallback";
  searchedCommands: number;
  searchedLines: number;
  retainedChars: number;
  evictedCommands: number;
}

export const SessionGrepOutputResult = z.object({
  sessionId: z.string().nullable().default(null),
  pattern: z.string().nullable().default(null),
  matches: z.array(z.custom<SessionGrepMatch>()).default([]),
  totalMatches: z.number().default(0),
  truncated: z.boolean().default(false),
  patternKind: z.string().nullable().default(null),
  searchedCommands: z.number().default(0),
  searchedLines: z.number().default(0),
  retainedChars: z.number().default(0),
  evictedCommands: z.number().default(0),
  message: z.string().nullable().default(null),
  error: errorField,
});
export type SessionGrepOutputResult = z.infer<typeof SessionGrepOutputResult>;

export interface OrfsStageMetrics {
  stage: string;
  metricsPath: string | null;
  metrics: Record<string, unknown>;
  /** Keys recorded more than once in the stage file, whose values in `metrics` are arrays. */
  repeatedMetrics: string[];
  log: {
    path: string;
    errors: string[];
    warnings: string[];
    errorCount: number;
    warningCount: number;
    truncated: boolean;
  } | null;
  error?: string | null;
}

export interface QorMetricVerdict {
  metric: string;
  value: number;
  baseValue: number | null;
  deltaPct: number | null;
  thresholdPct: number | null;
  thresholdValue: number | null;
  comparison: string | number | null;
  ruleSource: string;
}

/** QoR verdict from the dashboard (`unreachable` means no answer, not a QoR failure). */
export interface QorCheck {
  status: "pass" | "fail" | "inconclusive" | "no_baseline" | "unreachable";
  message: string | null;
  baseline: {
    strategy: string | null;
    commit: string | null;
    buildUrl: string | null;
    pipeline: string | null;
  } | null;
  totals: { passed: number; failed: number; missingFromBaseline: number } | null;
  failing: QorMetricVerdict[];
  checked: number;
}

export const OrfsMetricsResult = z.object({
  platform: z.string().nullable().default(null),
  design: z.string().nullable().default(null),
  variant: z.string().nullable().default(null),
  stage: z.string().nullable().default(null),
  logsPath: z.string().nullable().default(null),
  stages: z.array(z.custom<OrfsStageMetrics>()).default([]),
  availableStages: z.array(z.string()).default([]),
  qorCheck: z.custom<QorCheck>().nullable().default(null),
  message: z.string().nullable().default(null),
  error: errorField,
});
export type OrfsMetricsResult = z.infer<typeof OrfsMetricsResult>;

export const ImageInfo = z.object({
  filename: z.string(),
  path: z.string(),
  sizeBytes: z.number(),
  modifiedTime: z.string(),
  type: z.string(),
});
export type ImageInfo = z.infer<typeof ImageInfo>;

export const ImageMetadata = z.object({
  filename: z.string(),
  format: z.string(),
  sizeBytes: z.number(),
  width: z.number().nullable().default(null),
  height: z.number().nullable().default(null),
  modifiedTime: z.string(),
  stage: z.string(),
  type: z.string(),
  compressionApplied: z.boolean().default(false),
  originalSizeBytes: z.number().nullable().default(null),
  originalWidth: z.number().nullable().default(null),
  originalHeight: z.number().nullable().default(null),
  compressionRatio: z.number().nullable().default(null),
});
export type ImageMetadata = z.infer<typeof ImageMetadata>;

export const ListImagesResult = z.object({
  runPath: z.string().nullable().default(null),
  totalImages: z.number().nullable().default(null),
  imagesByStage: z.record(z.string(), z.array(ImageInfo)).nullable().default(null),
  message: z.string().nullable().default(null),
  error: errorField,
});
export type ListImagesResult = z.infer<typeof ListImagesResult>;

export const ReadImageResult = z.object({
  imageData: z.string().nullable().default(null),
  metadata: ImageMetadata.nullable().default(null),
  message: z.string().nullable().default(null),
  error: errorField,
});
export type ReadImageResult = z.infer<typeof ReadImageResult>;
