import { exec, spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MacOSExecutor } from '../src/platform/macos-executor.js';
import { WindowsExecutor } from '../src/platform/windows-executor.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, exec: vi.fn(), spawn: vi.fn() };
});

const execMock = exec as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawn as unknown as ReturnType<typeof vi.fn>;

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

describe('WindowsExecutor console windows', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockImplementation((...args: unknown[]) => {
      const callback = args[args.length - 1] as ExecCallback;
      callback(null, { stdout: 'Photoshop.exe', stderr: '' });
    });
  });

  it('hides the cscript console', async () => {
    // The mock writes no result file, so the call itself fails.
    await expect(new WindowsExecutor().execute('1', 1_000)).rejects.toThrow(/no result/);
    const call = execMock.mock.calls.find(([command]) => String(command).startsWith('cscript'));
    expect(call?.[1]).toMatchObject({ windowsHide: true });
  });

  it('hides the tasklist console that runs before every tool call', async () => {
    await expect(new WindowsExecutor().isPhotoshopRunning()).resolves.toBe(true);
    const call = execMock.mock.calls.find(([command]) => String(command).startsWith('tasklist'));
    expect(call?.[1]).toMatchObject({ windowsHide: true });
  });
});

describe('MacOSExecutor launch focus', () => {
  const appPath = '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('PHOTOSHOP_ACTIVATE', '');
    spawnMock.mockReset();
    spawnMock.mockReturnValue({ unref: vi.fn(), on: vi.fn() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function launchArgs(): Promise<string[]> {
    const launched = new MacOSExecutor().launchPhotoshop(appPath);
    await vi.advanceTimersByTimeAsync(5_000);
    await launched;
    expect(spawnMock.mock.calls[0][0]).toBe('open');
    return spawnMock.mock.calls[0][1] as string[];
  }

  it('starts Photoshop in the background by default', async () => {
    expect(await launchArgs()).toEqual(['-g', '-a', appPath]);
  });

  it('starts Photoshop in front when PHOTOSHOP_ACTIVATE is set', async () => {
    vi.stubEnv('PHOTOSHOP_ACTIVATE', '1');
    expect(await launchArgs()).toEqual(['-a', appPath]);
  });
});
