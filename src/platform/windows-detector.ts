import { exec } from 'child_process';
import { promisify } from 'util';
import { access, constants, readdir } from 'fs/promises';
import { Logger } from '../utils/logger.js';
import { PhotoshopInfo } from './connection.js';
import {
  listFixedDrives,
  listRunningPhotoshops,
  readComRegistrations,
  readFileVersion,
} from './windows-com-target.js';

const execAsync = promisify(exec);

interface RegistryEntry {
  version: string;
  path: string;
}

/** Compare dotted versions by number: "270.0" is newer than "90.0", unlike a string compare. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => parseInt(part, 10) || 0);
  const right = b.split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isBeta(path: string): boolean {
  return /\(beta\)/i.test(path);
}

/** Releases before Beta, then newest first. PHOTOSHOP_PATH or a running Beta still selects it. */
function comparePreferred(a: RegistryEntry, b: RegistryEntry): number {
  return Number(isBeta(a.path)) - Number(isBeta(b.path)) || compareVersions(b.version, a.version);
}

function releaseYear(path: string): string | undefined {
  return path.match(/photoshop[^\\/]*?(20\d{2})/i)?.[1];
}

const APP_PATHS_KEY =
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Photoshop.exe';

export class WindowsDetector {
  private logger: Logger;

  constructor() {
    this.logger = new Logger('WindowsDetector');
  }

  async detect(): Promise<PhotoshopInfo> {
    this.logger.info('Detecting Photoshop on Windows...');

    // Try environment variable first
    const envPath = process.env.PHOTOSHOP_PATH;
    if (envPath) {
      this.logger.debug(`Using environment variable: ${envPath}`);
      const info = await this.inspect(envPath);
      if (info) return info;
      this.logger.warn(
        `PHOTOSHOP_PATH is set but no Photoshop.exe was found at ${envPath}. Falling back to automatic detection.`
      );
    }

    // A running Photoshop reports its own path, whichever drive it is on.
    const runningInfo = await this.detectFromRunningProcess();
    if (runningInfo) return runningInfo;

    // Try registry detection
    try {
      const registryInfo = await this.detectFromRegistry();
      if (registryInfo) return registryInfo;
    } catch (error) {
      this.logger.warn('Registry detection failed:', error);
    }

    // Try common installation paths
    const commonPaths = this.getCommonPaths();
    for (const path of commonPaths) {
      const info = await this.inspect(path);
      if (info) return info;
    }

    const scannedInfo = await this.detectFromDriveScan();
    if (scannedInfo) return scannedInfo;

    throw new Error('Photoshop not found on this system');
  }

  private async detectFromRunningProcess(): Promise<PhotoshopInfo | null> {
    for (const { path } of await listRunningPhotoshops()) {
      const info = path ? await this.inspect(path) : null;
      if (info) return info;
    }
    return null;
  }

  /** Last resort: installs on any fixed drive that no registry key points at. */
  private async detectFromDriveScan(): Promise<PhotoshopInfo | null> {
    const found: RegistryEntry[] = [];
    for (const drive of await listFixedDrives()) {
      const parents = [
        `${drive}Program Files\\Adobe`,
        `${drive}Program Files (x86)\\Adobe`,
        `${drive}Program Files`,
        `${drive}Adobe`,
        drive.replace(/\\$/, ''),
      ];
      for (const parent of parents) {
        // "D:" alone means the current folder on D:, so read the root as "D:\".
        const names = await readdir(parent.endsWith(':') ? `${parent}\\` : parent).catch(
          () => [] as string[]
        );
        for (const name of names.filter((entry) => /photoshop/i.test(entry))) {
          found.push({ version: releaseYear(name) ?? '0', path: `${parent}\\${name}` });
        }
      }
    }

    for (const entry of found.sort(comparePreferred)) {
      const info = await this.inspect(entry.path);
      if (info) return info;
    }
    return null;
  }

  private async detectFromRegistry(): Promise<PhotoshopInfo | null> {
    try {
      // Query Adobe registry keys
      const registryPaths = [
        'HKLM\\SOFTWARE\\Adobe\\Photoshop',
        'HKLM\\SOFTWARE\\WOW6432Node\\Adobe\\Photoshop',
      ];

      const entries: RegistryEntry[] = [];
      for (const regPath of registryPaths) {
        try {
          const { stdout } = await execAsync(`reg query "${regPath}" /s`, { windowsHide: true });
          entries.push(...this.parseRegistryOutput(stdout));
        } catch {
          // Continue to next registry path
          continue;
        }
      }

      // An uninstalled version can leave its key behind, so try every entry
      // instead of giving up after the newest.
      entries.sort(comparePreferred);
      for (const entry of entries) {
        const info = await this.inspect(entry.path);
        if (info) return info;
      }

      // The Adobe key can lack ApplicationPath; the exe is registered elsewhere too.
      try {
        const { stdout } = await execAsync(`reg query "${APP_PATHS_KEY}" /ve`, { windowsHide: true });
        const exePath = this.extractPathFromCLSID(stdout);
        const info = exePath ? await this.inspect(exePath) : null;
        if (info) return info;
      } catch {
        // Not registered there.
      }

      const comServers = ((await readComRegistrations()) ?? [])
        .filter((registration) => registration.serverExists)
        .map(({ progId, server }) => ({ version: progId.match(/\d+$/)?.[0] ?? '0', path: server }))
        .sort(comparePreferred);
      for (const { path } of comServers) {
        const info = await this.inspect(path);
        if (info) return info;
      }

      // Try COM CLSID registry
      const clsidPaths = [
        'HKCR\\CLSID\\{06870682-6f3c-4b97-9143-f03e85c0bd3e}\\LocalServer32',
        'HKCR\\Wow6432Node\\CLSID\\{06870682-6f3c-4b97-9143-f03e85c0bd3e}\\LocalServer32',
      ];

      for (const clsidPath of clsidPaths) {
        try {
          const { stdout } = await execAsync(`reg query "${clsidPath}" /ve`, { windowsHide: true });
          const exePath = this.extractPathFromCLSID(stdout);
          if (exePath) {
            const info = await this.inspect(exePath);
            if (info) return info;
          }
        } catch {
          continue;
        }
      }
    } catch (error) {
      this.logger.error('Registry query failed:', error);
    }

    return null;
  }

  private parseRegistryOutput(output: string): RegistryEntry[] {
    const entries: RegistryEntry[] = [];
    const lines = output.split('\n');
    
    let currentVersion = '';
    for (const line of lines) {
      // Extract version from registry path
      const versionMatch = line.match(/Photoshop\\(\d+\.\d+)/);
      if (versionMatch) {
        currentVersion = versionMatch[1];
      }

      // Extract ApplicationPath
      const pathMatch = line.match(/ApplicationPath\s+REG_SZ\s+(.+)/);
      if (pathMatch && currentVersion) {
        entries.push({
          version: currentVersion,
          path: pathMatch[1].trim(),
        });
      }
    }

    return entries;
  }

  private extractPathFromCLSID(output: string): string | null {
    const match = output.match(/REG_SZ\s+(.+\.exe)/i);
    if (match) {
      // Remove quotes and trailing parameters
      return match[1].trim().replace(/^"(.+)".*$/, '$1');
    }
    return null;
  }

  private getCommonPaths(): string[] {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    const paths: string[] = [];
    
    // Generate paths from next year's release (Adobe ships "Photoshop N+1"
    // in the autumn of year N) back to 2012, so new versions are found
    // without a code change.
    const maxYear = new Date().getFullYear() + 1;
    for (let year = maxYear; year >= 2012; year--) {
      paths.push(
        `${programFiles}\\Adobe\\Adobe Photoshop ${year}\\Photoshop.exe`,
        `${programFilesX86}\\Adobe\\Adobe Photoshop ${year}\\Photoshop.exe`,
        `${programFiles}\\Adobe\\Adobe Photoshop CC ${year}\\Photoshop.exe`,
        `${programFilesX86}\\Adobe\\Adobe Photoshop CC ${year}\\Photoshop.exe`
      );
    }

    // Also check for version-less installation
    paths.push(
      `${programFiles}\\Adobe\\Adobe Photoshop CC\\Photoshop.exe`,
      `${programFiles}\\Adobe\\Photoshop CC\\Photoshop.exe`
    );

    return paths;
  }

  /** Install details for a Photoshop.exe or its folder; null when it is not there. */
  async inspect(path: string): Promise<PhotoshopInfo | null> {
    try {
      // Clean up path; registry ApplicationPath values end with a backslash
      let cleanPath = path
        .trim()
        .replace(/^"|"$/g, '')
        .replace(/[\\/]+$/, '');
      
      // If path is a directory, append Photoshop.exe
      if (!cleanPath.toLowerCase().endsWith('.exe')) {
        cleanPath = `${cleanPath}\\Photoshop.exe`;
      }

      await access(cleanPath, constants.F_OK);
      
      const version = (await readFileVersion(cleanPath)) ?? this.extractVersionFromPath(cleanPath);
      
      this.logger.info(`Found Photoshop at: ${cleanPath}`);
      
      return {
        version,
        path: cleanPath,
        isRunning: await this.checkIfRunning(),
      };
    } catch {
      return null;
    }
  }

  private extractVersionFromPath(path: string): string {
    // Try to extract year from path
    const year = releaseYear(path);
    if (year) {
      return year;
    }

    // Try to extract version number
    const versionMatch = path.match(/photoshop[^\\/]*?(\d+\.\d+)/i);
    if (versionMatch) {
      return versionMatch[1];
    }

    return 'Unknown';
  }

  private async checkIfRunning(): Promise<boolean> {
    try {
      const { stdout } = await execAsync('tasklist /FI "IMAGENAME eq Photoshop.exe"', { windowsHide: true });
      return stdout.toLowerCase().includes('photoshop.exe');
    } catch {
      return false;
    }
  }
}
