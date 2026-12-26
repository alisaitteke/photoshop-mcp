import { exec } from 'child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, exec: vi.fn() };
});

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
const execMock = exec as unknown as ReturnType<typeof vi.fn>;

function answer(error: Error | null, stdout = '') {
  execMock.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) =>
    callback(error, { stdout, stderr: '' })
  );
}

describe('PowerShell queries', () => {
  let target: typeof import('../src/platform/windows-com-target.js');

  beforeEach(async () => {
    execMock.mockReset();
    vi.resetModules();
    target = await import('../src/platform/windows-com-target.js');
  });

  it('keeps commands safe for cmd.exe quoting', async () => {
    answer(null);
    await target.listRunningPhotoshops();
    await target.listFixedDrives();
    await target.readComRegistrations();
    await target.readFileVersion("D:\\100% it's\\Photoshop.exe");

    expect(execMock).toHaveBeenCalledTimes(4);
    for (const [command, options] of execMock.mock.calls) {
      const body = (command as string).match(/ -Command "(.*)"$/)?.[1];
      expect(body).toBeDefined();
      expect(body).not.toMatch(/["%\r\n]/);
      expect(options).toMatchObject({ windowsHide: true });
    }
    expect(execMock.mock.calls[3][1].env.PSMCP_EXE).toBe("D:\\100% it's\\Photoshop.exe");
  });

  it('parses processes, including one whose path Windows hides', async () => {
    answer(null, '\uFEFF12|D:\\图像\\Photoshop.exe\r\n34|\r\n');
    await expect(target.listRunningPhotoshops()).resolves.toEqual([
      { pid: 12, path: 'D:\\图像\\Photoshop.exe' },
      { pid: 34, path: '' },
    ]);
  });

  it('reports incomplete and stale COM registrations', async () => {
    answer(
      null,
      'Photoshop.Application|\r\nPhotoshop.Application.200|"C:\\Gone\\Photoshop.exe" /Automation\r\n'
    );
    await expect(target.readComRegistrations()).resolves.toEqual([
      { progId: 'Photoshop.Application', server: '', serverExists: false },
      {
        progId: 'Photoshop.Application.200',
        server: 'C:\\Gone\\Photoshop.exe',
        serverExists: false,
      },
    ]);
  });

  it('retries after an error but stops after a timeout', async () => {
    answer(new Error('failed'));
    await expect(target.readComRegistrations()).resolves.toBeNull();
    answer(Object.assign(new Error('timed out'), { killed: true }));
    await expect(target.readComRegistrations()).resolves.toBeNull();
    await expect(target.readComRegistrations()).resolves.toBeNull();
    expect(execMock).toHaveBeenCalledTimes(2);
  });
});
