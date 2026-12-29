import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWarpTools } from '../src/tools/warp-tools.js';
import { fakeActions, type FakeActionsOptions } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

function setup(options: FakeActionsOptions = {}) {
  const ps = fakeActions(options);
  const run = async (name: string, args: Record<string, unknown>) => {
    const tool = createWarpTools(ps.connection).find((definition) => definition.tool.name === name)!;
    return parseToolResult(await tool.handler(args));
  };
  return {
    ps,
    warp: (args: Record<string, unknown>) => run('photoshop_warp_layer', args),
    liquify: (...edits: unknown[]) => run('photoshop_liquify', { edits }),
  };
}

const push = { type: 'push', x: 200, y: 150, radius: 100, dx: 0, dy: 20 };

describe('photoshop_warp_layer', () => {
  it('warps live text through its own settings, so it stays text', async () => {
    const textItem: Record<string, unknown> = {};
    const { ps, warp } = setup({ layers: [{ name: 'title', kind: 'LayerKind.TEXT', textItem }] });
    const body = await warp({ style: 'arc_lower', bend: -30, orientation: 'vertical' });
    expect(body.details).toMatchObject({ editable: true, bend: -30 });
    expect(textItem).toMatchObject({
      warpStyle: 'WarpStyle.ARCLOWER',
      warpBend: -30,
      warpDirection: 'Direction.VERTICAL',
    });
    expect(ps.actions).toEqual([]);
  });

  it('transforms other layers and keeps the selection', async () => {
    const { ps, warp } = setup({ selection: true });
    expect((await warp({ style: 'flag' })).details.editable).toBe(false);
    expect(ps.last('transform').warp).toMatchObject({
      warpStyle: 'warpFlag',
      warpValue: 50,
      warpRotate: 'horizontal',
    });
    expect(ps.selection).toBe('user');
  });

  it('refuses groups and unknown styles', async () => {
    const { ps, warp } = setup({ layers: [{ typename: 'LayerSet' }] });
    expect(await warp({ style: 'arc' })).toMatchObject({ code: 'unsupported_layer_kind' });
    expect(await warp({ style: 'melt' })).toMatchObject({ code: 'invalid_arguments' });
    expect(ps.actions).toEqual([]);
  });
});

describe('photoshop_liquify', () => {
  it('runs each step inside its own box and gives the selection back', async () => {
    const { ps, liquify } = setup({ selection: true });
    const body = await liquify(push, { type: 'bloat', x: 50, y: 50, radius: 40, strength: 100 });
    expect(body).toMatchObject({ ok: true, details: { edits: 2, worked_on_copy: false } });
    expect(ps.calls).toEqual([
      'displace 0,-15.6 in 100,50-300,250 with 0.psd',
      'displace -3.1,-3.1 in 10,10-90,90 with 1.psd',
      'displace -3.1,-3.1 in 10,10-90,90 with 2.psd',
    ]);
    expect(ps.selection).toBe('user');
  });

  it('changes the pixels, not the mask that was clicked last', async () => {
    const { ps, liquify } = setup({ maskTargeted: true });
    expect(await liquify(push)).toMatchObject({ ok: true });
    expect(ps.calls).toHaveLength(1);
  });

  /** Map files of the last run, and whether they were there while the script ran. */
  function watchMaps(ps: ReturnType<typeof fakeActions>, answer?: () => never) {
    const seen: { files: string[]; existed: boolean } = { files: [], existed: false };
    const { executeScript } = ps.connection;
    ps.connection.executeScript = async (script: string) => {
      seen.files = [...script.matchAll(/new File\("([^"]+\.psd)"\)/g)].map((match) => match[1]);
      if (seen.files.length === 0) return executeScript(script);
      seen.existed = seen.files.every(existsSync);
      return answer ? answer() : executeScript(script);
    };
    return seen;
  }

  it.each([[{}], [{ layers: [{ typename: 'LayerSet' }] }]])('deletes its maps (%j)', async (options) => {
    const { ps, liquify } = setup(options);
    const maps = watchMaps(ps);
    await liquify(push);
    expect(maps).toMatchObject({ files: [expect.any(String)], existed: true });
    expect(existsSync(dirname(maps.files[0]))).toBe(false);
  });

  it('keeps its maps when Photoshop may still be using them', async () => {
    const { ps, liquify } = setup();
    const maps = watchMaps(ps, () => {
      throw new Error('Script execution timeout');
    });
    expect(await liquify(push)).toMatchObject({ ok: false });
    expect(existsSync(maps.files[0])).toBe(true);
    rmSync(dirname(maps.files[0]), { recursive: true });
  });

  it('works on a copy of a locked Smart Object and hides the original', async () => {
    const { ps, liquify } = setup({
      layers: [{ name: 'photo', kind: 'LayerKind.SMARTOBJECT', locked: true }],
    });
    const body = await liquify(push);
    expect(body.details).toMatchObject({ layer_name: 'photo (liquify)', worked_on_copy: true });
    expect(ps.layers).toMatchObject([
      { name: 'photo (liquify)', kind: 'LayerKind.NORMAL', visible: true, allLocked: false },
      { name: 'photo', kind: 'LayerKind.SMARTOBJECT', visible: false, allLocked: true },
    ]);
  });

  it('goes on with the copy when the same layer is edited again', async () => {
    const { ps, liquify } = setup({ layers: [{ name: 'photo', kind: 'LayerKind.SMARTOBJECT' }] });
    await liquify(push);
    ps.doc.activeLayer = ps.layers[1];
    ps.layers[1].visible = false;
    expect(await liquify(push)).toMatchObject({ ok: true, details: { layer_name: 'photo (liquify)' } });
    expect(ps.layers).toMatchObject([
      { name: 'photo (liquify)', visible: true },
      { name: 'photo', visible: false },
    ]);
    expect(ps.calls.filter((call) => call.startsWith('displace'))).toHaveLength(2);
  });

  it('leaves the document as it was when a step fails', async () => {
    const { ps, liquify } = setup({
      layers: [{ name: 'photo', kind: 'LayerKind.SMARTOBJECT' }],
      failDisplaceAfter: 1,
    });
    const body = await liquify(push, push);
    expect(body).toMatchObject({ ok: false });
    expect(body.message).toContain('selected area is empty');
    expect(ps.layers).toMatchObject([{ name: 'photo', visible: true }]);
    expect(ps.calls).toEqual([]);
  });

  it('refuses adjustment layers', async () => {
    const { ps, liquify } = setup({ layers: [{ name: 'Curves 1', kind: 'LayerKind.CURVES' }] });
    expect(await liquify(push)).toMatchObject({ code: 'unsupported_layer_kind' });
    expect(ps.layers).toHaveLength(1);
  });

  it.each([
    [[], 'at least one'],
    [[{ type: 'smear', x: 1, y: 1, radius: 10 }], 'edits[0].type'],
    [[{ ...push, x: undefined }], 'edits[0].x'],
    [[push, { ...push, dy: 0 }], 'edits[1] needs dx or dy'],
    [[{ ...push, radius: 1 }], 'radius'],
    [[{ type: 'bloat', x: 1, y: 1, radius: 50, strength: 200 }], 'strength'],
    [[{ ...push, x: 9000 }], 'outside the canvas'],
    [[{ ...push, radius: 5, dy: 9000 }], 'too far'],
  ])('rejects %j', async (edits, message) => {
    const { ps, liquify } = setup();
    const body = await liquify(...edits);
    expect(body).toMatchObject({ code: 'invalid_arguments' });
    expect(body.message).toContain(message);
    expect(ps.calls).toEqual([]);
  });
});
