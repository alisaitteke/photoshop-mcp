import { describe, expect, it } from 'vitest';
import { bindRemoveBackground } from '../src/tools/recipes/remove-background.js';
import { fakeCutout } from './helpers/fake-cutout.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

type Fake = ReturnType<typeof fakeCutout>;

async function cut(ps: Fake, args: Record<string, unknown> = {}) {
  return parseToolResult(await bindRemoveBackground(ps.connection).handler(args));
}

const names = (ps: Fake) => ps.layers.map((layer) => layer.name + (layer.visible ? '' : ' (hidden)'));

describe('background removal edge options', () => {
  it('leaves the native mask as it is by default', async () => {
    const ps = fakeCutout();
    const body = await cut(ps);
    expect(body).toMatchObject({ ok: true, details: { method: 'remove_background', feather_px: 0 } });
    expect(ps.active.mask).toEqual({ from: 'native', ops: [] });
    expect(body.details.warnings).toBeUndefined();
    expect(ps.log).toEqual(['removeBackground']);
  });

  it('applies the feather on the native path', async () => {
    const ps = fakeCutout();
    const body = await cut(ps, { feather_px: 3 });
    expect(ps.active.mask?.ops).toEqual(['GsnB 3']);
    expect(body.details.feather_px).toBe(3);
  });

  it('applies the feather once on the Select Subject path', async () => {
    const ps = fakeCutout({ noNative: true, corners: [[0, 0, 0], [90, 9, 9], [9, 90, 9], [9, 9, 90]] });
    const body = await cut(ps, { feather_px: 3 });
    expect(body.details.method).toBe('select_subject');
    expect(ps.active.mask).toEqual({ from: 'subject', ops: ['GsnB 3'] });
  });

  it('moves the edge before it softens it', async () => {
    const ps = fakeCutout();
    await cut(ps, { edge_shift_px: -1, feather_px: 2 });
    expect(ps.active.mask?.ops).toEqual(['Mnm 1', 'GsnB 2']);
  });

  it('brings back enclosed areas that the native cutout removed', async () => {
    const ps = fakeCutout();
    await cut(ps, { enclosed_areas: 'keep' });
    expect(ps.active.mask?.ops).toEqual(['fill holes expand 2', 'fill half-hidden holes']);
  });

  it('does not warn when there is nothing enclosed to keep', async () => {
    const ps = fakeCutout({ noHoles: true });
    const body = await cut(ps, { enclosed_areas: 'keep' });
    expect(body.details.warnings).toBeUndefined();
  });

  it('says that enclosed areas were left to Photoshop when it cannot remove them', async () => {
    const ps = fakeCutout();
    const body = await cut(ps, { enclosed_areas: 'remove' });
    expect(body.details.warnings).toEqual([expect.stringContaining('uniform_background')]);
  });

  it('keeps enclosed areas when it selects a plain background itself', async () => {
    const ps = fakeCutout();
    const body = await cut(ps, { method: 'uniform_background' });
    expect(body.details.method).toBe('uniform_background');
    expect(ps.active.mask?.from).toBe(
      'not(connected 5,5+connected 395,5+connected 5,395+connected 395,395)'
    );
    expect(ps.log).not.toContain('ClrR');
    expect(ps.log).not.toContain('removeBackground');
  });

  it('removes enclosed areas of the background colour on request', async () => {
    const ps = fakeCutout();
    const body = await cut(ps, { method: 'uniform_background', enclosed_areas: 'remove' });
    expect(body.details.method).toBe('color_range_fallback');
    expect(ps.active.mask?.from).toBe('not(color range)');
  });

  it('keeps enclosed areas in the plain background fallback', async () => {
    const ps = fakeCutout({ noNative: true });
    const body = await cut(ps);
    expect(body.details.method).toBe('uniform_background');
    expect(ps.log).not.toContain('ClrR');
  });

  it('selects from the corners of a layer that is smaller than the canvas', async () => {
    const ps = fakeCutout({ layer: { bounds: [100, 50, 300, 500] } });
    await cut(ps, { method: 'uniform_background' });
    expect(ps.active.mask?.from).toBe(
      'not(connected 105,55+connected 295,55+connected 105,395+connected 295,395)'
    );
  });

  it('looks at the layer alone, without its old mask, and restores the other layers', async () => {
    const ps = fakeCutout({
      layer: { mask: { from: 'hand', ops: [] } },
      above: ['Title'],
      below: ['Wall'],
    });
    const body = await cut(ps, { method: 'uniform_background' });
    expect(body).toMatchObject({ ok: true, details: { method: 'uniform_background' } });
    expect(names(ps)).toEqual(['Title', 'photo', 'Wall']);
  });

  it('puts the old mask back when the background is not plain', async () => {
    const ps = fakeCutout({
      layer: { mask: { from: 'hand', ops: [] } },
      above: ['Title'],
      corners: [[255, 255, 255], [20, 20, 20], [255, 255, 255], [255, 255, 255]],
    });
    expect(await cut(ps, { method: 'uniform_background' })).toMatchObject({ ok: false });
    expect(ps.active.mask).toMatchObject({ from: 'hand', enabled: true });
    expect(names(ps)).toEqual(['Title', 'photo']);
  });

  it('mentions undo when the old mask is gone and no new one could be made', async () => {
    const ps = fakeCutout({ layer: { mask: { from: 'hand', ops: [] } }, failing: ['make'] });
    const body = await cut(ps, { method: 'uniform_background' });
    expect(body.ok).toBe(false);
    expect(body.message).toContain('One undo');
  });

  it('cuts a locked layer with every option and locks it again', async () => {
    const ps = fakeCutout({ layer: { locked: true } });
    const body = await cut(ps, {
      edge_shift_px: -1,
      enclosed_areas: 'keep',
      defringe_px: 2,
      keep_shadow: true,
    });
    expect(body).toMatchObject({ ok: true, details: { defringe_px: 2, shadow: 'created' } });
    expect(body.details.warnings).toBeUndefined();
    expect(names(ps)).toEqual(['photo (clean edge)', 'photo (hidden)', 'Shadow']);
    expect(ps.active.name).toBe('photo (clean edge)');
    expect(ps.layers.map((layer) => layer.allLocked)).toEqual([false, true, false]);
    expect(ps.channels).toEqual([]);
  });

  it('accepts a plain coloured background', async () => {
    const red: [number, number, number] = [200, 30, 30];
    const ps = fakeCutout({ corners: [red, red, red, red] });
    expect(await cut(ps, { method: 'uniform_background' })).toMatchObject({ ok: true });
  });

  it('refuses a background that is not plain and changes nothing', async () => {
    const ps = fakeCutout({ corners: [[255, 255, 255], [20, 20, 20], [255, 255, 255], [255, 255, 255]] });
    expect(await cut(ps, { method: 'uniform_background' })).toMatchObject({
      ok: false,
      code: 'background_not_uniform',
      suggested_next_tool: 'photoshop_recipe_remove_background',
    });
    expect(names(ps)).toEqual(['Background']);
    expect(ps.active.isBackgroundLayer).toBe(true);
    expect(ps.log).toEqual([]);
    expect(ps.channels).toEqual([]);
  });

  it('says that an existing mask was replaced', async () => {
    for (const args of [{}, { method: 'uniform_background' }]) {
      const ps = fakeCutout({ layer: { mask: { from: 'hand', ops: [] } } });
      const body = await cut(ps, args);
      expect(body.ok).toBe(true);
      expect(ps.active.mask?.from).not.toBe('hand');
      expect(body.details.warnings).toEqual([expect.stringContaining('already had a mask')]);
    }
  });

  it('keeps the cutout when an edge step fails, and says so', async () => {
    const ps = fakeCutout({ failing: ['GsnB'] });
    const body = await cut(ps, { feather_px: 4 });
    expect(body).toMatchObject({ ok: true, details: { feather_px: 0 } });
    expect(ps.active.mask?.from).toBe('native');
    expect(body.details.warnings).toHaveLength(1);
  });

  it('rejects unknown option values', async () => {
    const ps = fakeCutout();
    expect(await cut(ps, { enclosed_areas: 'maybe' })).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(await cut(ps, { method: 'magic' })).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(ps.log).toEqual([]);
  });
});

describe('background removal fringe cleanup', () => {
  it('cleans a copy and keeps the masked original hidden below it', async () => {
    const ps = fakeCutout({ layer: {} });
    const body = await cut(ps, { defringe_px: 2 });
    expect(names(ps)).toEqual(['photo (clean edge)', 'photo (hidden)']);
    expect(ps.layers[0]).toMatchObject({ defringed: 2, mask: null });
    expect(ps.layers[1].mask?.from).toBe('native');
    expect(ps.active).toBe(ps.layers[0]);
    expect(body.details).toMatchObject({ defringe_px: 2, layer_name: 'photo (clean edge)' });
  });

  it('rasterizes the copy of a Smart Object, not the original', async () => {
    const ps = fakeCutout({ layer: { kind: 'LayerKind.SMARTOBJECT' } });
    await cut(ps, { defringe_px: 1 });
    expect(ps.layers.map((layer) => layer.kind)).toEqual(['LayerKind.NORMAL', 'LayerKind.SMARTOBJECT']);
  });

  it('drops the copy and shows the original when the cleanup fails', async () => {
    const ps = fakeCutout({ layer: {}, failing: ['Dfrg'] });
    const body = await cut(ps, { defringe_px: 2 });
    expect(names(ps)).toEqual(['photo']);
    expect(ps.active).toBe(ps.layers[0]);
    expect(body).toMatchObject({ ok: true, details: { defringe_px: 0, layer_name: 'photo' } });
    expect(body.details.warnings).toHaveLength(1);
  });
});

describe('background removal shadow', () => {
  it('puts the shadow below the subject, without the subject in it', async () => {
    const ps = fakeCutout({ layer: {} });
    const body = await cut(ps, { keep_shadow: true });
    expect(names(ps)).toEqual(['photo', 'Shadow']);
    expect(ps.layers[1].mask?.from).toBe(
      'not(luminance of photo)|levels 18-255|fill mask expand 1|Mxm 2 in mask expand 1'
    );
    expect(ps.active).toBe(ps.layers[0]);
    expect(ps.channels).toEqual([]);
    expect(body.details.shadow).toBe('created');
  });

  it('measures the shadow on the layer alone, without its old mask', async () => {
    const ps = fakeCutout({
      layer: { mask: { from: 'hand', ops: [] } },
      above: ['Title'],
      below: ['Wall'],
    });
    const body = await cut(ps, { keep_shadow: true });
    expect(body.details.shadow).toBe('created');
    expect(names(ps)).toEqual(['Title', 'photo', 'Shadow', 'Wall']);
    expect(ps.layers[2].mask?.from).toContain('not(luminance of photo)');
  });

  it('does not add a shadow that is still part of the cutout', async () => {
    const ps = fakeCutout({ layer: {} });
    const body = await cut(ps, { keep_shadow: true, method: 'uniform_background' });
    expect(names(ps)).toEqual(['photo']);
    expect(body.details.shadow).toBe('skipped');
    expect(body.details.warnings).toEqual([expect.stringContaining('part of the cutout')]);
    expect(ps.channels).toEqual([]);
  });

  it('takes the subject out of the shadow before a tighter edge can uncover it', async () => {
    const ps = fakeCutout({ layer: {} });
    await cut(ps, { keep_shadow: true, edge_shift_px: -3, feather_px: 1 });
    expect(ps.layers[0].mask?.ops).toEqual(['Mnm 3', 'GsnB 1']);
    expect(ps.layers[1].mask?.from).toContain('|fill mask expand 1|Mxm 6 in mask expand 1');
  });

  it('measures the shadow against a grey background', async () => {
    const grey: [number, number, number] = [215, 215, 215];
    const ps = fakeCutout({ layer: {}, corners: [grey, grey, grey, grey] });
    await cut(ps, { keep_shadow: true });
    expect(ps.layers[1].mask?.from).toContain('levels 58-255');
  });

  it('keeps the order subject copy, original, shadow with a fringe cleanup', async () => {
    const ps = fakeCutout({ layer: {} });
    await cut(ps, { keep_shadow: true, defringe_px: 1 });
    expect(names(ps)).toEqual(['photo (clean edge)', 'photo (hidden)', 'Shadow']);
  });

  it('skips the shadow and still cuts when the background is busy, dark or not RGB', async () => {
    const dark: [number, number, number] = [20, 20, 20];
    for (const options of [
      { corners: [[255, 255, 255], [120, 120, 120], [255, 255, 255], [255, 255, 255]] },
      { corners: [dark, dark, dark, dark] },
      { mode: 'DocumentMode.CMYK' },
    ] as Array<Parameters<typeof fakeCutout>[0]>) {
      const ps = fakeCutout({ layer: {}, ...options });
      const body = await cut(ps, { keep_shadow: true });
      expect(names(ps)).toEqual(['photo']);
      expect(ps.active.mask?.from).toBe('native');
      expect(body.details.shadow).toBe('skipped');
      expect(body.details.warnings).toHaveLength(1);
    }
  });
});
