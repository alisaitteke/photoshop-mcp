import { Logger } from '../utils/logger.js';
import {
  describeDialog,
  dialogText,
  findDialog,
  hasOpenDocument,
  isAccountWindow,
  needsDecision,
  onlyButton,
  parseWindows,
  type PhotoshopWindow,
} from './windows-dialogs.js';
import { HostUnavailableError, WindowsHost, type HostReply } from './windows-host.js';

/** Photoshop also rejects calls for a moment while it redraws or finishes starting. */
const BUSY_ATTEMPTS = 5;
const BUSY_RETRY_MS = 500;

/** Most scripts are done by then, so the second PowerShell process rarely starts. */
const WATCH_AFTER_MS = 3_000;
const WATCH_EVERY_MS = 2_000;

const MAX_CLOSED_MESSAGES = 3;
const CLOSE_CHECKS = 10;
const CLOSE_CHECK_MS = 200;

const closedMessages: string[] = [];

/** Texts of the Photoshop windows closed since the last call, for the tool result. */
export function takeClosedMessages(): string[] {
  return closedMessages.splice(0);
}

function mayCloseMessages(): boolean {
  return !/^(0|false|no|off)$/i.test(process.env.PSMCP_CLOSE_MESSAGES?.trim() ?? '');
}

function sleep(ms: number, keepAlive = true): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!keepAlive) timer.unref();
  });
}

/** Runs scripts through a PowerShell process and deals with windows that block Photoshop. */
export class WindowsBridge {
  private logger = new Logger('WindowsBridge');
  /** The window that kept the current script waiting when it was last looked at. */
  private openWindow: string | null = null;
  private closedInRun = 0;
  private accountWindowClosed = false;
  /** Handles of windows that were told to close, so that none is told twice. */
  private attempted = new Set<string>();

  constructor(
    private readonly scripts = new WindowsHost(),
    private readonly windows = new WindowsHost()
  ) {}

  timeoutMessage(): string {
    return this.openWindow
      ? `Script execution timeout. Photoshop shows ${this.openWindow}`
      : 'Script execution timeout';
  }

  /** Returns what the script returned, or a line that starts with "ERROR:". */
  async run(progIds: string[], script: string, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    this.openWindow = null;
    this.closedInRun = 0;
    this.accountWindowClosed = false;
    this.attempted.clear();
    let rejected = 0;
    for (;;) {
      const reply = await this.runOnce(progIds, script, Math.max(1, deadline - Date.now()));
      if (reply.status === 'ok') return reply.text;
      if (reply.status === 'error') return `ERROR: ${reply.text}`;

      // Rejected before it ran, so it can be sent again.
      const dialog = await this.findDialog();
      if (dialog && (await this.closeDialog(dialog))) continue;
      if (dialog) throw new Error(`photoshop_busy: ${describeDialog(dialog)}`);
      rejected += 1;
      if (rejected >= BUSY_ATTEMPTS) throw new Error(`photoshop_busy (COM ${reply.text})`);
      await sleep(BUSY_RETRY_MS);
    }
  }

  private async runOnce(
    progIds: string[],
    script: string,
    timeoutMs: number
  ): Promise<HostReply> {
    let started = false;
    let settled = false;
    const request = this.scripts.request('run', [progIds.join(','), script], () => {
      started = true;
    });
    // Whatever wins the race below, this one must not end up unhandled.
    request.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(this.timeoutMessage())), timeoutMs);
    });
    const blocked = this.watch(
      () => started,
      () => settled
    );
    let answered = false;
    try {
      return await Promise.race([
        request.finally(() => {
          answered = true;
        }),
        blocked,
        timeout,
      ]);
    } finally {
      settled = true;
      clearTimeout(timer);
      // The process is stuck in that call. Photoshop goes on with a script it already took.
      if (!answered) this.scripts.stop(this.timeoutMessage());
    }
  }

  /** Rejects when a window needs an answer from the user. Never resolves. */
  private async watch(started: () => boolean, settled: () => boolean): Promise<never> {
    let seen = '';
    await sleep(WATCH_AFTER_MS, false);
    while (!settled()) {
      const dialog = await this.findDialog();
      if (settled()) break;
      const closed = dialog !== null && (await this.closeDialog(dialog));
      this.openWindow = dialog && !closed ? describeDialog(dialog) : null;
      if (dialog && !closed && (!started() || needsDecision(dialog))) {
        // Two looks in a row, so a window that is just closing does not count.
        if (seen === dialog.handle) {
          throw new Error(
            started()
              ? `${this.timeoutMessage()} and the script waits until it is answered`
              : `photoshop_busy: ${this.openWindow}`
          );
        }
        seen = dialog.handle;
      } else {
        seen = '';
      }
      await sleep(WATCH_EVERY_MS, false);
    }
    return new Promise<never>(() => {});
  }

  private async listWindows(): Promise<PhotoshopWindow[]> {
    try {
      const reply = await this.windows.request('windows', []);
      if (reply.status !== 'ok') throw new Error(reply.text);
      return parseWindows(reply.text);
    } catch (error) {
      this.logger.debug('Could not list the Photoshop windows:', error);
      return [];
    }
  }

  private async findDialog(): Promise<PhotoshopWindow | null> {
    return findDialog(await this.listWindows());
  }

  /** Closes a window that leaves nothing to decide. False when it is still there. */
  private async closeDialog(dialog: PhotoshopWindow): Promise<boolean> {
    if (!mayCloseMessages() || this.closedInRun >= MAX_CLOSED_MESSAGES) return false;
    if (this.attempted.has(dialog.handle)) return false;
    const button = onlyButton(dialog);
    if (isAccountWindow(dialog)) {
      if (this.accountWindowClosed || hasOpenDocument(await this.listWindows())) return false;
      this.accountWindowClosed = true;
    } else if (!button) {
      return false;
    }
    this.attempted.add(dialog.handle);
    const reply = await (button
      ? this.windows.request('click', [dialog.handle, button.handle])
      : this.windows.request('close', [dialog.handle])
    ).catch(() => null);
    if (reply?.text !== 'True') return false;
    for (let check = 0; check < CLOSE_CHECKS; check++) {
      await sleep(CLOSE_CHECK_MS);
      if ((await this.findDialog())?.handle !== dialog.handle) {
        const text = dialogText(dialog);
        this.logger.info(`Closed a Photoshop window: ${text}`);
        closedMessages.push(text);
        this.closedInRun += 1;
        return true;
      }
    }
    return false;
  }
}

export { HostUnavailableError };
