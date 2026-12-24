import { EXIT_CODE_ERROR, FORCE_EXIT_DELAY_SECONDS } from "../constants.js";
import { getLogger } from "./logging.js";

const logger = getLogger("cleanup");

type CleanupHandler = () => Promise<void> | void;

/** Coordinates graceful shutdown on signals or transport close. Signals also start an unref'd force-exit timer. */
export class CleanupManager {
  private shutdownInitiated = false;
  private readonly handlers: CleanupHandler[] = [];

  private resolveShutdown: (() => void) | null = null;
  private readonly shutdownPromise: Promise<void> = new Promise((resolve) => {
    this.resolveShutdown = resolve;
  });

  registerAsyncCleanupHandler(handler: CleanupHandler): void {
    this.handlers.push(handler);
  }

  setupSignalHandlers(): void {
    const onSignal = (signal: NodeJS.Signals): void => {
      if (this.shutdownInitiated) return;
      logger.info(
        `Received ${signal}, shutting down (forcing exit in ${FORCE_EXIT_DELAY_SECONDS}s if it hangs)`,
      );
      // Unref'd force-exit safety net; exits non-zero if graceful shutdown hangs.
      const timer = setTimeout(() => {
        logger.error(
          `Graceful shutdown did not complete within ${FORCE_EXIT_DELAY_SECONDS}s; forcing exit`,
        );
        process.exit(EXIT_CODE_ERROR);
      }, FORCE_EXIT_DELAY_SECONDS * 1000);
      timer.unref();
      this.triggerShutdown();
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }

  triggerShutdown(): void {
    if (this.shutdownInitiated) return;
    this.shutdownInitiated = true;
    this.resolveShutdown?.();
  }

  async waitForShutdown(): Promise<void> {
    await this.shutdownPromise;
  }

  async runHandlers(): Promise<void> {
    for (const handler of this.handlers) {
      try {
        await handler();
      } catch (e) {
        logger.error(`Error in cleanup handler: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

export const cleanupManager = new CleanupManager();
