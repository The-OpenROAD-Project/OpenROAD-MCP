import pidusage from "pidusage";
import { Mutex } from "async-mutex";
import { ANSIDecoder } from "../utils/ansi_decoder.js";
import { getLogger } from "../utils/logging.js";
import { getSettings } from "../config/settings.js";
import type { Settings } from "../config/settings.js";
import { SessionState } from "../core/models.js";
import type {
  SessionGrepMatch,
  SessionGrepResult,
  SessionOutputRecord,
} from "../core/models.js";
import type {
  CommandHistoryEntry,
  InteractiveExecResult,
  InteractiveSessionInfo,
  SessionDetailedMetrics,
} from "../core/models.js";
import {
  BYTES_TO_MB,
  MAX_COMMAND_COMPLETION_WINDOW,
  MAX_COMMAND_HISTORY,
  OUTPUT_HISTORY_DEFAULTS,
  PTY_LINE_TERMINATOR,
  truncationNotice,
  UTILIZATION_PERCENTAGE_BASE,
} from "../constants.js";
import { CircularBuffer } from "./buffer.js";
import { SessionError, SessionTerminatedError } from "./models.js";
import { PtyHandler } from "./pty_handler.js";

// Completion sentinel assembled via Tcl join so PTY echo never contains the literal marker.
const SENTINEL_MARKER = (nonce: string): string => `ORMCP-DONE-${nonce}`;
const SENTINEL_COMMAND = (nonce: string): string => `puts "[join {ORMCP DONE ${nonce}} -]"`;

// Matches any sentinel, including stale ones left by timed-out commands.
const ANY_SENTINEL_LINE = /ORMCP[-\s]DONE[-\s][0-9a-z]+/i;

const SENTINEL_TOKEN_HEAD = /ORMCP[-\s]DONE[-\s]/i;
const SENTINEL_ECHO_PREFIX = 'puts "[join {';
const SENTINEL_ECHO_SUFFIX = '} -]"';
const STALE_NONCE = /^[0-9a-z]+/;

// Startup probe assembled via join so PTY echo alone cannot satisfy readiness.
const PROBE_COMMAND = `puts "[join {ORMCP READY OK} -]"`;
const PROBE_TOKEN = "ORMCP-READY-OK";

// Recheck liveness while waiting for the sentinel so a silent PTY exit is detected before the command timeout.
const SENTINEL_POLL_MS = 200;

const ERROR_PATTERNS: Array<[RegExp, string]> = [
  [/invalid command name "([^"]+)"/i, "Invalid command: {0}"],
  [/wrong # args: should be "([^"]+)"/i, "Wrong arguments for command: {0}"],
  [/can't read file "?([^".\s]+)"?\.?\s*$/im, "Cannot read file: {0}"],
  [/cannot read file ([^\s.]+)\.?\s*$/im, "Cannot read file: {0}"],
  [/No such file or directory: ([^\s]+)/i, "File not found: {0}"],
  [/Permission denied: ([^\s]+)/i, "Permission denied: {0}"],
  [/Error: ([^.]+\.lib[^.]*)\s+not found/i, "Liberty file not found: {0}"],
  [/Error: ([^.]+\.lef[^.]*)\s+not found/i, "LEF file not found: {0}"],
  [/Error: design ([^\s]+) not found/i, "Design not found: {0}"],
  [/Error: instance ([^\s]+) not found/i, "Instance not found: {0}"],
  [/Error: net ([^\s]+) not found/i, "Net not found: {0}"],
  [/Error: clock ([^\s]+) not found/i, "Clock not found: {0}"],
  [/Error: no clocks defined/i, "No clocks defined"],
  // Match OpenROAD's [ERROR CODE-NNNN] format before generic colon-based rules.
  [/\[ERROR\s+([A-Z]+-\d+)\]\s*([^\r\n]+)/, "OpenROAD {0}: {1}"],
  [/\[FATAL\s+([A-Z]+-\d+)\]\s*([^\r\n]+)/, "OpenROAD fatal {0}: {1}"],
  [/Error: (.+?)(?:\r?\n|$)/im, "Error: {0}"],
  [/ERROR: (.+?)(?:\r?\n|$)/m, "Error: {0}"],
  [/FATAL: (.+?)(?:\r?\n|$)/m, "Fatal error: {0}"],
  [/while evaluating (.+?)(?:\r?\n|$)/im, "Command evaluation failed: {0}"],
];

export class InteractiveSession {
  readonly sessionId: string;
  readonly createdAt: Date;
  commandCount = 0;

  lastActivity: Date = new Date();
  readonly commandHistory: CommandHistoryEntry[] = [];
  totalCpuTime = 0;
  peakMemoryMb = 0;
  totalCommandsExecuted = 0;
  sessionTimeoutSeconds: number | null = null;

  private _state: SessionState;
  private _terminatedAt: Date | null = null;
  pty: PtyHandler;
  readonly outputBuffer: CircularBuffer;

  private _inputQueue: string[] = [];
  private _inputWaiters: Array<() => void> = [];
  private _isShutdown = false;
  private _sentinelCounter = 0;
  private _writerTask: Promise<void> | null = null;
  // Serialises terminate()/cleanup() against concurrent double-kill.
  private readonly _lifecycleLock = new Mutex();

  // Retained cleaned command outputs for post-command grep (runCommand drains the live buffer).
  private readonly _outputHistory: SessionOutputRecord[] = [];
  private _outputHistoryChars = 0;
  private _outputHistoryEvicted = 0;

  constructor(sessionId: string, bufferSize?: number, private readonly _settings: Settings = getSettings()) {
    this.sessionId = sessionId;
    this.createdAt = new Date();
    this._state = SessionState.CREATING;
    this.pty = new PtyHandler(_settings);
    this.outputBuffer = new CircularBuffer(bufferSize ?? _settings.DEFAULT_BUFFER_SIZE);
  }

  get state(): SessionState {
    return this._state;
  }

  set state(value: SessionState) {
    if (value === SessionState.TERMINATED && this._terminatedAt === null) {
      this._terminatedAt = new Date();
    }
    this._state = value;
  }

  /** Wall-clock time the session first became TERMINATED, or null if still alive. */
  get terminatedAt(): Date | null {
    return this._terminatedAt;
  }

  /** Not a pure check: an active session whose PTY has died moves to TERMINATED and signals shutdown. */
  checkAlive(): boolean {
    if (this._state === SessionState.TERMINATED) return false;

    const processAlive = this.pty.isProcessAlive();
    if (!processAlive && this._state === SessionState.ACTIVE) {
      this.state = SessionState.TERMINATED;
      this._signalShutdown();
      return false;
    }

    return this._state === SessionState.ACTIVE && processAlive;
  }

  isRunning(): boolean {
    return this._writerTask !== null && !this._isShutdown;
  }

  inputQueueSize(): number {
    return this._inputQueue.length;
  }

  async start(command?: string[], env?: Record<string, string>, cwd?: string): Promise<void> {
    if (this._state !== SessionState.CREATING) {
      throw new SessionError(`Cannot start session in state ${this._state}`, this.sessionId);
    }

    try {
      const cmd = command ?? ["openroad", "-no_init"];

      await this.pty.createSession(
        cmd,
        env,
        cwd,
        (data: string) => {
          // Slice push bursts into READ_CHUNK_SIZE chunks so circular-buffer eviction stays granular.
          const appendChunk = (chunk: string): void => {
            this.outputBuffer.append(chunk).catch(() => {
              this._markDead();
              this._signalShutdown();
            });
          };
          const chunkSize = Math.max(1, Math.min(this._settings.READ_CHUNK_SIZE, this.outputBuffer.maxSize));
          if (data.length <= chunkSize) {
            appendChunk(data);
          } else {
            for (let i = 0; i < data.length; i += chunkSize) {
              appendChunk(data.slice(i, i + chunkSize));
            }
          }
        },
        (_exitCode: number) => {
          if (this._state !== SessionState.TERMINATED) {
            this.state = SessionState.TERMINATED;
            this._signalShutdown();
          }
        },
      );

      // Promote only from CREATING so a fast exit during startup stays TERMINATED.
      if (this._state === SessionState.CREATING) {
        this._state = SessionState.ACTIVE;
      }
      this._writerTask = this._writeInput();
    } catch (e) {
      this._state = SessionState.ERROR;
      await this.cleanup();
      throw new SessionError(`Failed to start session: ${e}`, this.sessionId);
    }
  }

  async sendCommand(command: string): Promise<void> {
    if (!this.checkAlive()) {
      throw new SessionTerminatedError(`Session ${this.sessionId} is not active`, this.sessionId);
    }

    if (this._inputQueue.length >= this._settings.SESSION_QUEUE_SIZE) {
      throw new SessionError(
        `Input queue full (${this._settings.SESSION_QUEUE_SIZE} commands pending)`,
        this.sessionId,
      );
    }

    this.commandHistory.push({
      command: command.trim(),
      timestamp: new Date().toISOString(),
      commandNumber: this.commandCount + 1,
      executionStart: Date.now() / 1000,
    });
    if (this.commandHistory.length > MAX_COMMAND_HISTORY) {
      this.commandHistory.shift();
    }

    this._enqueueRaw(command);
    this.commandCount++;
    this.totalCommandsExecuted++;
    this.lastActivity = new Date();
  }

  /** Queue an internal line (e.g. sentinel) without updating command history or counters. */
  private _enqueueRaw(command: string): void {
    // Normalise embedded newlines to CR so the line editor accepts every line.
    const line = command.replace(/\r?\n/g, PTY_LINE_TERMINATOR).replace(/\r+$/, "");
    this._inputQueue.push(line + PTY_LINE_TERMINATOR);
    const waiters = this._inputWaiters.splice(0);
    for (const w of waiters) w();
  }

  /** Verify the session executes Tcl commands before handing it out (catches echo-only line-editor hangs). */
  async verifyResponsive(timeoutMs = 15000): Promise<void> {
    const result = await this.runCommand(PROBE_COMMAND, timeoutMs, false);
    if (!result.output.includes(PROBE_TOKEN)) {
      throw new SessionError(
        `Session ${this.sessionId} started but is not executing commands: the OpenROAD ` +
          `process is alive yet never ran a probe command within ${timeoutMs}ms. This usually ` +
          `means its interactive line editor is not accepting input. ` +
          `Probe error: ${result.error ?? "none"}. ` +
          `Probe returned: ${JSON.stringify(result.output.slice(-200))}`,
        this.sessionId,
      );
    }
    // Keep startup probe out of command history and counters.
    this.commandHistory.length = 0;
    this.commandCount = 0;
    this.totalCommandsExecuted = 0;
  }

  /**
   * Send a command and wait for its completion sentinel, returning cleaned output and truncation stats.
   * Set `retain` to false for internal probes so they do not enter output history.
   */
  async runCommand(
    command: string,
    timeoutMs = 30000,
    retain = true,
  ): Promise<InteractiveExecResult> {
    const startTime = Date.now();

    if (!this.checkAlive()) {
      return this._drainTerminatedSession(startTime);
    }

    const nonce = `${Date.now().toString(36)}${(this._sentinelCounter++).toString(36)}${Math.floor(
      Math.random() * 0xffffff,
    ).toString(36)}`;
    const marker = SENTINEL_MARKER(nonce);

    // Reset discard counter for per-command accounting.
    await this.outputBuffer.takeDiscarded();

    await this.sendCommand(command);
    this._enqueueRaw(SENTINEL_COMMAND(nonce));

    const { text, timedOut, died, discarded } = await this._readUntilMarker(
      marker,
      startTime,
      timeoutMs,
    );

    // Sum buffer evictions and read-accumulator truncation.
    const bytesDiscarded = discarded + (await this.outputBuffer.takeDiscarded());
    const totalBytes = text.length + bytesDiscarded;

    const executionTime = (Date.now() - startTime) / 1000;
    const output = this._withTruncationNotice(
      ANSIDecoder.cleanOpenroadOutput(this._stripSentinelLines(text, nonce)),
      bytesDiscarded,
      totalBytes,
      text.length,
    );

    await this._updatePerformanceMetrics();
    this._recordReadResult(output.length, executionTime);
    if (retain) this._retainOutput(command, output);

    // Timeout/termination outranks error patterns in partial output.
    let error: string | null;
    if (timedOut) {
      error = `CommandTimeout: command did not complete within ${timeoutMs}ms`;
    } else if (died) {
      error = "SessionTerminated: process exited before the command completed";
    } else {
      // Only the retained tail is inspected; the truncation notice warns callers when errors may have been discarded.
      error = this._detectErrors(output) ?? null;
    }

    return {
      output,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      executionTime,
      commandCount: this.commandCount,
      bufferSize: this.outputBuffer.maxSize,
      truncated: bytesDiscarded > 0,
      bytesDiscarded,
      totalBytes,
      error,
    };
  }

  private _withTruncationNotice(
    output: string,
    bytesDiscarded: number,
    totalBytes: number,
    retained: number,
  ): string {
    if (bytesDiscarded <= 0) return output;
    return truncationNotice(bytesDiscarded, totalBytes, retained) + output;
  }

  /** Read until marker, deadline, or process death, capping accumulated text at buffer capacity (keeping the tail). */
  private async _readUntilMarker(
    marker: string,
    startTime: number,
    timeoutMs: number,
  ): Promise<{ text: string; timedOut: boolean; died: boolean; discarded: number }> {
    const cap = Math.max(this.outputBuffer.maxSize, 1);
    let text = "";
    let discarded = 0;

    const absorb = (chunks: string[]): void => {
      if (chunks.length === 0) return;
      text += chunks.join("");
      if (text.length > cap) {
        discarded += text.length - cap;
        text = text.slice(text.length - cap);
      }
    };

    for (;;) {
      absorb(await this.outputBuffer.drainAll());
      if (text.includes(marker)) return { text, timedOut: false, died: false, discarded };

      if (!this.checkAlive()) {
        absorb(await this.outputBuffer.drainAll());
        return { text, timedOut: false, died: !text.includes(marker), discarded };
      }

      const remaining = timeoutMs - (Date.now() - startTime);
      if (remaining <= 0) return { text, timedOut: true, died: false, discarded };

      await this.outputBuffer.waitForData(Math.min(remaining, SENTINEL_POLL_MS));
    }
  }

  /** Strip sentinel echoes and markers (including stale ones) while preserving interleaved output. */
  private _stripSentinelLines(text: string, nonce?: string): string {
    if (!ANY_SENTINEL_LINE.test(text)) return text;
    // Split on CR/LF/CRLF because line-editor redraws emit bare CRs that could otherwise share a line with real output.
    const echoTail = nonce === undefined ? undefined : `${nonce}${SENTINEL_ECHO_SUFFIX}`;
    return text
      .split(/\r\n|[\r\n]/)
      .flatMap((line) => {
        if (!ANY_SENTINEL_LINE.test(line)) {
          return echoTail !== undefined && this._isSentinelEchoTail(line, echoTail) ? [] : [line];
        }
        const remainder = this._removeSentinelText(line, nonce);
        return remainder.trim() === "" ? [] : [remainder];
      })
      .join("\n");
  }

  private _removeSentinelText(line: string, nonce: string | undefined): string {
    let result = line;
    for (;;) {
      const match = SENTINEL_TOKEN_HEAD.exec(result);
      if (!match) return result;
      let start = match.index;
      if (result.slice(start - SENTINEL_ECHO_PREFIX.length, start) === SENTINEL_ECHO_PREFIX) {
        start -= SENTINEL_ECHO_PREFIX.length;
      }
      const isEcho = !match[0].includes("-");
      const end = this._sentinelTokenEnd(result, match.index + match[0].length, nonce, isEcho);
      result = result.slice(0, start) + result.slice(end);
    }
  }

  // Consume only characters belonging to the current nonce so interleaved output after a truncated echo survives.
  private _sentinelTokenEnd(
    line: string,
    nonceStart: number,
    nonce: string | undefined,
    isEcho: boolean,
  ): number {
    const wholeTokenEnd = nonceStart + (STALE_NONCE.exec(line.slice(nonceStart))?.[0].length ?? 0);
    const isWholeToken = isEcho
      ? line.startsWith(SENTINEL_ECHO_SUFFIX, wholeTokenEnd)
      : wholeTokenEnd === line.length || /\s/.test(line[wholeTokenEnd] ?? "");
    let end = wholeTokenEnd;
    if (!isWholeToken && nonce !== undefined) {
      end = nonceStart;
      while (end - nonceStart < nonce.length && line[end] === nonce[end - nonceStart]) end++;
    }
    return line.startsWith(SENTINEL_ECHO_SUFFIX, end) ? end + SENTINEL_ECHO_SUFFIX.length : end;
  }

  private _isSentinelEchoTail(line: string, echoTail: string): boolean {
    const fragment = line.trim();
    return fragment.length > SENTINEL_ECHO_SUFFIX.length && echoTail.endsWith(fragment);
  }

  private async _drainTerminatedSession(startTime: number): Promise<InteractiveExecResult> {
    this._signalShutdown();
    const chunks = await this.outputBuffer.drainAll();
    if (chunks.length === 0) {
      throw new SessionTerminatedError(`Session ${this.sessionId} is not active`, this.sessionId);
    }
    const raw = chunks.join("");
    const bytesDiscarded = await this.outputBuffer.takeDiscarded();
    const totalBytes = raw.length + bytesDiscarded;
    const output = this._withTruncationNotice(
      ANSIDecoder.cleanOpenroadOutput(this._stripSentinelLines(raw)),
      bytesDiscarded,
      totalBytes,
      raw.length,
    );
    const executionTime = (Date.now() - startTime) / 1000;
    this._recordReadResult(output.length, executionTime);
    return {
      output,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      executionTime,
      commandCount: this.commandCount,
      bufferSize: this.outputBuffer.maxSize,
      truncated: bytesDiscarded > 0,
      bytesDiscarded,
      totalBytes,
      error: this._detectErrors(output) ?? null,
    };
  }

  /** Drain buffered output using a quiet window; use `runCommand()` when completion must be detected. */
  async readOutput(timeoutMs = 1000): Promise<InteractiveExecResult> {
    const startTime = Date.now();

    if (!this.checkAlive()) {
      // Stop the writer and return any buffered output after exit. Reject only if the buffer is empty.
      return this._drainTerminatedSession(startTime);
    }

    const collected: string[] = [];

    while (Date.now() - startTime < timeoutMs) {
      const chunks = await this.outputBuffer.drainAll();
      if (chunks.length > 0) collected.push(...chunks);

      if (collected.length > 0) {
        const remaining = timeoutMs - (Date.now() - startTime);
        const completionWindow = Math.min(MAX_COMMAND_COMPLETION_WINDOW * 1000, remaining);
        if (completionWindow > 0) {
          const arrived = await this.outputBuffer.waitForData(completionWindow);
          if (!arrived) break;
        } else {
          break;
        }
      } else {
        const remaining = timeoutMs - (Date.now() - startTime);
        if (remaining <= 0) break;
        const arrived = await this.outputBuffer.waitForData(remaining);
        if (!arrived) break;
      }
    }

    const rawOutput = collected.join("");
    const bytesDiscarded = await this.outputBuffer.takeDiscarded();
    const totalBytes = rawOutput.length + bytesDiscarded;
    const executionTime = (Date.now() - startTime) / 1000;
    const output = this._withTruncationNotice(
      ANSIDecoder.cleanOpenroadOutput(rawOutput),
      bytesDiscarded,
      totalBytes,
      rawOutput.length,
    );

    await this._updatePerformanceMetrics();
    this._recordReadResult(output.length, executionTime);

    return {
      output,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      executionTime,
      commandCount: this.commandCount,
      bufferSize: this.outputBuffer.maxSize,
      truncated: bytesDiscarded > 0,
      bytesDiscarded,
      totalBytes,
      error: this._detectErrors(output) ?? null,
    };
  }

  async getInfo(): Promise<InteractiveSessionInfo> {
    const uptime = (Date.now() - this.createdAt.getTime()) / 1000;
    return {
      sessionId: this.sessionId,
      createdAt: this.createdAt.toISOString(),
      isAlive: this.checkAlive(),
      commandCount: this.commandCount,
      bufferSize: this.outputBuffer.size,
      uptimeSeconds: uptime,
      state: this._state,
      // Always include error: null in the serialized session info.
      error: null,
    };
  }

  async terminate(force = false): Promise<void> {
    await this._lifecycleLock.runExclusive(async () => {
      if (this._state === SessionState.TERMINATED) return;

      if (this._inputQueue.length > 0) {
        getLogger("session").warn(
          `Session ${this.sessionId}: discarding ${this._inputQueue.length} pending command(s) on terminate`,
        );
        this._inputQueue.length = 0;
      }
      this.state = SessionState.TERMINATED;
      this._signalShutdown();

      await this.pty.terminateProcess(force);
      await this.pty.cleanup();

      if (this._writerTask !== null) {
        await this._writerTask;
        this._writerTask = null;
      }
    });
  }

  async cleanup(): Promise<void> {
    await this._lifecycleLock.runExclusive(async () => {
      if (this._state !== SessionState.TERMINATED && this._state !== SessionState.ERROR) {
        this.state = SessionState.TERMINATED;
      }
      this._signalShutdown();

      if (this._writerTask !== null) {
        await this._writerTask;
        this._writerTask = null;
      }

      await this.pty.cleanup();
      await this.outputBuffer.clear();
    });
  }

  private _signalShutdown(): void {
    this._isShutdown = true;
    const waiters = this._inputWaiters.splice(0);
    for (const w of waiters) w();
  }

  // Covers CREATING as well as ACTIVE so a startup death never leaves a CREATING zombie.
  private _markDead(): void {
    if (this._state !== SessionState.TERMINATED && this._state !== SessionState.ERROR) {
      this.state = SessionState.TERMINATED;
    }
  }

  private async _writeInput(): Promise<void> {
    while (!this._isShutdown) {
      const data = await this._dequeueInput(1000);
      if (this._isShutdown) break;
      if (data !== null) {
        try {
          this.pty.writeInput(data);
        } catch {
          this._markDead();
          this._signalShutdown();
          break;
        }
      }
    }
  }

  private _dequeueInput(timeoutMs: number): Promise<string | null> {
    if (this._inputQueue.length > 0) {
      return Promise.resolve(this._inputQueue.shift()!);
    }

    return new Promise<string | null>((resolve) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this._inputWaiters.indexOf(wakeUp);
        if (idx !== -1) this._inputWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);

      const wakeUp = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this._inputQueue.shift() ?? null);
      };

      this._inputWaiters.push(wakeUp);
    });
  }

  private _detectErrors(output: string): string | undefined {
    if (!output) return undefined;

    for (const [pattern, template] of ERROR_PATTERNS) {
      const match = pattern.exec(output);
      if (match) {
        // Function replacer avoids interpreting $&/$1/$$ in captured error text.
        return template
          .replace("{0}", () => (match[1] ?? "").trim())
          .replace("{1}", () => (match[2] ?? "").trim());
      }
    }

    return undefined;
  }

  // Backfill timing for all trailing unrecorded entries when commands were batched into one read.
  private _recordReadResult(outputLength: number, executionTime: number): void {
    for (let i = this.commandHistory.length - 1; i >= 0; i--) {
      const entry = this.commandHistory[i];
      if (!entry || entry.executionTime !== undefined) break;
      entry.executionTime = executionTime;
      entry.outputLength = outputLength;
    }
    this.lastActivity = new Date();
  }

  // Best-effort CPU/memory sample; CPU time is cumulative (assigned, not summed),
  // and returning current memory MB avoids a second pidusage() call.
  private async _updatePerformanceMetrics(): Promise<number> {
    const pid = this.pty.pid;
    if (pid == null) return 0;
    try {
      const usage = await pidusage(pid);
      this.totalCpuTime = usage.ctime / 1000;
      const currentMemoryMb = Math.max(0, usage.memory) / BYTES_TO_MB;
      this.peakMemoryMb = Math.max(this.peakMemoryMb, currentMemoryMb);
      return currentMemoryMb;
    } catch {
      return 0;
    }
  }

  // Wall-clock lifetime timeout, distinct from idle timeout.
  private _checkSessionTimeout(): boolean {
    if (this.sessionTimeoutSeconds === null) return false;
    const uptime = (Date.now() - this.createdAt.getTime()) / 1000;
    return uptime > this.sessionTimeoutSeconds;
  }

  async getDetailedMetrics(): Promise<SessionDetailedMetrics> {
    const currentMemoryMb = await this._updatePerformanceMetrics();
    const now = Date.now();
    const uptimeSeconds = (now - this.createdAt.getTime()) / 1000;
    const idleSeconds = (now - this.lastActivity.getTime()) / 1000;
    const bufferSize = this.outputBuffer.size;
    const maxSize = this.outputBuffer.maxSize;

    return {
      sessionId: this.sessionId,
      state: this._state,
      isAlive: this.checkAlive(),
      createdAt: this.createdAt.toISOString(),
      lastActivity: this.lastActivity.toISOString(),
      uptimeSeconds,
      idleSeconds,
      commands: {
        totalExecuted: this.totalCommandsExecuted,
        currentCount: this.commandCount,
        historyLength: this.commandHistory.length,
      },
      performance: {
        totalCpuTime: this.totalCpuTime,
        peakMemoryMb: this.peakMemoryMb,
        currentMemoryMb,
      },
      buffer: {
        currentSize: bufferSize,
        maxSize,
        utilizationPercent: maxSize > 0 ? (bufferSize / maxSize) * UTILIZATION_PERCENTAGE_BASE : 0,
      },
      timeout: {
        configuredSeconds: this.sessionTimeoutSeconds,
        isTimedOut: this._checkSessionTimeout(),
      },
    };
  }

  getCommandHistory(limit?: number, search?: string): CommandHistoryEntry[] {
    let history = [...this.commandHistory];

    if (search) {
      const needle = search.toLowerCase();
      history = history.filter((cmd) => cmd.command.toLowerCase().includes(needle));
    }

    history.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));

    // Ignore non-positive limits so slice(0, -n) cannot drop recent entries.
    if (limit !== undefined && limit > 0) {
      history = history.slice(0, limit);
    }

    return history;
  }

  async replayCommand(commandNumber: number): Promise<string> {
    for (const cmd of this.commandHistory) {
      if (cmd.commandNumber === commandNumber) {
        await this.sendCommand(cmd.command);
        return cmd.command;
      }
    }
    throw new SessionError(`Command ${commandNumber} not found in history`, this.sessionId);
  }

  setSessionTimeout(timeoutSeconds: number): void {
    this.sessionTimeoutSeconds = timeoutSeconds;
  }

  isIdleTimeout(idleThresholdSeconds: number = this._settings.SESSION_IDLE_TIMEOUT): boolean {
    const idleTime = (Date.now() - this.lastActivity.getTime()) / 1000;
    return idleTime > idleThresholdSeconds;
  }

  private _retainOutput(command: string, output: string): void {
    if (output.length === 0) return;

    const maxChars = this._settings.OUTPUT_HISTORY_CHARS ?? OUTPUT_HISTORY_DEFAULTS.MAX_CHARS;
    const maxCommands =
      this._settings.OUTPUT_HISTORY_COMMANDS ?? OUTPUT_HISTORY_DEFAULTS.MAX_COMMANDS;
    if (maxChars <= 0 || maxCommands <= 0) return;

    const kept = output.length > maxChars ? output.slice(output.length - maxChars) : output;

    this._outputHistory.push({
      commandNumber: this.commandCount,
      command,
      timestamp: new Date().toISOString(),
      output: kept,
      truncated: kept.length < output.length,
    });
    this._outputHistoryChars += kept.length;

    while (
      this._outputHistory.length > maxCommands ||
      (this._outputHistoryChars > maxChars && this._outputHistory.length > 1)
    ) {
      const dropped = this._outputHistory.shift()!;
      this._outputHistoryChars -= dropped.output.length;
      this._outputHistoryEvicted += 1;
    }
  }

  /**
   * Search retained output for the requested command. Without a command number, also search unread output.
   * Uses a literal search for an invalid regex. For a valid regex with metacharacters and no hits,
   * uses the literal results only if they contain a hit.
   */
  async grepOutput(
    pattern: string,
    opts: { maxMatches?: number; contextLines?: number; ignoreCase?: boolean; commandNumber?: number } = {},
  ): Promise<SessionGrepResult> {
    const maxMatches = opts.maxMatches ?? 200;
    const contextLines = Math.max(0, opts.contextLines ?? 0);
    const ignoreCase = opts.ignoreCase ?? true;

    const substringTest = (line: string): boolean => {
      const needle = ignoreCase ? pattern.toLowerCase() : pattern;
      return (ignoreCase ? line.toLowerCase() : line).includes(needle);
    };

    let test: (line: string) => boolean;
    let patternKind: SessionGrepResult["patternKind"];
    try {
      const regex = new RegExp(pattern, ignoreCase ? "i" : "");
      test = (line: string): boolean => regex.test(line);
      patternKind = "regex";
    } catch {
      test = substringTest;
      patternKind = "substring";
    }

    const sources: SessionOutputRecord[] = this._outputHistory.filter(
      (r) => opts.commandNumber === undefined || r.commandNumber === opts.commandNumber,
    );
    if (opts.commandNumber === undefined) {
      const pending = this.outputBuffer.toText(await this.outputBuffer.peekAll());
      if (pending.length > 0) {
        sources.push({
          commandNumber: this.commandCount + 1,
          command: "(unread buffer)",
          timestamp: new Date().toISOString(),
          output: pending,
          truncated: false,
        });
      }
    }

    const search = (
      predicate: (line: string) => boolean,
    ): { matches: SessionGrepMatch[]; totalMatches: number; searchedLines: number } => {
      const found: SessionGrepMatch[] = [];
      let total = 0;
      let scanned = 0;
      for (const record of sources) {
        const lines = record.output.split("\n");
        scanned += lines.length;
        for (let i = 0; i < lines.length; i += 1) {
          if (!predicate(lines[i]!)) continue;
          total += 1;
          if (found.length >= maxMatches) continue;
          found.push({
            commandNumber: record.commandNumber,
            command: record.command,
            lineNumber: i + 1,
            line: lines[i]!,
            ...(contextLines > 0 && {
              before: lines.slice(Math.max(0, i - contextLines), i),
              after: lines.slice(i + 1, i + 1 + contextLines),
            }),
          });
        }
      }
      return { matches: found, totalMatches: total, searchedLines: scanned };
    };

    let { matches, totalMatches, searchedLines } = search(test);

    // Retry literally when a valid regex containing metacharacters (e.g. net[0]) matches nothing.
    if (totalMatches === 0 && patternKind === "regex" && /[[\](){}.*+?^$|\\]/.test(pattern)) {
      const literal = search(substringTest);
      if (literal.totalMatches > 0) {
        ({ matches, totalMatches, searchedLines } = literal);
        patternKind = "substring-fallback";
      }
    }

    return {
      matches,
      totalMatches,
      truncated: totalMatches > matches.length,
      patternKind,
      searchedCommands: sources.length,
      searchedLines,
      retainedChars: this._outputHistoryChars,
      evictedCommands: this._outputHistoryEvicted,
    };
  }

  /** Return matching lines from `grepOutput()`. */
  async filterOutput(pattern: string, maxLines = 1000): Promise<string[]> {
    const result = await this.grepOutput(pattern, { maxMatches: maxLines });
    return result.matches.map((m) => m.line);
  }
}
