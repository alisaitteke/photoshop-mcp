import { exec } from 'child_process';
import { realpath } from 'fs/promises';
import { promisify } from 'util';
import { Logger } from '../utils/logger.js';
import { parsePhotoshopVersion } from './capabilities.js';

const execAsync = promisify(exec);
const logger = new Logger('WindowsComTarget');

const POWERSHELL_TIMEOUT_MS = 10_000;
const GENERIC_PROG_ID = 'Photoshop.Application';
const EXE_ENV = 'PSMCP_EXE';

/** Set after a timeout, so a hanging PowerShell does not delay every tool call. */
let powershellHangs = false;

export interface RunningPhotoshop {
  pid: number;
  /** Empty when Windows hides it, e.g. Photoshop runs elevated and this process does not. */
  path: string;
}

export interface ComRegistration {
  progId: string;
  /** Photoshop.exe from LocalServer32; empty when the registration is incomplete. */
  server: string;
  serverExists: boolean;
}

/**
 * Output lines of a PowerShell command, or null when it failed. The command
 * sits inside double quotes for cmd.exe: use single quotes and no percent signs.
 */
async function powershellLines(
  command: string,
  env?: Record<string, string>
): Promise<string[] | null> {
  if (powershellHangs) return null;
  // Redirected output defaults to the OEM code page, which garbles non-ASCII paths.
  const utf8 = 'try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)}catch{}';
  try {
    const { stdout } = await execAsync(
      `powershell -NoProfile -NonInteractive -Command "${utf8}; ${command}"`,
      {
        timeout: POWERSHELL_TIMEOUT_MS,
        windowsHide: true,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      }
    );
    return stdout
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    if ((error as { killed?: boolean }).killed) powershellHangs = true;
    logger.debug('PowerShell query failed:', error);
    return null;
  }
}

export async function listRunningPhotoshops(): Promise<RunningPhotoshop[]> {
  const lines = await powershellLines(
    "Get-Process -Name Photoshop -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.Id + '|' + $_.Path }"
  );
  return (lines ?? []).flatMap((line) => {
    const match = line.match(/^(\d+)\|(.*)$/);
    return match ? [{ pid: Number(match[1]), path: match[2].trim() }] : [];
  });
}

/** Roots such as "D:\". Network drives are left out: a disconnected one blocks for seconds. */
export async function listFixedDrives(): Promise<string[]> {
  const lines = await powershellLines(
    "[IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name }"
  );
  return lines ?? ['C:\\'];
}

/** Version from the exe's file properties, e.g. "27.2.0". */
export async function readFileVersion(exePath: string): Promise<string | null> {
  const lines = await powershellLines(
    `$v=(Get-Item -LiteralPath $env:${EXE_ENV}).VersionInfo; '{0}.{1}.{2}' -f $v.FileMajorPart,$v.FileMinorPart,$v.FileBuildPart`,
    { [EXE_ENV]: exePath }
  );
  const version = lines?.[0];
  return version && /^[1-9]\d*\.\d+\.\d+$/.test(version) ? version : null;
}

/** Every Photoshop.Application[.N] ProgID and the exe it starts; null when unreadable. */
export async function readComRegistrations(): Promise<ComRegistration[] | null> {
  const lines = await powershellLines(
    '$k=[Microsoft.Win32.Registry]::ClassesRoot; ' +
      "foreach($n in $k.GetSubKeyNames()){ if($n -match '^Photoshop\\.Application(\\.\\d+)?$'){ " +
      "$c=''; $s=''; $q=$k.OpenSubKey($n+'\\CLSID'); if($q){$c=[string]$q.GetValue('')}; " +
      "if($c){ foreach($r in 'CLSID\\','Wow6432Node\\CLSID\\'){ if(-not $s){ " +
      "$q=$k.OpenSubKey($r+$c+'\\LocalServer32'); if($q){$s=[string]$q.GetValue('')} } } }; " +
      "$n+'|'+$s } }"
  );
  if (!lines) return null;

  const registrations: ComRegistration[] = [];
  for (const line of lines) {
    const match = line.match(/^(Photoshop\.Application(?:\.\d+)?)\|(.*)$/i);
    if (!match) continue;
    // LocalServer32 may be quoted, carry arguments and use 8.3 short names.
    const server = match[2].match(/^"?(.+?\.exe)/i)?.[1] ?? '';
    const resolved = server ? await realpath(server).catch(() => null) : null;
    registrations.push({
      progId: match[1],
      server: resolved ?? server,
      serverExists: resolved !== null,
    });
  }
  return registrations;
}

/** Long name with junctions and 8.3 short names resolved; the input when that fails. */
export async function canonicalPath(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

export function samePath(a: string, b: string): boolean {
  const normalize = (path: string) => path.replace(/\//g, '\\').toLowerCase();
  return normalize(a) === normalize(b);
}

function progIdNumber(progId: string): number {
  return Number(progId.match(/\d+$/)?.[0] ?? Infinity);
}

/** Photoshop 2026 (27.x) registers Photoshop.Application.200, 2025 (26.x) .190, and so on. */
function versionedProgId(version: string): string | null {
  const { major } = parsePhotoshopVersion(version);
  return major >= 15 ? `${GENERIC_PROG_ID}.${(major - 7) * 10}` : null;
}

/**
 * ProgIDs to try for an install, in order. When a registration points at that
 * exe, only those are used: falling back to another one could start a different
 * Photoshop.
 */
export function selectComProgIds(
  installPath: string,
  version: string,
  registrations: ComRegistration[] | null
): string[] {
  const versioned = versionedProgId(version);
  if (!registrations) return versioned ? [GENERIC_PROG_ID, versioned] : [GENERIC_PROG_ID];

  // The generic ProgID sorts first, then newest first.
  const sorted = [...registrations].sort((a, b) => {
    const left = progIdNumber(a.progId);
    const right = progIdNumber(b.progId);
    return left === right ? 0 : right - left;
  });

  const matching = sorted.filter(({ server }) => samePath(server, installPath));
  if (matching.length > 0) return matching.map(({ progId }) => progId);

  const stale = sorted.filter(({ serverExists }) => !serverExists).map(({ progId }) => progId);
  const ordered = [...stale.filter((progId) => progId === versioned), GENERIC_PROG_ID, ...stale];
  return [...new Set(ordered)];
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
