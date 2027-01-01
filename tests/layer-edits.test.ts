import { describe, expect, it } from 'vitest';
import { createColorAdjustmentTools } from '../src/tools/color-adjustment-tools.js';
import { createFilterTools } from '../src/tools/filter-tools.js';
import { createLayerOrderingTools } from '../src/tools/layer-ordering-tools.js';
import { createLayerTools } from '../src/tools/layer-tools.js';
import { createLayerTransformTools } from '../src/tools/layer-transform-tools.js';
import { createStyleTools } from '../src/tools/style-tools.js';
import { createTextTools } from '../src/tools/text-tools.js';
import { startsRightToLeft } from '../src/tools/text-style-options.js';
import { fakeActions, type FakeActionsOptions } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

function setup(options: FakeActionsOptions = {}) {
  const ps = fakeActions({
    ...options,
    onAction: (event, desc, fake) => {
      if (event === 'make' && desc.using?._obj) fake.addLayer({ name: 'Gradient 1' });
      if (event === 'newPlacedLayer') fake.active.kind = 'LayerKind.SMARTOBJECT';
      options.onAction?.(event, desc, fake);
    },
  });
  const tools = [
    createColorAdjustmentTools,
    createFilterTools,
    createLayerOrderingTools,
    createLayerTools,
    createLayerTransformTools,
    createStyleTools,
    createTextTools,
  ].flatMap((create) => create(ps.connection));
  const text = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.find(({ tool }) => tool.name === name)!.handler(args);
    return (result.content as Array<{ text: string }>)[0].text;
  };
  const run = async (name: string, args: Record<string, unknown>) =>
    parseToolResult({ content: [{ type: 'text', text: await text(name, args) }] });
  return { ps, run, text };
}

describe('photoshop_move_layer_to_bottom', () => {
  it('moves below the last regular layer', async () => {
    const { ps, text } = setup({ layers: [{ name: 'C' }, { name: 'B' }, { name: 'A' }] });
    await text('photoshop_move_layer_to_bottom', {});
    expect(ps.layers.map((layer) => layer.name)).toEqual(['B', 'A', 'C']);
  });

  it('stops just above the Background layer', async () => {
    const { ps, text } = setup({
      layers: [{ name: 'C' }, { name: 'B' }, { name: 'A', background: true }],
    });
    await text('photoshop_move_layer_to_bottom', {});
    expect(ps.layers.map((layer) => layer.name)).toEqual(['B', 'C', 'A']);
  });

  it('leaves an active bottom layer in place', async () => {
    const { ps, text } = setup({ layers: [{ name: 'B' }, { name: 'A' }], active: 1 });
    expect(await text('photoshop_move_layer_to_bottom', {})).toContain('Layer moved to bottom');
    expect(ps.layers.map((layer) => layer.name)).toEqual(['B', 'A']);
  });
});

describe('photoshop_flip_layer', () => {
  it('flips the whole layer and gives the selection back', async () => {
    let during: string | null = 'not run';
    const { ps, run } = setup({
      selection: true,
      onAction: (event, _desc, fake) => {
        if (event === 'flip') during = fake.selection;
      },
    });
    expect(await run('photoshop_flip_layer', { axis: 'vertical' })).toMatchObject({ ok: true });
    expect(ps.last('flip').axis).toBe('vertical');
    expect(during).toBeNull();
    expect(ps.selection).toBe('user');
    expect(ps.channels).toEqual([]);
  });

  it('sets a faint selection aside too', async () => {
    let during: string | null = 'not run';
    const { run } = setup({
      selection: 'faint',
      onAction: (event, _desc, fake) => {
        if (event === 'flip') during = fake.selection;
      },
    });
    await run('photoshop_flip_layer', { axis: 'vertical' });
    expect(during).toBeNull();
  });

  it('works on a hidden Background layer', async () => {
    const { run } = setup({ layers: [{ name: 'Background', background: true, visible: false }] });
    expect(await run('photoshop_flip_layer', { axis: 'vertical' })).toMatchObject({ ok: true });
  });

  it('answers for a layer with control characters in its name', async () => {
    const { run } = setup({ layers: [{ name: 'SUMMER\x03SALE\u2028' }] });
    const body = await run('photoshop_flip_layer', { axis: 'vertical' });
    expect(body.details.layer_name).toBe('SUMMER\x03SALE\u2028');
  });

  it('unlocks a Background layer first', async () => {
    const { ps, run } = setup({ layers: [{ name: 'Background', background: true }] });
    const body = await run('photoshop_flip_layer', { axis: 'horizontal' });
    expect(body.details.unlocked_background).toBe(true);
    expect(ps.active.isBackgroundLayer).toBe(false);
  });

  it('needs an axis', async () => {
    const { run } = setup();
    expect(await run('photoshop_flip_layer', {})).toMatchObject({ code: 'invalid_arguments' });
  });
});

describe('photoshop_reduce_noise', () => {
  it('sends the settings to the filter', async () => {
    const { ps, run } = setup();
    await run('photoshop_reduce_noise', { strength: 9, color_noise: 10, remove_jpeg_artifacts: true });
    expect(ps.last('denoise')).toMatchObject({
      colorNoise: 10,
      sharpen: 25,
      removeJPEGArtifact: true,
      channelDenoise: [{ amount: 9, edgeFidelity: 60 }],
    });
  });

  it('refuses groups and text', async () => {
    for (const layer of [{ typename: 'LayerSet' }, { kind: 'LayerKind.TEXT' }]) {
      const { ps, run } = setup({ layers: [layer] });
      expect(await run('photoshop_reduce_noise', {})).toMatchObject({ code: 'unsupported_layer_kind' });
      expect(ps.actions).toEqual([]);
    }
  });
});

describe('gradients', () => {
  const stops = (ps: ReturnType<typeof fakeActions>) =>
    ps
      .last('make')
      .using.type.gradient.colors.map(({ location, color }: any) => [location, color.red, color.blue]);

  it('spreads custom gradient map colours evenly and honours positions', async () => {
    const { ps, run } = setup();
    const colors = [
      { red: 1, green: 0, blue: 9 },
      { red: 2, green: 0, blue: 8, position: 25 },
      { red: 3, green: 0, blue: 7 },
    ];
    await run('photoshop_apply_gradient_map', { colors });
    expect(stops(ps)).toEqual([[0, 1, 9], [1024, 2, 8], [4096, 3, 7]]);
  });

  it('stays black to white without colours', async () => {
    const { ps, run } = setup();
    await run('photoshop_apply_gradient_map', { reverse: true });
    expect(stops(ps)).toEqual([[0, 0, 0], [4096, 255, 255]]);
    expect(ps.last('make').using.type.reverse).toBe(true);
  });

  it('rejects unusable colours', async () => {
    const { ps, run } = setup();
    const body = await run('photoshop_apply_gradient_map', { colors: [{ red: 1, green: 1, blue: 1 }, { red: 1 }] });
    expect(body.message).toContain('colors[1].green');
    expect(ps.actions).toEqual([]);
  });

  it('does not let a selected path cut the new layer', async () => {
    const { ps, run } = setup();
    ps.addPath('logo', 'PathKind.NORMALPATH');
    await run('photoshop_apply_gradient_map', {});
    expect(ps.calls).toEqual(['deselect path logo']);
  });

  it('adds an editable gradient layer instead of painting', async () => {
    const { ps, text } = setup();
    const from = { fromRed: 255, fromGreen: 0, fromBlue: 0, toRed: 0, toGreen: 0, toBlue: 255 };
    const answer = await text('photoshop_fill_gradient', { ...from, direction: 'top_to_bottom', editable: true });
    expect(answer).toContain('Editable gradient layer "Gradient 1"');
    expect(ps.actions).toHaveLength(1);
    expect(ps.last('make').using.type).toMatchObject({ _obj: 'gradientLayer', angle: -90, type: 'linear' });
    expect(stops(ps)).toEqual([[0, 255, 0], [4096, 0, 255]]);
  });
});

describe('reading direction', () => {
  const paragraphs = [
    { from: 0, to: 6, paragraphStyle: { align: 'center', directionType: 'dirLeftToRight' } },
    { from: 6, to: 9, paragraphStyle: { align: 'left', directionType: 'dirLeftToRight' } },
  ];
  const textLayer = { kind: 'LayerKind.TEXT', textItem: {}, props: { textKey: { paragraphStyleRange: paragraphs } } };

  it('looks at the first letter', () => {
    expect(['مرحبا abc', '123 שלום'].map(startsRightToLeft)).toEqual([true, true]);
    expect(['abc مرحبا', '123', '日本'].map(startsRightToLeft)).toEqual([false, false, false]);
  });

  it('changes every paragraph and keeps its other settings', async () => {
    const { ps, run } = setup({ layers: [textLayer] });
    expect(await run('photoshop_set_text_style', { direction: 'rtl' })).toMatchObject({ ok: true });
    expect(ps.last('set').to.paragraphStyleRange).toMatchObject([
      { from: 0, to: 6, paragraphStyle: { align: 'center', directionType: 'dirRightToLeft' } },
      { from: 6, to: 9, paragraphStyle: { align: 'left', directionType: 'dirRightToLeft' } },
    ]);
  });

  it('rejects an unknown direction', async () => {
    const { run } = setup({ layers: [textLayer] });
    expect(await run('photoshop_set_text_style', { direction: 'up' })).toMatchObject({
      code: 'invalid_arguments',
    });
  });
});

describe('photoshop_add_reflection', () => {
  const bottle = { name: 'bottle', bounds: [100, 40, 200, 160] as [number, number, number, number] };

  it('mirrors a copy around the bottom edge and leaves the object active', async () => {
    const { ps, run } = setup({ layers: [bottle] });
    const body = await run('photoshop_add_reflection', { gap_px: 10 });
    expect(body).toMatchObject({ ok: true, details: { reflection_layer: 'bottle reflection' } });
    expect(ps.layers.map((layer) => layer.name)).toEqual(['bottle', 'bottle reflection']);
    expect(ps.layers[1].box).toEqual([100, 170, 200, 290]);
    expect(ps.layers[1].opacity).toBe(40);
    expect(ps.active.name).toBe('bottle');
    expect(body.details).not.toHaveProperty('warnings');
  });

  it('measures the object without its drop shadow', async () => {
    const { ps, run } = setup({ layers: [{ ...bottle, shadow: 40 }] });
    await run('photoshop_add_reflection', {});
    expect(ps.layers[1].box.slice(1)).toEqual([160, 200, 280]);
  });

  it('hides the reflection of a hidden object and says so', async () => {
    const { ps, run } = setup({ layers: [{ name: 'photo' }, { ...bottle, visible: false }] });
    const body = await run('photoshop_add_reflection', { layer_name: 'bottle' });
    expect(ps.layers.map((layer) => layer.visible)).toEqual([true, false, false]);
    expect(body.details.warnings[0]).toContain('hidden');
  });

  it('says when the canvas is too short', async () => {
    const { run } = setup({ layers: [{ ...bottle, bounds: [100, 100, 200, 280] }] });
    const body = await run('photoshop_add_reflection', { length_pct: 50 });
    expect(body.details.warnings[0]).toContain('70 px');
  });

  it('refuses the Background layer', async () => {
    const { ps, run } = setup({ layers: [{ name: 'Background', background: true }] });
    expect(await run('photoshop_add_reflection', {})).toMatchObject({ code: 'background_layer' });
    expect(ps.layers).toHaveLength(1);
  });
});
