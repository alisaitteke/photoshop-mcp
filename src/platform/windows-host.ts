import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { unlink, writeFile } from 'fs/promises';
import type { Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import { Logger } from '../utils/logger.js';
import {
  WINDOWS_HOST_ARGS,
  WINDOWS_HOST_ENV,
  buildWindowsHostScript,
} from './windows-host-script.js';

const READY_TIMEOUT_MS = 20_000;
/** PowerShell keeps some 70 MB, so it does not stay for the rest of an idle session. */
const IDLE_STOP_MS = 5 * 60_000;

/** The host did not start or went away before it took the request, so nothing was sent. */
export class HostUnavailableError extends Error {}

export interface HostReply {
  status: 'ok' | 'error' | 'busy';
  text: string;
}

interface PendingRequest {
  resolve(reply: HostReply): void;
  reject(error: Error): void;
  onStarted?(): void;
  started: boolean;
}

/** A PowerShell process that takes one request after another over its standard input. */
export class WindowsHost {
  private logger = new Logger('WindowsHost');
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | undefined;

  async request(
    command: 'run' | 'windows' | 'click' | 'close',
    args: string[],
    onStarted?: () => void
  ): Promise<HostReply> {
    clearTimeout(this.idleTimer);
    this.ready ??= this.start();
    await this.ready;
    const child = this.child;
    if (!child) throw new HostUnavailableError('PowerShell host is not running');

    const id = this.nextId++;
    const reply = new Promise<HostReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onStarted, started: false });
    });
    this.keepAlive(child, true);
    const words = args.map((arg) => Buffer.from(arg, 'utf8').toString('base64'));
    child.stdin.write([id, command, ...words].join(' ') + '\n');
    try {
      return await reply;
    } finally {
      this.stopWhenIdle();
    }
  }

  /** A script that Photoshop already took keeps running there. */
  stop(reason = 'PowerShell host was stopped'): void {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    this.ready = null;
    const requests = [...this.pending.values()];
    this.pending.clear();
    for (const { reject, started } of requests) {
      reject(started ? new Error(reason) : new HostUnavailableError(reason));
    }
    child?.kill();
  }

  private stopWhenIdle(): void {
    if (this.pending.size > 0 || !this.child) return;
    this.keepAlive(this.child, false);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  /** Only an open request may keep the MCP server running. */
  private keepAlive(child: ChildProcessWithoutNullStreams, on: boolean): void {
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
      const { ref, unref } = handle as unknown as Socket;
      (on ? ref : unref)?.call(handle);
    }
  }

  private async start(): Promise<void> {
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const scriptPath = join(tmpdir(), `photoshop-host-${stamp}.ps1`);
    try {
      await writeFile(scriptPath, buildWindowsHostScript(), 'utf8');
      await this.launch(scriptPath);
    } catch (error) {
      this.stop();
      throw error instanceof HostUnavailableError
        ? error
        : new HostUnavailableError(error instanceof Error ? error.message : String(error));
    } finally {
      await unlink(scriptPath).catch(() => {});
    }
  }

  private launch(scriptPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('powershell', WINDOWS_HOST_ARGS, {
        windowsHide: true,
        env: { ...process.env, [WINDOWS_HOST_ENV]: scriptPath },
      });
      this.child = child;
      this.keepAlive(child, false);

      const timer = setTimeout(
        () => reject(new HostUnavailableError('PowerShell did not start in time')),
        READY_TIMEOUT_MS
      );
      let errors = '';
      child.stderr.on('data', (chunk) => (errors = (errors + String(chunk)).slice(-500)));
      child.stdin.on('error', () => {});
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new HostUnavailableError(error.message));
        if (this.child === child) this.stop(error.message);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        const reason = `PowerShell host exited (${code}) ${errors.trim()}`.trim();
        reject(new HostUnavailableError(reason));
        if (this.child === child) this.stop(reason);
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        const [id, status, payload] = line.split(' ');
        const text = Buffer.from(payload ?? '', 'base64').toString('utf8');
        if (status === 'ready') {
          clearTimeout(timer);
          resolve();
          return;
        }
        const request = this.pending.get(Number(id));
        if (!request) return;
        if (status === 'started') {
          request.started = true;
          request.onStarted?.();
          return;
        }
        this.pending.delete(Number(id));
        if (status === 'ok' || status === 'error' || status === 'busy') {
          request.resolve({ status, text });
        } else {
          this.logger.warn(`Unexpected reply from the PowerShell host: ${status}`);
          request.reject(new Error('Unexpected reply from the PowerShell host'));
        }
      });
    });
  }
}
