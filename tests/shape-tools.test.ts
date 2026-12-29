import { describe, expect, it } from 'vitest';
import { createShapeTools } from '../src/tools/shape-tools.js';
import { fakeActions, type FakeActionsLayer, type FakeActionsOptions } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

const RED = { red: 255, green: 0, blue: 0 };

function setup(options: FakeActionsOptions = {}) {
  const ps = fakeActions({
    ...options,
    onAction: (event, _desc, fake) => {
      if (event === 'make') {
        fake.addLayer({ name: 'Rectangle 1', bounds: [10, 20, 110, 60] });
        fake.doc.selection.deselect();
      }
    },
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = createShapeTools(ps.connection).find((definition) => definition.tool.name === name)!;
    return parseToolResult(await tool.handler(args));
  };
  return {
    ps,
    create: (args: Record<string, unknown>) => call('photoshop_create_shape', args),
    style: (args: Record<string, unknown>) => call('photoshop_set_shape_style', args),
    content: () => ps.last('make')?.using,
    anchors: () =>
      ps
        .last('make')
        .using.shape.pathComponents[0].subpathListKey[0].points.map(
          (point: any) => `${point.anchor.horizontal},${point.anchor.vertical}`
        ),
  };
}

const button = { shape: 'rectangle', x: 10, y: 20, width: 100, height: 40 };

describe('photoshop_create_shape', () => {
  it('creates a live rectangle with the given corners', async () => {
    const { create, content } = setup();
    const body = await create({ ...button, corner_radius: [1, 2, 3, 4], fill: RED });
    expect(body).toMatchObject({
      ok: true,
      details: { editable: 'live_shape', bounds: { x: 10, y: 20, width: 100, height: 40 } },
    });
    expect(content().shape).toMatchObject({
      _obj: 'rectangle',
      left: 10,
      top: 20,
      right: 110,
      bottom: 60,
      topLeft: 1,
      topRight: 2,
      bottomRight: 3,
      bottomLeft: 4,
    });
    expect(content().type.color).toMatchObject({ red: 255, grain: 0, blue: 0 });
    expect(content().strokeStyle).toMatchObject({ fillEnabled: true, strokeEnabled: false });
  });

  it('limits the corner radius to half of the shorter side and says so', async () => {
    const { create, content } = setup();
    const body = await create({ ...button, corner_radius: 999 });
    expect(content().shape.topLeft).toBe(20);
    expect(body.details.warnings[0]).toContain('20 px');
  });

  it('draws an outline without fill', async () => {
    const { create, content } = setup();
    await create({ ...button, shape: 'ellipse', fill: null, stroke: { ...RED, width: 4, align: 'outside' } });
    expect(content().shape._obj).toBe('ellipse');
    expect(content().strokeStyle).toMatchObject({
      fillEnabled: false,
      strokeEnabled: true,
      strokeStyleLineWidth: 4,
      strokeStyleLineAlignment: 'strokeStyleAlignOutside',
    });
  });

  it('draws lines, arrows and polygons as closed paths', async () => {
    const { create, anchors } = setup();
    const line = { x1: 0, y1: 50, x2: 100, y2: 50 };
    const body = await create({ shape: 'line', ...line });
    expect(body.details.editable).toBe('vector_path');
    expect(anchors()).toEqual(['0,48', '100,48', '100,52', '0,52']);
    await create({ shape: 'arrow', ...line });
    expect(anchors()[3]).toBe('100,50');
    await create({ shape: 'polygon', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }] });
    expect(anchors()).toEqual(['1,2', '3,4', '5,6']);
  });

  it('passes Bézier handles of a free path', async () => {
    const { create, ps } = setup();
    await create({
      shape: 'path',
      points: [{ x: 0, y: 0, out_x: 5, out_y: 6 }, { x: 10, y: 0, in_x: 7, in_y: 8 }, { x: 5, y: 9 }],
    });
    const points = ps.last('make').using.shape.pathComponents[0].subpathListKey[0].points;
    expect(points[0].forward).toMatchObject({ horizontal: 5, vertical: 6 });
    expect(points[0].backward).toMatchObject({ horizontal: 0, vertical: 0 });
    expect(points[1].backward).toMatchObject({ horizontal: 7, vertical: 8 });
  });

  it('keeps the selection of the user', async () => {
    const { create, ps } = setup({ selection: true });
    await create(button);
    expect(ps.selection).toBe('user');
    expect(ps.channels).toEqual([]);
  });

  it('survives quotes in the layer name and applies the opacity', async () => {
    const { create, ps } = setup();
    const name = `Jim's "CTA" \\ button`;
    const body = await create({ ...button, layer_name: name, opacity: 40 });
    expect(body.details.layer_name).toBe(name);
    expect(ps.active.opacity).toBe(40);
  });

  it.each([
    [{ ...button, width: undefined }, 'width'],
    [{ ...button, height: 0 }, 'height'],
    [{ ...button, fill: null }, 'stroke'],
    [{ ...button, fill: { red: 300, green: 0, blue: 0 } }, 'fill.red'],
    [{ ...button, stroke: { ...RED } }, 'stroke.width'],
    [{ ...button, corner_radius: [1, 2] }, 'corner_radius'],
    [{ shape: 'line', x1: 1, y1: 1, x2: 1, y2: 1 }, 'same'],
    [{ shape: 'polygon', points: [{ x: 1, y: 1 }] }, '3 points'],
    [{ shape: 'path', points: [{ x: 1 }, { x: 1, y: 1 }, { x: 2, y: 2 }] }, 'points[0].y'],
    [{ shape: 'star' }, 'shape must be'],
  ])('rejects %j without touching Photoshop', async (args, message) => {
    const { create, ps } = setup();
    const body = await create(args);
    expect(body).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(body.message).toContain(message);
    expect(ps.actions).toEqual([]);
  });

  it('refuses colour modes without shape layers', async () => {
    const { create, ps } = setup({ mode: 'DocumentMode.INDEXEDCOLOR' });
    expect(await create(button)).toMatchObject({ ok: false, code: 'unsupported_color_mode' });
    expect(ps.actions).toEqual([]);
  });
});

describe('photoshop_create_shape from a selection', () => {
  it('traces the selection and keeps it', async () => {
    const { create, ps, content } = setup({ selection: true });
    expect(await create({ shape: 'selection', tolerance_px: 99 })).toMatchObject({ ok: true });
    expect(ps.calls).toContain('work path from user, tolerance 10');
    expect(content().shape).toBeUndefined();
    expect(ps.pathItems).toEqual([]);
    expect(ps.selection).toBe('user');
  });

  it('keeps the work path of the user', async () => {
    const { create, ps } = setup({ selection: true });
    ps.addPath('Work Path', 'PathKind.WORKPATH');
    ps.addPath('logo', 'PathKind.NORMALPATH');
    const body = await create({ shape: 'selection' });
    expect(ps.pathItems.map((item) => item.name)).toEqual(['Work Path (kept)', 'logo']);
    expect(body.details.warnings).toHaveLength(1);
  });

  it('needs a selection', async () => {
    const { create, ps } = setup();
    expect(await create({ shape: 'selection' })).toMatchObject({ code: 'selection_required' });
    expect(ps.actions).toEqual([]);
  });

  it('creates no layer when the outline is empty', async () => {
    const { create, ps } = setup({ selection: true, emptyOutline: true });
    expect(await create({ shape: 'selection' })).toMatchObject({ code: 'selection_required' });
    expect(ps.actions).toEqual([]);
    expect(ps.channels).toEqual([]);
  });
});

describe('photoshop_set_shape_style', () => {
  const shape = (extra: Partial<FakeActionsLayer> = {}): FakeActionsLayer => ({
    name: 'button',
    kind: 'LayerKind.SOLIDFILL',
    props: {
      hasVectorMask: true,
      AGMStrokeStyleInfo: {},
      keyOriginType: [
        { keyOriginType: 2, keyOriginShapeBBox: { left: 0, top: 0, right: 100, bottom: 40 } },
      ],
    },
    ...extra,
  });

  it('changes only what is given', async () => {
    const { style, ps } = setup({ layers: [shape()] });
    const body = await style({ fill: RED });
    expect(body.details.changed).toEqual(['fill']);
    expect(ps.actions.map(({ event, desc }) => [event, desc.to._obj])).toEqual([
      ['set', 'solidColorLayer'],
      ['set', 'shapeStyle'],
    ]);
    expect(ps.actions[1].desc.to.strokeStyle).not.toHaveProperty('strokeEnabled');
  });

  it('removes the outline for null', async () => {
    const { style, ps } = setup({ layers: [shape()] });
    await style({ stroke: null });
    expect(ps.last('set').to.strokeStyle).toMatchObject({ strokeEnabled: false });
    expect(ps.last('set').to.strokeStyle).not.toHaveProperty('fillEnabled');
  });

  it('changes and limits the corner radius', async () => {
    const { style, ps } = setup({ layers: [shape()] });
    const body = await style({ corner_radius: [5, 50, 5, 5] });
    expect(ps.last('changePathDetails').keyOriginRRectRadii).toMatchObject({ topLeft: 5, topRight: 20 });
    expect(body.details.warnings[0]).toContain('20 px');
  });

  it('works on a hidden, locked shape and puts both back', async () => {
    const { style, ps } = setup({ layers: [{ name: 'photo' }, shape({ visible: false, locked: true })] });
    expect(await style({ layer_name: 'button', fill: RED })).toMatchObject({ ok: true });
    expect(ps.layers[1]).toMatchObject({ visible: false, allLocked: true });
  });

  it('leaves a pixel layer alone', async () => {
    const { style, ps } = setup();
    expect(await style({ fill: RED })).toMatchObject({
      ok: false,
      code: 'unsupported_layer_kind',
      suggested_next_tool: 'photoshop_get_layers',
    });
    expect(ps.actions).toEqual([]);
  });

  it('changes nothing when the rectangle is no longer live', async () => {
    const { style, ps } = setup({
      layers: [shape({ props: { hasVectorMask: true, AGMStrokeStyleInfo: {}, keyOriginType: [{}] } })],
    });
    expect(await style({ corner_radius: 5, fill: RED })).toMatchObject({ code: 'not_a_live_rectangle' });
    expect(ps.actions).toEqual([]);
  });

  it('asks for something to change', async () => {
    const { style } = setup({ layers: [shape()] });
    expect(await style({})).toMatchObject({ code: 'invalid_arguments' });
  });
});
