import { spawnSync } from "node:child_process";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { OpenROADManager } from "../../src/core/manager.js";

// Runs only when `openroad` is on PATH; self-skips otherwise.

const ESC = "\x1b";

function hasOpenROAD(): boolean {
  try {
    const r = spawnSync("openroad", ["-version"], { timeout: 15000 });
    return r.status === 0 || (r.stdout != null && r.stdout.length > 0);
  } catch {
    return false;
  }
}

async function waitUntilAsync(
  check: () => Promise<boolean>,
  deadlineMs: number,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise<void>((r) => setTimeout(r, intervalMs));
  }
  return check();
}

// Drain startup banner; assertions below check evaluated output rather than echoed commands.
async function warmUp(manager: OpenROADManager, id: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await manager.executeCommand(id, "puts [expr 21*2]");
    if (r.output.includes("42")) return;
  }
  throw new Error("OpenROAD REPL never became ready");
}

describe.skipIf(!hasOpenROAD())("OpenROAD REPL integration", () => {
  let manager: OpenROADManager;
  let sessionId: string;

  beforeAll(async () => {
    manager = new OpenROADManager();
    sessionId = await manager.createSession({});
    await warmUp(manager, sessionId);
  }, 60000);

  afterAll(async () => {
    await manager.cleanupAll();
  });

  it("completion detection captures evaluated string output", async () => {
    const result = await manager.executeCommand(sessionId, "puts [string repeat AB 5]");
    expect(result.error).toBeNull();
    expect(result.output).toContain("ABABABABAB");
    expect(result.output).not.toContain("openroad>");
    expect(result.output).not.toContain(ESC);
  }, 30000);

  it("evaluates Tcl expressions", async () => {
    const result = await manager.executeCommand(sessionId, "puts [expr {123 + 456}]");
    expect(result.error).toBeNull();
    expect(result.output).toContain("579");
  }, 30000);

  it("completion detection is stable across repeated commands", async () => {
    for (let i = 0; i < 5; i++) {
      const n = 5 + i;
      const marker = "Y".repeat(n);
      const result = await manager.executeCommand(sessionId, `puts [string repeat Y ${n}]`);
      expect(result.error).toBeNull();
      expect(result.output).toContain(marker);
    }
  }, 60000);

  it("buffers large output without truncation", async () => {
    const result = await manager.executeCommand(
      sessionId,
      "for {set i 0} {$i < 2000} {incr i} { puts [expr {$i + 100000}] }",
    );
    expect(result.error).toBeNull();
    expect(result.output).toContain("100000");
    expect(result.output).toContain("101999");
    expect(result.output.length).toBeGreaterThan(10000);
  }, 45000);

  it("reports is_alive === false after the process exits", async () => {
    const exitId = await manager.createSession({});
    expect((await manager.getSessionInfo(exitId)).isAlive).toBe(true);

    try {
      await manager.executeCommand(exitId, "exit");
    } catch {
      /* process exited mid-read */
    }

    // getInfo() recomputes liveness via checkAlive(); the session stays mapped
    // until the next cleanup pass, so this does not throw.
    const dead = await waitUntilAsync(
      async () => !(await manager.getSessionInfo(exitId)).isAlive,
      10000,
    );
    expect(dead).toBe(true);
    expect((await manager.getSessionInfo(exitId)).isAlive).toBe(false);
  }, 30000);
});
