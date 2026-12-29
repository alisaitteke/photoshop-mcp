import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  detect: vi.fn(),
  inspect: vi.fn(),
  listRunning: vi.fn(),
  readRegistrations: vi.fn(),
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, platform: () => 'win32' };
});

vi.mock('../src/platform/detector.js', () => ({
  PhotoshopDetector: class {
    detect = mocks.detect;
  },
}));

vi.mock('../src/platform/windows-detector.js', () => ({
  WindowsDetector: class {
    inspect = mocks.inspect;
  },
}));

vi.mock('../src/platform/windows-com-target.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/windows-com-target.js')>();
  return {
    ...actual,
    listRunningPhotoshops: mocks.listRunning,
    readComRegistrations: mocks.readRegistrations,
  };
});

import { PhotoshopConnection } from '../src/platform/connection.js';
import { WindowsExecutor } from '../src/platform/windows-executor.js';
import {
  buildWindowsBridgeScript,
  setWindowsComProgIds,
} from '../src/platform/windows-script-bridge.js';

const PS_2026 = 'C:\\Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe';
const PS_BETA = 'D:\\Adobe\\Adobe Photoshop (Beta)\\Photoshop.exe';
const REGISTRATIONS = [
  { progId: 'Photoshop.Application', server: PS_BETA, serverExists: true },
  { progId: 'Photoshop.Application.200', server: PS_2026, serverExists: true },
  { progId: 'Photoshop.Application.210', server: PS_BETA, serverExists: true },
];

describe('PhotoshopConnection picks the COM target on Windows', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousPsPath: string | undefined;
  let usedProgIds: Array<string | undefined>;

  beforeEach(() => {
    previousHome = process.env.PHOTOSHOP_MCP_HOME;
    previousPsPath = process.env.PHOTOSHOP_PATH;
    delete process.env.PHOTOSHOP_PATH;
    home = mkdtempSync(join(tmpdir(), 'ph-mcp-win-target-'));
    process.env.PHOTOSHOP_MCP_HOME = home;

    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.detect.mockResolvedValue({ version: '27.0.0', path: PS_2026, isRunning: true });
    mocks.inspect.mockImplementation(async (path: string) => ({
      version: path === PS_BETA ? '28.0.1' : '27.0.0',
      path,
      isRunning: true,
    }));
    mocks.readRegistrations.mockResolvedValue(REGISTRATIONS);

    usedProgIds = [];
    vi.spyOn(WindowsExecutor.prototype, 'isPhotoshopRunning').mockResolvedValue(true);
    vi.spyOn(WindowsExecutor.prototype, 'execute').mockImplementation(async () => {
      usedProgIds.push(buildWindowsBridgeScript().match(/Split\("([^"]+)"/)?.[1]);
      return 'ok';
    });
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.PHOTOSHOP_MCP_HOME;
    else process.env.PHOTOSHOP_MCP_HOME = previousHome;
    if (previousPsPath === undefined) delete process.env.PHOTOSHOP_PATH;
    else process.env.PHOTOSHOP_PATH = previousPsPath;
    rmSync(home, { recursive: true, force: true });
    setWindowsComProgIds([]);
    vi.restoreAllMocks();
  });

  it('targets the detected install although Beta owns the generic ProgID', async () => {
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_2026 }]);
    await new PhotoshopConnection().executeScript('1');
    expect(usedProgIds).toEqual(['Photoshop.Application.200']);
  });

  it('follows the running Photoshop when it is not the detected one', async () => {
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_BETA }]);
    const connection = new PhotoshopConnection();
    await connection.executeScript('1');
    expect(usedProgIds).toEqual(['Photoshop.Application,Photoshop.Application.210']);
    expect(connection.getPhotoshopInfo()).toMatchObject({ version: '28.0.1', path: PS_BETA });
  });

  it('keeps an install pinned with PHOTOSHOP_PATH', async () => {
    process.env.PHOTOSHOP_PATH = PS_2026;
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_BETA }]);
    await new PhotoshopConnection().executeScript('1');
    expect(usedProgIds).toEqual(['Photoshop.Application.200']);
  });

  it('does not start a pinned install that is closed when launching is not allowed', async () => {
    process.env.PHOTOSHOP_PATH = PS_2026;
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_BETA }]);
    await expect(
      new PhotoshopConnection().executeScript('1', undefined, { launch: false })
    ).rejects.toThrow('Photoshop is not running');
    expect(usedProgIds).toEqual([]);
  });

  it('matches an install opened through a junction', async () => {
    mkdirSync(join(home, 'real'));
    const real = join(home, 'real', 'Photoshop.exe');
    const link = join(home, 'link', 'Photoshop.exe');
    writeFileSync(real, '');
    symlinkSync(join(home, 'real'), join(home, 'link'), 'junction');
    mocks.detect.mockResolvedValue({ version: '27.0.0', path: link, isRunning: true });
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: realpathSync.native(real) }]);
    mocks.readRegistrations.mockResolvedValue([
      { progId: 'Photoshop.Application', server: PS_BETA, serverExists: true },
      { progId: 'Photoshop.Application.200', server: realpathSync.native(real), serverExists: true },
    ]);
    await new PhotoshopConnection().executeScript('1');
    expect(usedProgIds).toEqual(['Photoshop.Application.200']);
    expect(mocks.inspect).not.toHaveBeenCalled();
  });

  it('looks for the running Photoshop once while its process lives', async () => {
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_2026 }]);
    const connection = new PhotoshopConnection();
    await connection.executeScript('1');
    await connection.executeScript('2');
    expect(mocks.listRunning).toHaveBeenCalledTimes(1);
    expect(mocks.readRegistrations).toHaveBeenCalledTimes(1);
  });

  it('looks again after a COM connection failure', async () => {
    mocks.listRunning.mockResolvedValue([{ pid: process.pid, path: PS_2026 }]);
    const connection = new PhotoshopConnection();
    vi.mocked(WindowsExecutor.prototype.execute).mockRejectedValueOnce(
      new Error('Failed to connect to Photoshop (COM: Photoshop.Application.200) - no object')
    );
    await expect(connection.executeScript('1')).rejects.toThrow('Failed to connect');
    await connection.executeScript('2');
    expect(mocks.listRunning).toHaveBeenCalledTimes(2);
    expect(mocks.readRegistrations).toHaveBeenCalledTimes(2);
  });

  it('still runs the script when the running process cannot be read', async () => {
    mocks.listRunning.mockResolvedValue([]);
    mocks.readRegistrations.mockResolvedValue(null);
    await expect(new PhotoshopConnection().executeScript('1')).resolves.toBe('ok');
    expect(usedProgIds).toEqual(['Photoshop.Application,Photoshop.Application.200']);
  });
});
