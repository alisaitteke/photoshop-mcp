import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let folder: string;

function start(code: string) {
  const logger = pathToFileURL(join(folder, 'logger.js')).href;
  const script = `import { Logger } from ${JSON.stringify(logger)}; const logger = new Logger('Test'); ${code}`;
  return spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LOG_LEVEL: '1' },
  });
}

describe('log output', () => {
  // Compiled first: tsx starts a process that shares stderr and changes how writes to it wait.
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'psmcp-logger-'));
    writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
    for (const name of ['logger', 'log-output']) {
      const source = readFileSync(fileURLToPath(new URL(`../src/utils/${name}.ts`, import.meta.url)), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      writeFileSync(join(folder, `${name}.js`), outputText);
    }
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('does not stop the server when the client never reads it', async () => {
    const child = start(
      `for (let i = 0; i < 3000; i++) logger.info('x'.repeat(1000)); process.stdout.write('done'); setTimeout(() => process.exit(0), 1500);`
    );
    try {
      const signal = AbortSignal.timeout(8_000);
      const [data] = await once(child.stdout, 'data', { signal });
      expect(String(data)).toBe('done');
      await once(child, 'exit', { signal });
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
