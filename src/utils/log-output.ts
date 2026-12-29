import { write } from 'node:fs';

const STDERR = 2;
/** Messages are dropped while this much waits for a client that does not read the log. */
const MAX_WAITING_CHARS = 1024 * 1024;
const STUCK_AFTER_MS = 1000;

let waiting = '';
let writingSince: number | null = null;

function flush(): void {
  if (writingSince !== null || waiting === '') return;
  const text = waiting;
  waiting = '';
  writingSince = Date.now();
  write(STDERR, text, () => {
    writingSince = null;
    flush();
  });
}

/**
 * On Windows Node waits until a stderr pipe takes the text. A client that never reads it
 * stopped the whole server once the pipe was full, after about 100 KB. A write through
 * `fs` waits on another thread.
 */
export function writeLog(text: string): void {
  if (process.platform !== 'win32') {
    process.stderr.write(text);
    return;
  }
  if (waiting.length < MAX_WAITING_CHARS) waiting += text;
  flush();
}

if (process.platform === 'win32') {
  process.on('exit', () => {
    // Node waits for its threads before it exits, and this one may never finish.
    if (writingSince !== null && Date.now() - writingSince > STUCK_AFTER_MS) {
      process.kill(process.pid, 'SIGKILL');
    }
  });
}
