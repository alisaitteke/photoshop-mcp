import { describe, expect, it } from 'vitest';
import { createBrushTools } from '../src/tools/brush-tools.js';
import { fakeActions, type FakeActionsOptions } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

const line = { points: [{ x: 10, y: 10 }, { x: 50, y: 10 }] };
const RED = { red: 255, green: 0, blue: 0 };

function setup(options: FakeActionsOptions = {}) {
  const colors: unknown[] = [];
  const ps = fakeActions({
    ...options,
    onAction: (event, desc, fake) => {
      if (event === 'stroke') {
        colors.push({ ...fake.app.foregroundColor.rgb });
        fake.active.box = [5, 5, 55, 15];
      }
      options.onAction?.(event, desc, fake);
    },
  });
  const draw = async (args: Record<string, unknown>) =>
    parseToolResult(await createBrushTools(ps.connection)[0].handler(args));
  const brushes = () =>
    ps.actions.filter(({ desc }) => desc.to?.brush?._obj === 'computedBrush').map(({ desc }) => desc.to);
  const paths = () => ps.actions.filter(({ desc }) => desc.to?._obj === 'pathClass').map(({ desc }) => desc.to);
  return { ps, draw, colors, brushes, paths };
}

describe('photoshop_draw_strokes', () => {
  it('draws on a new layer with a plain round brush', async () => {
    const { ps, draw, brushes } = setup();
    const body = await draw({ strokes: [line], size: 12, hardness: 0, layer_name: 'ink' });
    expect(body).toMatchObject({ ok: true, details: { layer_name: 'ink', strokes: 1, bounds: { width: 50 } } });
    expect(ps.layers.map((layer) => layer.name)).toEqual(['ink', 'photo']);
    expect(brushes()).toMatchObject([
      { brush: { diameter: 12, hardness: 0 }, opacity: 100, flow: 100, useScatter: false },
    ]);
  });

  it('gives back the brush, tool, colour and selection of the user', async () => {
    const { ps, draw } = setup({ selection: true });
    ps.app.currentTool = 'eraserTool';
    await draw({ strokes: [line], color: RED });
    expect(ps.actions[ps.actions.length - 1].desc.to.brush).toBe('user brush');
    expect(ps.app).toMatchObject({ currentTool: 'eraserTool', foregroundColor: 'user colour' });
    expect(ps.selection).toBe('user');
    expect(ps.pathItems).toEqual([]);
  });

  it('gives them back when Photoshop fails halfway', async () => {
    const { ps, draw } = setup({
      onAction: (event) => {
        if (event === 'stroke') throw new Error('The command "Stroke" is not currently available.');
      },
    });
    ps.app.currentTool = 'eraserTool';
    expect(await draw({ strokes: [line] })).toMatchObject({ ok: false });
    expect(ps.layers.map((layer) => layer.name)).toEqual(['photo']);
    expect(ps.app).toMatchObject({ currentTool: 'eraserTool', foregroundColor: 'user colour' });
    expect(ps.pathItems).toEqual([]);
  });

  it('says when the drawing lands in a hidden group', async () => {
    const { ps, draw } = setup();
    ps.active.parent = { typename: 'LayerSet', name: 'sketches', visible: false, parent: ps.doc };
    const body = await draw({ strokes: [line] });
    expect(body.details.warnings).toEqual([expect.stringContaining('hidden group "sketches"')]);
  });

  it('draws neighbouring strokes of one brush as one path', async () => {
    const { draw, paths, colors } = setup();
    await draw({ strokes: [line, line, { ...line, color: RED }, line] });
    expect(paths().map((path) => path.pathComponents[0].subpathListKey.length)).toEqual([2, 1, 1]);
    expect(colors).toMatchObject([{ red: 0 }, { red: 255 }, { red: 0 }]);
  });

  it('curves by default and draws straight segments on request', async () => {
    const { draw, paths } = setup();
    const strokes = [{ points: [{ x: 0, y: 0 }, { x: 30, y: 30 }, { x: 60, y: 0 }] }];
    await draw({ strokes });
    await draw({ strokes, smooth: false });
    const middle = paths().map((path) => path.pathComponents[0].subpathListKey[0].points[1].forward.horizontal);
    expect(middle).toEqual([40, 30]);
  });

  it('keeps the work path of the user', async () => {
    const { ps, draw } = setup();
    ps.addPath('Work Path', 'PathKind.WORKPATH');
    const body = await draw({ strokes: [line] });
    expect(ps.pathItems.map((item) => item.name)).toEqual(['Work Path (kept)']);
    expect(body.details.warnings).toHaveLength(1);
  });

  it.each([
    [{ strokes: [] }, 'at least one'],
    [{ strokes: [{ points: [{ x: 1, y: 1 }] }] }, 'strokes[0].points'],
    [{ strokes: [line, { points: [{ x: 1, y: 1 }, { x: 'a', y: 1 }] }] }, 'strokes[1].points[1]'],
    [{ strokes: [line], size: 0 }, 'size'],
    [{ strokes: [{ ...line, color: { red: 1 } }] }, 'strokes[0].color'],
  ])('rejects %j without touching Photoshop', async (args, message) => {
    const { ps, draw } = setup();
    const body = await draw(args);
    expect(body).toMatchObject({ code: 'invalid_arguments' });
    expect(body.message).toContain(message);
    expect(ps.actions).toEqual([]);
  });
});
