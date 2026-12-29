import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const LOGGER = new URL('../src/utils/logger.ts', import.meta.url).href;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function start(code: string) {
  const script = `import { Logger } from ${JSON.stringify(LOGGER)}; const logger = new Logger('Test'); ${code}`;
  return spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, LOG_LEVEL: '1' },
  });
}

describe('log output', () => {
  it('does not stop the server when the client never reads it', async () => {
    const child = start(
      `for (let i = 0; i < 3000; i++) logger.info('x'.repeat(1000)); process.stdout.write('done'); setTimeout(() => process.exit(0), 200);`
    );
    try {
      const signal = AbortSignal.timeout(15_000);
      const [data] = await once(child.stdout, 'data', { signal });
      expect(String(data)).toBe('done');
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('still delivers the last message before the process exits', async () => {
    const child = start(`logger.error('could not start'); process.exit(1);`);
    let output = '';
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    await once(child, 'close');
    expect(output).toContain('could not start');
  }, 30_000);
});
