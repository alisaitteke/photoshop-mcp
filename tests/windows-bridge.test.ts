import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withClosedMessages } from '../src/core/closed-messages.js';
import { classifyError } from '../src/errors/envelope.js';
import { WindowsBridge, takeClosedMessages } from '../src/platform/windows-bridge.js';
import { HostUnavailableError, type HostReply, type WindowsHost } from '../src/platform/windows-host.js';

const row = (...cells: (string | number)[]) => cells.join('\t');
const MAIN = row('W', 9, 'Photoshop', 0, 0, 'Doc');
const box = (...buttons: string[]) =>
  [
    row('W', 1, 'PSDialogBox', 0, 1, 'Adobe Photoshop'),
    row('C', 2, 'Static', 3, 1, ''),
    row('C', 3, 'Static', 0, 1, buttons.length > 1 ? 'Save changes?' : 'GPU was turned off.'),
    ...buttons.map((text, index) => row('C', 10 + index, 'Button', index === 0 ? 1 : 0, 1, text)),
    MAIN,
  ].join('\n');

const ok = (text: string): HostReply => ({ status: 'ok', text });
const busy: HostReply = { status: 'busy', text: '0x8001010A' };

/** Hosts whose Photoshop shows `state.window` and answers scripts with `answer`. */
function setup(answer: (sent: number, started: () => void) => Promise<HostReply>) {
  const state = { window: '', sent: 0, clicks: [] as string[][], closes: true };
  const stop = vi.fn();
  const scripts = {
    request: (_command: string, _args: string[], onStarted: () => void) =>
      answer(++state.sent, onStarted),
    stop,
  };
  const windows = {
    request: async (command: string, args: string[]) => {
      if (command === 'windows') return ok(state.window);
      state.clicks.push(command === 'close' ? ['close', ...args] : args);
      if (state.closes) state.window = '';
      return ok('True');
    },
  };
  const bridge = new WindowsBridge(
    scripts as unknown as WindowsHost,
    windows as unknown as WindowsHost
  );
  const run = (timeout = 30_000) => {
    const result = bridge.run(['Photoshop.Application'], 'app.name', timeout);
    result.catch(() => {});
    return result;
  };
  return { state, run, stop, bridge };
}

describe('WindowsBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    takeClosedMessages();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('returns the result and marks a script error', async () => {
    await expect(setup(async () => ok('28.1.0')).run()).resolves.toBe('28.1.0');
    const failing = setup(async () => ({ status: 'error', text: 'Error 8: Syntax error' }));
    await expect(failing.run()).resolves.toBe('ERROR: Error 8: Syntax error');
  });

  it('closes a message with one button, sends the script again and tells what it said', async () => {
    const { state, run } = setup(async () => (state.window ? busy : ok('done')));
    state.window = box('OK');
    const result = run();
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe('done');
    expect(state.clicks).toEqual([['1', '10']]);
    expect(withClosedMessages({ content: [{ type: 'text', text: 'Layer created' }] }).content).toEqual([
      { type: 'text', text: 'Layer created' },
      { type: 'text', text: 'Closed in Photoshop to go on, tell the user: "GPU was turned off."' },
    ]);
    expect(withClosedMessages({ content: [] }).content).toEqual([]);
  });

  it('does not close messages when that is turned off', async () => {
    vi.stubEnv('PSMCP_CLOSE_MESSAGES', '0');
    const { state, run } = setup(async () => busy);
    state.window = box('OK');
    await expect(run()).rejects.toThrow('photoshop_busy: "GPU was turned off." [OK]');
    expect(state.clicks).toEqual([]);
  });

  it('stops when the message does not go away', async () => {
    const { state, run } = setup(async () => busy);
    state.window = box('OK');
    state.closes = false;
    const result = run();
    await vi.runAllTimersAsync();
    await expect(result).rejects.toThrow('photoshop_busy');
    expect(state.clicks).toHaveLength(1);
  });

  it('names a window that needs an answer and does not touch it', async () => {
    const { state, run } = setup(async () => busy);
    state.window = box('&Yes', '&No', 'Cancel');
    const error = await run().catch((reason: Error) => reason.message);
    expect(error).toBe('photoshop_busy: "Save changes?" [Yes] [No] [Cancel]');
    expect(state.clicks).toEqual([]);
    expect(classifyError(error)).toMatchObject({ code: 'photoshop_busy' });
    expect(classifyError(error).message).toMatch(/ask them to answer it/);
  });

  it('tries again for a moment when nothing is open', async () => {
    const short = setup(async (sent) => (sent < 3 ? busy : ok('done')));
    const result = short.run();
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe('done');

    const long = setup(async () => busy);
    const failed = long.run();
    await vi.runAllTimersAsync();
    await expect(failed).rejects.toThrow('photoshop_busy (COM 0x8001010A)');
    expect(long.state.sent).toBe(5);
  });

  it('gives up early when a window opens in the middle of a script', async () => {
    const { state, run, stop } = setup((_sent, started) => {
      started();
      return new Promise(() => {});
    });
    state.window = box('&Yes', '&No');
    const result = run(600_000);
    await vi.advanceTimersByTimeAsync(6_000);
    const error = await result.catch((reason: Error) => reason.message);
    expect(error).toContain('Photoshop shows "Save changes?" [Yes] [No] and the script waits');
    // The script goes on once the window is answered, so it must not be sent again.
    expect(classifyError(error).code).toBe('extendscript_timeout');
    expect(stop).toHaveBeenCalled();
  });

  it('presses a button that does not work only once', async () => {
    const { state, run } = setup((_sent, started) => {
      started();
      return new Promise(() => {});
    });
    state.window = box('OK');
    state.closes = false;
    const result = run();
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(result).rejects.toThrow('Photoshop shows "GPU was turned off." [OK]');
    expect(state.clicks).toHaveLength(1);
  });

  it('says that nothing ran when a window blocks Photoshop while it starts', async () => {
    const { state, run } = setup(() => new Promise(() => {}));
    state.window = [row('W', 1, 'WebWindow', 0, 1, 'Photoshop'), MAIN].join('\n');
    const result = run();
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).rejects.toThrow('photoshop_busy: "Photoshop"');
  });

  describe('with an Adobe account window', () => {
    const account = (title: string) =>
      [
        row('W', 1, 'EmbeddedWB', 0, 1, 'Photoshop'),
        row('P', 'adobe_licensing_wf'),
        row('C', 2, 'CefBrowserWindow', 0, 1, ''),
        row('W', 9, 'Photoshop', 0, 0, title),
      ].join('\n');

    it('closes it while Photoshop starts and goes on', async () => {
      const { state, run } = setup(async (_sent, started) => {
        while (state.window) await new Promise((resolve) => setTimeout(resolve, 100));
        started();
        return ok('done');
      });
      state.window = account('Adobe Photoshop 2027');
      const result = run();
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(result).resolves.toBe('done');
      expect(state.clicks).toEqual([['close', '1']]);
      expect(takeClosedMessages()).toEqual(['Adobe account window (sign-in, billing or licence)']);
    });

    it('leaves it alone while a document is open', async () => {
      const { state, run } = setup(async () => busy);
      state.window = account('poster.psd @ 66,7% (Layer 1, RGB/8) *');
      await expect(run()).rejects.toThrow('photoshop_busy: "Adobe account window');
      expect(state.clicks).toEqual([]);
    });

    it('closes it once per call', async () => {
      const { state, run } = setup(async () => busy);
      state.window = account('Adobe Photoshop 2027');
      state.closes = false;
      const result = run();
      await vi.runAllTimersAsync();
      await expect(result).rejects.toThrow('photoshop_busy: "Adobe account window');
      expect(state.clicks).toHaveLength(1);
    });
  });

  it('lets a long script with a progress window finish', async () => {
    const { state, run, stop } = setup((_sent, started) => {
      started();
      return new Promise((resolve) => setTimeout(() => resolve(ok('blurred')), 60_000));
    });
    state.window = [
      row('W', 1, 'PSFloatC', 17, 1, 'Progress'),
      row('C', 2, 'msctls_progress32', 0, 1, ''),
      row('C', 3, 'Button', 11, 1, ''),
      MAIN,
    ].join('\n');
    const result = run(600_000);
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(result).resolves.toBe('blurred');
    expect(state.clicks).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops the process after a timeout', async () => {
    const { run, stop } = setup((_sent, started) => {
      started();
      return new Promise(() => {});
    });
    const result = run(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).rejects.toThrow('Script execution timeout');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('passes on that PowerShell does not work', async () => {
    const { run } = setup(async () => {
      throw new HostUnavailableError('spawn powershell ENOENT');
    });
    await expect(run()).rejects.toBeInstanceOf(HostUnavailableError);
  });
});
