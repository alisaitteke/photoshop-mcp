import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeLog } from '../src/utils/log-output.js';
import { Logger, LogLevel } from '../src/utils/logger.js';

vi.mock('../src/utils/log-output.js', () => ({ writeLog: vi.fn() }));

let savedLevel: string | undefined;

beforeEach(() => {
  savedLevel = process.env.LOG_LEVEL;
  delete process.env.LOG_LEVEL;
});

afterEach(() => {
  if (savedLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = savedLevel;
  vi.mocked(writeLog).mockReset();
});

function logged(...args: unknown[]): string {
  new Logger('Test', LogLevel.DEBUG).error('Script execution failed:', ...args);
  return vi.mocked(writeLog).mock.calls.flat().join('');
}

describe('Logger argument formatting', () => {
  it('prints an Error message instead of {}', () => {
    const line = logged(new Error('execution error: Application isn’t running. (-600)'));
    expect(line).toContain('(-600)');
    expect(line).not.toContain('{}');
  });

  it('still prints plain objects as JSON', () => {
    expect(logged({ code: 'x' })).toContain('{"code":"x"}');
  });

  it('does not throw on circular objects or BigInt', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => logged(circular, { n: 1n })).not.toThrow();
  });
});
