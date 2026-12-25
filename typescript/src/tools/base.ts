import type { OpenROADManager } from "../core/manager.js";

function camelToSnakeKey(key: string): string {
  // Preserve keys with '_' or ':' or no lowercase letters (ORFS make variables and site-qualified metrics).
  if (key.includes("_") || key.includes(":") || !/[a-z]/.test(key)) return key;
  return key.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

/** Recursively convert camelCase keys to snake_case, except the keys that `camelToSnakeKey` preserves. */
export function toSnakeCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSnakeCase);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        camelToSnakeKey(k),
        toSnakeCase(v),
      ]),
    );
  }
  return value;
}

/** Base class for MCP tools providing manager access and snake_case JSON serialization. */
export abstract class BaseTool {
  protected constructor(protected readonly manager: OpenROADManager) {}

  protected formatResult(result: Record<string, unknown>): string {
    return JSON.stringify(toSnakeCase(result));
  }
}
