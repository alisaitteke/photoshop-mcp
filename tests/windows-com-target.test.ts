import { afterEach, describe, expect, it } from 'vitest';
import { selectComProgIds, type ComRegistration } from '../src/platform/windows-com-target.js';
import {
  buildWindowsBridgeScript,
  setWindowsComProgIds,
} from '../src/platform/windows-script-bridge.js';
import { classifyError } from '../src/errors/envelope.js';

const GENERIC = 'Photoshop.Application';
const PS_2026 = 'C:\\Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe';
const PS_BETA = 'C:\\Program Files\\Adobe\\Adobe Photoshop (Beta)\\Photoshop.exe';

function reg(progId: string, server: string, serverExists = true): ComRegistration {
  return { progId, server, serverExists };
}

describe('selectComProgIds', () => {
  it('uses the versioned ProgID when it is the only one registered', () => {
    expect(selectComProgIds(PS_2026, '27.2.0', [reg(`${GENERIC}.200`, PS_2026)])).toEqual([
      `${GENERIC}.200`,
    ]);
  });

  it('skips the generic ProgID when it belongs to another install', () => {
    const registrations = [
      reg(GENERIC, PS_BETA),
      reg(`${GENERIC}.200`, PS_2026.toLowerCase()),
      reg(`${GENERIC}.210`, PS_BETA),
    ];
    expect(selectComProgIds(PS_2026, '27.2.0', registrations)).toEqual([`${GENERIC}.200`]);
    expect(selectComProgIds(PS_BETA, '28.0.1', registrations)).toEqual([GENERIC, `${GENERIC}.210`]);
  });

  it('tries the ProgID of the same version, then the generic one, when paths are stale', () => {
    const moved = 'D:\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe';
    expect(
      selectComProgIds(moved, '2026', [
        reg(GENERIC, PS_2026, false),
        reg(`${GENERIC}.190`, 'C:\\Old\\Photoshop.exe', false),
        reg(`${GENERIC}.200`, PS_2026, false),
      ])
    ).toEqual([`${GENERIC}.200`, GENERIC, `${GENERIC}.190`]);
  });

  it('never falls back to a versioned ProgID that would start another install', () => {
    expect(selectComProgIds(PS_2026, '27.0', [reg(`${GENERIC}.210`, PS_BETA)])).toEqual([GENERIC]);
  });

  it('keeps the generic ProgID first when the registry cannot be read', () => {
    expect(selectComProgIds(PS_2026, '27.0', null)).toEqual([GENERIC, `${GENERIC}.200`]);
    expect(selectComProgIds(PS_2026, 'Unknown', null)).toEqual([GENERIC]);
  });
});

describe('Windows bridge COM target', () => {
  afterEach(() => setWindowsComProgIds([]));

  it('connects through the generic ProgID by default', () => {
    expect(buildWindowsBridgeScript()).toContain(`Split("${GENERIC}", ",")`);
  });

  it('tries the selected ProgIDs in order', () => {
    setWindowsComProgIds([`${GENERIC}.200`, GENERIC]);
    const script = buildWindowsBridgeScript();
    expect(script).toContain(`Split("${GENERIC}.200,${GENERIC}", ",")`);
    expect(script).toContain('CreateObject(progId)');
    expect(script).not.toContain(`CreateObject("${GENERIC}")`);
  });

  it('drops anything that is not a Photoshop ProgID', () => {
    setWindowsComProgIds(['WScript.Shell', `${GENERIC}.200" & x & "`]);
    expect(buildWindowsBridgeScript()).toContain(`Split("${GENERIC}", ",")`);
  });

  it('classifies a COM connection failure separately from script errors', () => {
    const envelope = classifyError(
      `Failed to connect to Photoshop (COM: ${GENERIC}.200) - ActiveX component can't create object`
    );
    expect(envelope.code).toBe('photoshop_unreachable');
    expect(envelope.message).toContain('Administrator');
    expect(envelope.message).toContain("can't create object");
  });
});
