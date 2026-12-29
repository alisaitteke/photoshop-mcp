import { describe, expect, it } from 'vitest';
import { createTextTools } from '../src/tools/text-tools.js';
import { fakeActions, type FakeActionsLayer, type Plain } from './helpers/fake-actions.js';
import { parseToolResult } from './helpers/fake-photoshop.js';

const parent = {
  fontPostScriptName: 'Default-Regular',
  fontName: 'Default',
  fontStyleName: 'Regular',
  size: 12,
  autoLeading: true,
  tracking: 0,
  color: { _obj: 'RGBColor', red: 0, grain: 0, blue: 0 },
};

function textLayer(id: number, name: string, text: string, key: Plain = {}): FakeActionsLayer {
  return {
    name,
    kind: 'LayerKind.TEXT',
    props: {
      layerID: id * 10,
      layerKind: 3,
      name,
      visible: id !== 1,
      textKey: {
        textKey: text,
        textShape: [{ char: 'paint' }],
        paragraphStyleRange: [{ paragraphStyle: { align: 'center', directionType: 'dirLeftToRight' } }],
        textStyleRange: [{ from: 0, to: text.length + 1, textStyle: { baseParentStyle: parent } }],
        ...key,
      },
    },
  };
}

function setup(...layers: FakeActionsLayer[]) {
  const ps = fakeActions({ layers, docProps: { numberOfLayers: layers.length } });
  const read = async (args: Record<string, unknown> = {}) => {
    const tool = createTextTools(ps.connection).find(
      (definition) => definition.tool.name === 'photoshop_get_text_layers'
    )!;
    return parseToolResult(await tool.handler(args));
  };
  return { ps, read };
}

describe('photoshop_get_text_layers', () => {
  it('reads each style and falls back to the defaults of the layer', async () => {
    const heading = {
      fontPostScriptName: 'Inter-Bold',
      fontName: 'Inter',
      fontStyleName: 'Bold',
      size: 24,
      autoLeading: false,
      leading: 30,
      tracking: 20,
      color: { _obj: 'RGBColor', red: 255, grain: 128, blue: 9 },
      baseParentStyle: parent,
    };
    const { read } = setup(
      textLayer(1, 'title', 'Big small', {
        textStyleRange: [
          { from: 0, to: 3, textStyle: heading },
          { from: 3, to: 10, textStyle: { baseParentStyle: parent } },
        ],
      })
    );
    const { details } = await read();
    expect(details.layers[0]).toMatchObject({ id: 10, name: 'title', visible: false, alignment: 'center', kind: 'point' });
    // 300 ppi document: 24 pt is 100 px.
    expect(details.layers[0].styles).toEqual([
      {
        from: 0,
        to: 3,
        font: 'Inter-Bold',
        family: 'Inter',
        style: 'Bold',
        size_pt: 24,
        size_px: 100,
        line_height_px: 125,
        auto_leading: false,
        tracking: 20,
        color: '#ff8009',
      },
      expect.objectContaining({ from: 3, to: 9, font: 'Default-Regular', size_pt: 12, size_px: 50, line_height_px: 60 }),
    ]);
  });

  it('includes free transform scaling and joins equal styles', async () => {
    const textStyle = { baseParentStyle: parent };
    const { read } = setup(
      textLayer(1, 'scaled', 'one two', {
        transform: { xx: 2, xy: 0, yx: 0, yy: 2 },
        textStyleRange: [
          { from: 0, to: 4, textStyle },
          { from: 4, to: 8, textStyle },
        ],
      })
    );
    const { styles } = (await read()).details.layers[0];
    expect(styles).toHaveLength(1);
    expect(styles[0]).toMatchObject({ from: 0, to: 7, size_pt: 24 });
  });

  it('gives line ends as line feeds and keeps the positions', async () => {
    const { read } = setup(textLayer(1, 'lines', 'one\x03two\rthree'));
    const [layer] = (await read()).details.layers;
    expect(layer.text).toBe('one\ntwo\nthree');
    expect(layer.styles[0].to).toBe(13);
  });

  it('leaves out the colour of CMYK text', async () => {
    const textStyle = { ...parent, color: { _obj: 'CMYKColorClass', cyan: 1 } };
    const { read } = setup(
      textLayer(1, 'print', 'x', { textStyleRange: [{ from: 0, to: 2, textStyle }] })
    );
    expect((await read()).details.layers[0].styles[0]).not.toHaveProperty('color');
  });

  it('pages through text layers only and activates nothing', async () => {
    const pixels = { name: 'photo', props: { layerKind: 1, name: 'photo' } };
    const { ps, read } = setup(textLayer(1, 'a', 'a'), pixels, textLayer(3, 'b', 'b'));
    const first = (await read({ limit: 1 })).details;
    expect(first).toMatchObject({ total: 2, returned: 1, next_offset: 1 });
    const second = (await read({ limit: 1, offset: 1 })).details;
    expect(second).not.toHaveProperty('next_offset');
    expect([first, second].map((page) => page.layers[0].name)).toEqual(['b', 'a']);
    expect(ps.active.name).toBe('a');
    expect(ps.actions).toEqual([]);
  });

  it('keeps going when one layer cannot be read', async () => {
    const { read } = setup(textLayer(1, 'good', 'x'), textLayer(2, 'broken', 'x', { textShape: undefined }));
    const { layers } = (await read()).details;
    expect(layers[0]).toMatchObject({ name: 'broken', error: expect.any(String) });
    expect(layers[1]).toMatchObject({ name: 'good', text: 'x' });
  });

  it('fails for an unknown name', async () => {
    const { read } = setup(textLayer(1, 'a', 'a'));
    expect(await read({ layer_name: 'zzz' })).toMatchObject({ code: 'layer_not_found' });
  });
});
