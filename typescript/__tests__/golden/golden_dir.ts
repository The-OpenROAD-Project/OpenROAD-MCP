import { fileURLToPath } from "node:url";
import path from "node:path";

/** Return the absolute path to the committed golden fixtures directory. */
export function goldenDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
}
