import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  readFileSync(new URL(`../uxp-plugin/${name}`, import.meta.url), 'utf8');

/** Runs the plugin against fake servers; each `tick` is one round of its poll loop. */
function startPlugin(servers: Record<number, { commands: object[]; results: any[] }>) {
  let now = 10_000;
  let wake: (() => void) | undefined;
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
    setTimeout: (resolve: () => void) => {
      wake = resolve;
    },
  });
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  return {
    polled,
    running,
    settle,
    tick: async (ms: number) => {
      await settle();
      polled.length = 0;
      now += ms;
      wake?.();
      await settle();
    },
  };
}

const server = (...commands: object[]) => ({ commands, results: [] as any[] });
const command = (id: string) => ({ id, action: 'neural_filter', params: { filter: 'harmonize' } });

describe('UXP bridge plugin', () => {
  it('serves two MCP servers at once and answers each on its own port', async () => {
    const servers = { 38452: server(command('a')), 38453: server(command('b')) };
    const plugin = startPlugin(servers);
    await plugin.settle();
    expect(servers[38452].results).toMatchObject([{ id: 'a', ok: true }]);
    expect(servers[38453].results).toMatchObject([{ id: 'b', ok: true }]);
    expect(plugin.running).toEqual(['start', 'end', 'start', 'end']);
  });

  it('polls only the ports that answered between two scans', async () => {
    const plugin = startPlugin({ 38453: server() });
    await plugin.tick(400);
    expect(plugin.polled).toEqual([38453]);
  });

  it('finds a server that starts later', async () => {
    const servers: Record<number, ReturnType<typeof server>> = { 38452: server() };
    const plugin = startPlugin(servers);
    await plugin.settle();
    servers[38454] = server(command('late'));
    await plugin.tick(2000);
    expect(servers[38454].results).toMatchObject([{ id: 'late' }]);
  });

  it('may reach every port it polls', async () => {
    const plugin = startPlugin({});
    await plugin.settle();
    const { domains } = JSON.parse(read('manifest.json')).requiredPermissions.network;
    expect(plugin.polled).toHaveLength(10);
    for (const port of plugin.polled) expect(domains).toContain(`http://127.0.0.1:${port}`);
  });
});
