import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  readFileSync(new URL(`../uxp-plugin/${name}`, import.meta.url), 'utf8');

interface FakeServer {
  commands: object[];
  results: any[];
  /** Accepts the connection and never replies. */
  hangs?: boolean;
}

/** Runs the plugin against fake servers on a clock that only `advance` moves. */
function startPlugin(servers: Record<number, FakeServer>) {
  let now = 10_000;
  let timers: Array<{ at: number; run: () => void }> = [];
  const polled: number[] = [];
  const running: string[] = [];
  const batchPlay = async () => {
    running.push('start');
    await Promise.resolve();
    running.push('end');
    return ['done'];
  };
  const fetch = async (url: string, init?: { body: string }) => {
    const { port, pathname } = new URL(url);
    const server = servers[Number(port)];
    if (pathname === '/poll') polled.push(Number(port));
    if (!server) throw new Error('connection refused');
    if (server.hangs) return new Promise(() => undefined);
    if (pathname === '/result') {
      server.results.push(JSON.parse(init!.body));
      return { ok: true, status: 200 };
    }
    const command = server.commands.shift();
    return command
      ? { ok: true, status: 200, json: async () => command }
      : { ok: true, status: 204 };
  };
  runInNewContext(read('main.js'), {
    require: (name: string) =>
      name === 'uxp' ? { entrypoints: { setup: () => undefined } } : { action: { batchPlay } },
    fetch,
    Date: { now: () => now },
    setTimeout: (run: () => void, ms: number) => timers.push({ at: now + ms, run }),
  });
  const settle = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };
  return {
    polled,
    running,
    advance: async (ms: number) => {
      await settle();
      for (const end = now + ms; now < end; ) {
        now += 100;
        const due = timers.filter(({ at }) => at <= now);
        timers = timers.filter(({ at }) => at > now);
        due.forEach(({ run }) => run());
        await settle();
      }
    },
  };
}

const server = (...commands: object[]): FakeServer => ({ commands, results: [] });
const command = (id: string) => ({ id, action: 'neural_filter', params: { filter: 'harmonize' } });

describe('UXP bridge plugin', () => {
  it('serves two MCP servers at once and answers each on its own port', async () => {
    const servers = { 38452: server(command('a')), 38453: server(command('b')) };
    const plugin = startPlugin(servers);
    await plugin.advance(500);
    expect(servers[38452].results).toMatchObject([{ id: 'a', ok: true }]);
    expect(servers[38453].results).toMatchObject([{ id: 'b', ok: true }]);
    expect(plugin.running).toEqual(['start', 'end', 'start', 'end']);
  });

  it('polls only the ports that answered between two scans', async () => {
    const plugin = startPlugin({ 38453: server() });
    await plugin.advance(0);
    plugin.polled.length = 0;
    await plugin.advance(1200);
    expect(plugin.polled).toEqual([38453, 38453, 38453]);
  });

  it('finds a server that starts later', async () => {
    const servers: Record<number, FakeServer> = { 38452: server() };
    const plugin = startPlugin(servers);
    await plugin.advance(500);
    servers[38454] = server(command('late'));
    await plugin.advance(2500);
    expect(servers[38454].results).toMatchObject([{ id: 'late' }]);
  });

  it('is not held up by a port that never replies, and asks it only once', async () => {
    const servers = { 38452: server(), 38455: { ...server(), hangs: true } };
    const plugin = startPlugin(servers);
    await plugin.advance(6000);
    expect(plugin.polled.filter((port) => port === 38452).length).toBeGreaterThan(10);
    expect(plugin.polled.filter((port) => port === 38455)).toHaveLength(1);
  });

  it('may reach every port it polls', async () => {
    const plugin = startPlugin({});
    await plugin.advance(0);
    const { domains } = JSON.parse(read('manifest.json')).requiredPermissions.network;
    expect(plugin.polled).toHaveLength(10);
    for (const port of plugin.polled) expect(domains).toContain(`http://127.0.0.1:${port}`);
  });
});
