import { describe, expect, it } from 'vitest';
import { createMaskTools } from '../src/tools/mask-tools.js';
import { fakeCutout, type CutoutFakeOptions } from './helpers/fake-cutout.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

const masked: CutoutFakeOptions = { layer: { mask: { from: 'hand', ops: [] } } };

async function refine(ps: ReturnType<typeof fakeCutout>, args: Record<string, unknown>) {
  const tool = createMaskTools(ps.connection).find(
    (definition) => definition.tool.name === 'photoshop_refine_layer_mask'
  )!;
  return parseToolResult(await tool.handler(args));
}

describe('photoshop_refine_layer_mask', () => {
  it('shrinks the mask and leaves the layer pixels alone', async () => {
    const ps = fakeCutout(masked);
    expect(await refine(ps, { edge_shift_px: -2 })).toMatchObject({ ok: true });
    expect(ps.active.mask?.ops).toEqual(['Mnm 2']);
    expect(ps.pixelEdits).toEqual([]);
  });

  it('grows the mask for a positive shift', async () => {
    const ps = fakeCutout(masked);
    await refine(ps, { edge_shift_px: 2 });
    expect(ps.active.mask?.ops).toEqual(['Mxm 2']);
  });

  it('fills holes, then shifts, then feathers', async () => {
    const ps = fakeCutout(masked);
    const body = await refine(ps, { edge_shift_px: -1, feather_px: 3, fill_holes: true });
    expect(ps.active.mask?.ops).toEqual([
      'fill holes expand 2',
      'fill half-hidden holes',
      'Mnm 1',
      'GsnB 3',
    ]);
    expect(body.details).toMatchObject({ holes_filled: true, edge_shift_px: -1, feather_px: 3 });
  });

  it('targets the layer pixels again and removes its scratch channel', async () => {
    const ps = fakeCutout(masked);
    await refine(ps, { feather_px: 1, fill_holes: true });
    expect(ps.target).toBe('pixels');
    expect(ps.channels).toEqual([]);
  });

  it('works on the whole mask and restores the selection of the user', async () => {
    const ps = fakeCutout({ ...masked, activeSelection: true });
    await refine(ps, { edge_shift_px: -2 });
    expect(ps.active.mask?.ops).toEqual(['Mnm 2']);
    expect(ps.selection).toBe('user');
    expect(ps.channels).toEqual([]);
  });

  it('refines a hidden layer and hides it again', async () => {
    const ps = fakeCutout({ layer: { visible: false, mask: { from: 'hand', ops: [] } } });
    await refine(ps, { feather_px: 2 });
    expect(ps.active.mask?.ops).toEqual(['GsnB 2']);
    expect(ps.active.visible).toBe(false);
  });

  it('says so when there is no hole to fill', async () => {
    const ps = fakeCutout({ ...masked, noHoles: true });
    const body = await refine(ps, { fill_holes: true });
    expect(body.details.holes_filled).toBe(false);
    expect(body.details.warnings).toHaveLength(1);
    expect(ps.active.mask?.ops).toEqual([]);
  });

  it('fills holes in the mask of a group', async () => {
    const ps = fakeCutout({ layer: { typename: 'LayerSet', mask: { from: 'hand', ops: [] } } });
    expect(await refine(ps, { fill_holes: true })).toMatchObject({ ok: true });
    expect(ps.active.mask?.ops).toEqual(['fill holes expand 2', 'fill half-hidden holes']);
  });

  it('refines a layer in a hidden group and hides the group again', async () => {
    const ps = fakeCutout({ ...masked, hiddenGroup: true });
    expect(await refine(ps, { feather_px: 2 })).toMatchObject({ ok: true });
    expect(ps.group.visible).toBe(false);
  });

  it('refines a locked layer and locks it again', async () => {
    const ps = fakeCutout({ layer: { locked: true, mask: { from: 'hand', ops: [] } } });
    expect(await refine(ps, { edge_shift_px: -2 })).toMatchObject({ ok: true });
    expect(ps.active.mask?.ops).toEqual(['Mnm 2']);
    expect(ps.active.allLocked).toBe(true);
  });

  it('points to background removal when the layer has no mask', async () => {
    for (const background of [false, true]) {
      const ps = fakeCutout({ layer: { background } });
      expect(await refine(ps, { feather_px: 2 })).toMatchObject({
        ok: false,
        code: 'no_layer_mask',
        suggested_next_tool: 'photoshop_recipe_remove_background',
      });
    }
  });

  it('rejects a call that would change nothing', async () => {
    const ps = fakeCutout(masked);
    expect(await refine(ps, {})).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(ps.log).toEqual([]);
  });

  it('reports an unknown layer name', async () => {
    const ps = fakeCutout(masked);
    expect(await refine(ps, { feather_px: 1, layer_name: "Ali's" })).toMatchObject({
      ok: false,
      code: 'layer_not_found',
    });
  });
});
