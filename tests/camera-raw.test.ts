import { describe, expect, it } from 'vitest';
import { isRawFile } from '../src/lib/raw-files.js';
import { createCameraRawTools } from '../src/tools/camera-raw-tools.js';
import { fakeActions, type FakeActionsOptions } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

const FILTER = 'Adobe Camera Raw Filter';

function setup(options: FakeActionsOptions = {}) {
  const ps = fakeActions({
    ...options,
    onAction: (event, desc, fake) => {
      if (event === 'newPlacedLayer') {
        const flat = fake.active;
        const smart = fake.addLayer({ name: flat.name, kind: 'LayerKind.SMARTOBJECT' });
        fake.layers.splice(fake.layers.indexOf(flat), 1);
        smart.props = { smartObject: {} };
      }
      options.onAction?.(event, desc, fake);
    },
  });
  const run = async (args: Record<string, unknown>) =>
    parseToolResult(await createCameraRawTools(ps.connection)[0].handler(args));
  return { ps, run, events: () => ps.actions.map(({ event }) => event) };
}

describe('photoshop_camera_raw', () => {
  it('sends every setting, so nothing is left over from an earlier run', async () => {
    const { ps, run } = setup();
    const body = await run({ exposure: 1.5 });
    expect(body.details).toMatchObject({ applied: { exposure: 1.5 }, converted_to_smart_object: true });
    const { CMod, Sett, ...values } = ps.last(FILTER);
    expect([CMod, Sett]).toEqual(['Filter', 'Cst ']);
    expect(Object.keys(values)).toHaveLength(17);
    expect(values.Ex12).toBe(1.5);
    expect(Object.values(values).filter((value) => value !== 0)).toEqual([1.5]);
  });

  it('adjusts the whole layer when a selection is active and keeps the selection', async () => {
    let during: string | null = 'not run';
    const { ps, run } = setup({
      selection: true,
      onAction: (event, _desc, fake) => {
        if (event === FILTER) during = fake.selection;
      },
    });
    await run({ exposure: 1 });
    expect(during).toBeNull();
    expect(ps.selection).toBe('user');
  });

  it('does not wrap a Smart Object again', async () => {
    const { run, events } = setup({ layers: [{ name: 'photo', kind: 'LayerKind.SMARTOBJECT' }] });
    const body = await run({ dehaze: 20 });
    expect(body.details.converted_to_smart_object).toBe(false);
    expect(events()).toEqual([FILTER]);
  });

  it('replaces only its own filters, newest first', async () => {
    const filterFX = [{ filter: { _obj: FILTER } }, { filter: { _obj: 'gaussianBlur' } }, { filter: { _obj: FILTER } }];
    const { ps, run } = setup({
      layers: [{ name: 'photo', kind: 'LayerKind.SMARTOBJECT', props: { smartObject: { filterFX } } }],
    });
    const body = await run({ contrast: 10, replace: true });
    expect(body.details.replaced).toBe(2);
    expect(ps.actions.slice(0, 2).map(({ desc }) => desc.null[0])).toEqual(['filterFX.3', 'filterFX.1']);
  });

  it('puts the lock and the hidden state on the new Smart Object', async () => {
    const { ps, run } = setup({
      layers: [{ name: 'top' }, { name: 'photo', visible: false, locked: true }],
    });
    await run({ layer_name: 'photo', shadows: 10 });
    expect(ps.layers.find((layer) => layer.name === 'photo')).toMatchObject({
      kind: 'LayerKind.SMARTOBJECT',
      visible: false,
      allLocked: true,
    });
  });

  it.each([
    [{ layers: [{ typename: 'LayerSet' }] }, 'unsupported_layer_kind'],
    [{ layers: [{ kind: 'LayerKind.CURVES' }] }, 'unsupported_layer_kind'],
    [{ mode: 'DocumentMode.CMYK' }, 'unsupported_color_mode'],
    [{ mode: 'DocumentMode.LAB' }, 'unsupported_color_mode'],
  ])('refuses %j', async (options, code) => {
    const { ps, run } = setup(options as FakeActionsOptions);
    expect(await run({ exposure: 1 })).toMatchObject({ ok: false, code });
    expect(ps.actions).toEqual([]);
  });

  it.each([[{}], [{ exposure: 0, contrast: 0 }], [{ exposure: 6 }], [{ contrast: '5' }], [{ sharpening: -1 }]])(
    'rejects %j',
    async (args) => {
      const { ps, run } = setup();
      expect(await run(args)).toMatchObject({ code: 'invalid_arguments' });
      expect(ps.actions).toEqual([]);
    }
  );
});

describe('isRawFile', () => {
  it('knows camera formats in any case', () => {
    expect(['a.ARW', 'b.cr3', 'c.dng'].every(isRawFile)).toBe(true);
    expect(['a.jpg', 'b.tif', 'c.raw', 'arw'].some(isRawFile)).toBe(false);
  });
});
