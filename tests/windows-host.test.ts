import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostUnavailableError, WindowsHost } from '../src/platform/windows-host.js';
import { buildWindowsHostScript } from '../src/platform/windows-host-script.js';

/** Stands in for powershell.exe: speaks the same protocol and takes orders from the script text. */
const FAKE_POWERSHELL = `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(process.env.FAKE_LOG, fs.readFileSync(process.env.PSMCP_HOST));
if (process.env.FAKE_BROKEN) { console.error('blocked by policy'); process.exit(1); }
const reply = (id, status, text = '') => console.log([id, status, Buffer.from(text).toString('base64')].join(' '));
reply(0, 'ready');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const [id, command, ...args] = line.split(' ');
  const [progIds, code] = args.map((arg) => Buffer.from(arg, 'base64').toString());
  if (command !== 'run') return reply(id, 'ok', 'windows of ' + process.pid);
  if (code === 'busy') return reply(id, 'busy', '0x8001010A');
  reply(id, 'started');
  if (code === 'crash') process.exit(3);
  if (code !== 'hang') reply(id, 'ok', progIds + ' ran ' + code);
}).on('close', () => process.exit(0));
`;

describe.skipIf(process.platform === 'win32')('WindowsHost', () => {
  let folder: string;
  let host: WindowsHost;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'psmcp-host-'));
    writeFileSync(join(folder, 'powershell'), FAKE_POWERSHELL);
    chmodSync(join(folder, 'powershell'), 0o755);
    vi.stubEnv('PATH', `${folder}:${process.env.PATH}`);
    vi.stubEnv('FAKE_LOG', join(folder, 'script.ps1'));
    host = new WindowsHost();
  });
  afterEach(() => {
    host.stop();
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  const run = (code: string, onStarted?: () => void) =>
    host.request('run', ['Photoshop.Application.210', code], onStarted);

  it('keeps one process for all requests and carries any text', async () => {
    const started = vi.fn();
    await expect(run('Şığ 测试 "x"\nend', started)).resolves.toEqual({
      status: 'ok',
      text: 'Photoshop.Application.210 ran Şığ 测试 "x"\nend',
    });
    expect(started).toHaveBeenCalledTimes(1);
    const first = await host.request('windows', []);
    await expect(host.request('windows', [])).resolves.toEqual(first);
    await expect(run('busy')).resolves.toEqual({ status: 'busy', text: '0x8001010A' });
    expect(readFileSync(join(folder, 'script.ps1'), 'utf8')).toBe(buildWindowsHostScript());
  });

  it('starts again after it was stopped', async () => {
    const first = await host.request('windows', []);
    host.stop();
    expect((await host.request('windows', [])).text).not.toBe(first.text);
  });

  it('tells a script that may have run from one that did not', async () => {
    const lost = run('crash');
    await expect(lost).rejects.toThrow(/exited \(3\)/);
    await expect(lost).rejects.not.toBeInstanceOf(HostUnavailableError);

    const stopped = run('hang', () => host.stop('Script execution timeout'));
    await expect(stopped).rejects.toThrow('Script execution timeout');
    await expect(run('again')).resolves.toMatchObject({ status: 'ok' });
  });

  it('reports a PowerShell that does not start', async () => {
    vi.stubEnv('FAKE_BROKEN', '1');
    await expect(run('x')).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(run('x')).rejects.toThrow('blocked by policy');
    vi.stubEnv('PATH', join(folder, 'missing'));
    await expect(run('x')).rejects.toBeInstanceOf(HostUnavailableError);
  });

  it('removes its script file once PowerShell has read it', async () => {
    vi.stubEnv('TMPDIR', folder);
    await run('x');
    expect(readdirSync(folder).filter((name) => name.endsWith('.ps1'))).toEqual(['script.ps1']);
  });
});

describe.runIf(process.platform === 'win32')('WindowsHost with the PowerShell of Windows', () => {
  const host = new WindowsHost();
  afterAll(() => host.stop());

  it('runs the script and lists no windows without Photoshop', async () => {
    await expect(host.request('windows', [])).resolves.toEqual({ status: 'ok', text: '' });
  }, 60_000);

  it('closes nothing for a window that does not exist', async () => {
    await expect(host.request('click', ['1', '2'])).resolves.toEqual({ status: 'ok', text: 'False' });
    await expect(host.request('close', ['1'])).resolves.toEqual({ status: 'ok', text: 'False' });
  }, 60_000);

  it('names every program id when Photoshop is not registered', async () => {
    const reply = await host.request('run', ['Psmcp.Missing,Psmcp.Missing.210', 'app.name']);
    expect(reply.status).toBe('error');
    expect(reply.text).toMatch(
      /^Failed to connect to Photoshop \(COM: Psmcp\.Missing, Psmcp\.Missing\.210\) - ./
    );
  }, 60_000);

  it('goes on after a call that fails in the COM object', async () => {
    const started = vi.fn();
    const reply = await host.request('run', ['Scripting.Dictionary', 'ş'], started);
    expect(started).toHaveBeenCalledTimes(1);
    expect(reply).toMatchObject({ status: 'error', text: expect.stringContaining('DoJavaScript') });
    await expect(host.request('windows', [])).resolves.toMatchObject({ status: 'ok' });
  }, 60_000);
});

describe('the PowerShell script', () => {
  const script = buildWindowsHostScript();

  it('is ASCII and speaks base64 on both pipes', () => {
    expect(script).toMatch(/^[\n\x20-\x7e]*$/);
    expect(script).toContain('FromBase64String');
    expect(script).toContain('ToBase64String');
  });

  it('lets go of Photoshop after every script, or Photoshop could not close', () => {
    expect(script).toMatch(/finally \{\s+if \(\$app\) \{ \[void\]\[Runtime.InteropServices.Marshal\]::FinalReleaseComObject\(\$app\)/);
  });

  it('answers "busy" only for a call that Photoshop rejected', () => {
    expect(script).toContain("$hex -eq '0x8001010A' -or $hex -eq '0x80010001'");
  });
});
