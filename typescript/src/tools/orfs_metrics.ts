import fs from "node:fs";
import path from "node:path";
import { getSettings } from "../config/settings.js";
import type { OpenROADManager } from "../core/manager.js";
import { OrfsMetricsResult } from "../core/models.js";
import type { OrfsStageMetrics } from "../core/models.js";
import { ValidationError } from "../exceptions.js";
import {
  validatePathSegment,
  validateSafePathContainment,
} from "../utils/path_security.js";
import { BaseTool } from "./base.js";
import { checkQor } from "./qor_check.js";

// Map ORFS metric namespaces onto stage filename fragments.
const NAMESPACE_ALIASES: Record<string, string> = {
  placeopt: "place_resized",
  detailedplace: "place_dp",
  globalplace: "place_gp",
  globalroute: "grt",
  detailedroute: "route",
  finish: "report",
};

// Map stage group names onto ORFS numeric prefixes.
const GROUP_ALIASES: Record<string, string> = {
  synth: "1_",
  synthesis: "1_",
  floorplan: "2_",
  place: "3_",
  placement: "3_",
  cts: "4_",
  route: "5_",
  routing: "5_",
  finish: "6_",
};

const MAX_LOG_LINES = 50;

// Match ORFS tagged diagnostics only, ignoring untagged prose.
const ERROR_LINE = /^\s*\[ERROR\s+[^\]]*\]/;
const WARNING_LINE = /^\s*\[WARNING\s+[^\]]*\]/;

export type MetricValue = unknown;

export interface ParsedMetrics {
  metrics: Record<string, MetricValue>;
  repeatedMetrics: string[];
}

/**
 * Parse an ORFS stage JSON file without losing repeated top-level keys.
 * ORFS appends a block per sub-run so keys legitimately repeat; `JSON.parse`
 * collapses duplicates before any reviver runs, so we validate with `JSON.parse`
 * then walk top-level key/value spans in file order.
 */
export function parseMetricsPreservingDuplicates(text: string): ParsedMetrics {
  const validated: unknown = JSON.parse(text);
  if (validated === null || typeof validated !== "object" || Array.isArray(validated)) {
    throw new SyntaxError("Metrics file must contain a JSON object at the top level");
  }

  const ordered: Array<[string, unknown]> = [];
  let i = 0;
  const n = text.length;

  const skipWhitespace = (): void => {
    while (i < n && /\s/.test(text[i]!)) i += 1;
  };

  const readString = (): string => {
    const start = i;
    i += 1;
    while (i < n) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(text.slice(start, i)) as string;
      }
      i += 1;
    }
    throw new SyntaxError("Unterminated string in metrics file");
  };

  const readValue = (): unknown => {
    skipWhitespace();
    const start = i;
    const ch = text[i];
    if (ch === '"') {
      readString();
      return JSON.parse(text.slice(start, i));
    }
    if (ch === "{" || ch === "[") {
      let depth = 0;
      while (i < n) {
        const c = text[i]!;
        if (c === '"') {
          readString();
          continue;
        }
        if (c === "{" || c === "[") depth += 1;
        else if (c === "}" || c === "]") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            return JSON.parse(text.slice(start, i));
          }
        }
        i += 1;
      }
      throw new SyntaxError("Unterminated object or array in metrics file");
    }
    while (i < n && !",}\n\r\t ".includes(text[i]!)) i += 1;
    return JSON.parse(text.slice(start, i).trim());
  };

  skipWhitespace();
  if (text[i] !== "{") throw new SyntaxError("Metrics file must start with '{'");
  i += 1;

  for (;;) {
    skipWhitespace();
    if (i >= n) break;
    if (text[i] === "}") break;
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    if (text[i] !== '"') break;
    const key = readString();
    skipWhitespace();
    if (text[i] !== ":") throw new SyntaxError(`Expected ':' after key '${key}'`);
    i += 1;
    ordered.push([key, readValue()]);
  }

  const counts = new Map<string, number>();
  for (const [key] of ordered) counts.set(key, (counts.get(key) ?? 0) + 1);

  const metrics: Record<string, MetricValue> = {};
  const repeatedMetrics: string[] = [];
  for (const [key, value] of ordered) {
    if ((counts.get(key) ?? 0) > 1) {
      if (!Array.isArray(metrics[key])) {
        metrics[key] = [];
        repeatedMetrics.push(key);
      }
      (metrics[key] as unknown[]).push(value);
    } else {
      metrics[key] = value;
    }
  }

  return { metrics, repeatedMetrics };
}

/** Resolve the platform for `design`, throwing if missing or ambiguous. */
export function resolvePlatform(design: string, platform?: string | null): string {
  const settings = getSettings();
  const platforms = settings.platforms;

  if (platform != null && platform !== "") {
    if (!platforms.includes(platform)) {
      throw new ValidationError(
        `Platform '${platform}' not found. Available platforms: ${platforms.join(", ") || "none"}`,
      );
    }
    if (!settings.designs(platform).includes(design)) {
      throw new ValidationError(
        `Design '${design}' not found for platform '${platform}'. ` +
          `Available designs: ${settings.designs(platform).join(", ") || "none"}`,
      );
    }
    return platform;
  }

  const matches = platforms.filter((p) => settings.designs(p).includes(design));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) {
    const known = platforms
      .flatMap((p) => settings.designs(p).map((d) => `${p}/${d}`))
      .join(", ");
    throw new ValidationError(
      `Design '${design}' not found under any platform. Available designs: ${known || "none"}`,
    );
  }
  throw new ValidationError(
    `Design '${design}' exists under multiple platforms (${matches.join(", ")}). ` +
      `Pass platform to disambiguate.`,
  );
}

function availableStems(logsDir: string): { withMetrics: string[]; logOnly: string[] } {
  let entries: string[];
  try {
    entries = fs.readdirSync(logsDir);
  } catch {
    return { withMetrics: [], logOnly: [] };
  }
  const json = new Set<string>();
  const logs = new Set<string>();
  for (const e of entries) {
    if (e.endsWith(".json")) json.add(e.slice(0, -".json".length));
    else if (e.endsWith(".log")) logs.add(e.slice(0, -".log".length));
  }
  const withMetrics = [...json].sort();
  const logOnly = [...logs].filter((s) => !json.has(s)).sort();
  return { withMetrics, logOnly };
}

/**
 * Resolve a stage name, metric namespace, or exact stem against discovered stems.
 * Uses discovery rather than a hardcoded stem table because ORFS renumbers stages between releases.
 */
export function resolveStages(stems: string[], stage: string): string[] {
  const wanted = stage.trim().toLowerCase();
  if (wanted === "" || wanted === "all") return [...stems];

  const exact = stems.filter((s) => s.toLowerCase() === wanted);
  if (exact.length > 0) return exact;

  const namespaceFragment = NAMESPACE_ALIASES[wanted];
  if (namespaceFragment !== undefined) {
    const hits = stems.filter((s) => s.toLowerCase().includes(namespaceFragment));
    if (hits.length > 0) return hits;
  }

  const groupPrefix = GROUP_ALIASES[wanted];
  if (groupPrefix !== undefined) {
    const hits = stems.filter((s) => s.startsWith(groupPrefix));
    if (hits.length > 0) return hits;
  }

  return stems.filter((s) => s.toLowerCase().includes(wanted));
}

export interface LogDiagnostics {
  path: string;
  errors: string[];
  warnings: string[];
  errorCount: number;
  warningCount: number;
  truncated: boolean;
}

export function extractLogDiagnostics(logPath: string, relPath: string): LogDiagnostics | null {
  let text: string;
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch {
    return null;
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  let errorCount = 0;
  let warningCount = 0;

  for (const line of text.split(/\r?\n/)) {
    if (ERROR_LINE.test(line)) {
      errorCount += 1;
      if (errors.length < MAX_LOG_LINES) errors.push(line.trim());
    } else if (WARNING_LINE.test(line)) {
      warningCount += 1;
      if (warnings.length < MAX_LOG_LINES) warnings.push(line.trim());
    }
  }

  return {
    path: relPath,
    errors,
    warnings,
    errorCount,
    warningCount,
    truncated: errorCount > errors.length || warningCount > warnings.length,
  };
}

function failure(error: string, message: string): string {
  return JSON.stringify({
    platform: null,
    design: null,
    variant: null,
    stage: null,
    logs_path: null,
    stages: [],
    available_stages: [],
    qor_check: null,
    message,
    error,
  });
}

/** Read ORFS per-stage metrics, tagged log diagnostics, and optional QoR dashboard verdicts. */
export class ReadOrfsMetricsTool extends BaseTool {
  constructor(manager: OpenROADManager) {
    super(manager);
  }

  async execute(
    design: string,
    stage = "all",
    platform?: string | null,
    variant = "base",
    checkQorRequested = false,
  ): Promise<string> {
    let resolvedPlatform: string;
    try {
      validatePathSegment(design, "design");
      validatePathSegment(variant, "variant");
      resolvedPlatform = resolvePlatform(design, platform);
    } catch (e) {
      if (e instanceof ValidationError) {
        return failure(e.constructor.name, e.message);
      }
      return failure("UnexpectedError", (e as Error).message ?? String(e));
    }

    const settings = getSettings();
    const flowPath = settings.flowPath;
    const logsBase = path.join(flowPath, "logs", resolvedPlatform, design);
    const logsDir = path.join(logsBase, variant);

    try {
      validateSafePathContainment(logsDir, path.join(flowPath, "logs"), "logs directory");
    } catch (e) {
      return failure((e as ValidationError).constructor.name, (e as Error).message);
    }

    if (!fs.existsSync(logsDir)) {
      let variants: string[] = [];
      try {
        variants = fs
          .readdirSync(logsBase, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
      } catch {
        variants = [];
      }
      return failure(
        "RunNotFound",
        `No logs for ${resolvedPlatform}/${design} variant '${variant}'. ` +
          `Available variants: ${variants.join(", ") || "none"}`,
      );
    }

    const { withMetrics, logOnly } = availableStems(logsDir);
    const allStems = [...withMetrics, ...logOnly].sort();
    const selected = resolveStages(allStems, stage);

    if (selected.length === 0) {
      return failure(
        "StageNotFound",
        `Stage '${stage}' matched nothing for ${resolvedPlatform}/${design}/${variant}. ` +
          `Available stages: ${allStems.join(", ") || "none"}`,
      );
    }

    const relLogs = path.relative(flowPath, logsDir);
    const stages: OrfsStageMetrics[] = [];

    for (const stem of selected) {
      const metricsPath = path.join(logsDir, `${stem}.json`);
      const logPath = path.join(logsDir, `${stem}.log`);

      let metrics: Record<string, unknown> = {};
      let repeatedMetrics: string[] = [];
      let stageError: string | null = null;
      let relMetrics: string | null = null;

      if (fs.existsSync(metricsPath)) {
        relMetrics = path.relative(flowPath, metricsPath);
        try {
          const parsed = parseMetricsPreservingDuplicates(fs.readFileSync(metricsPath, "utf8"));
          metrics = parsed.metrics;
          repeatedMetrics = parsed.repeatedMetrics;
        } catch (e) {
          // Report malformed metrics on the stage rather than dropping its log diagnostics.
          stageError = `MalformedMetrics: ${(e as Error).message}`;
        }
      }

      stages.push({
        stage: stem,
        metricsPath: relMetrics,
        metrics,
        repeatedMetrics,
        log: extractLogDiagnostics(logPath, path.relative(flowPath, logPath)),
        error: stageError,
      });
    }

    const qorCheck = checkQorRequested
      ? await checkQor(
          { platform: resolvedPlatform, design, variant, stages },
          getSettings().QOR_API_URL,
        )
      : null;

    return this.formatResult(
      OrfsMetricsResult.parse({
        platform: resolvedPlatform,
        design,
        variant,
        stage,
        logsPath: relLogs,
        stages,
        availableStages: allStems,
        qorCheck,
      }) as unknown as Record<string, unknown>,
    );
  }
}
