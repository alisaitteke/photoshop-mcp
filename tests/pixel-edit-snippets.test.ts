import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ExtendScriptSnippets, MCP_LAYER_MASK_HELPERS } from '../src/api/extendscript.js';
import { createFilterTools } from '../src/tools/filter-tools.js';
import { createSelectionTools } from '../src/tools/selection-tools.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { inlineSuspendHistory } from './helpers/suspend-history.js';

type Target = 'pixels' | 'mask' | 'alpha' | 'quickmask';

interface FakeOptions {
  target?: Target;
  hasMask?: boolean;
  /** Photoshop accepts the command but records no history state. */
  dropsCommands?: boolean;
  /** The command runs, but the visible pixels stay the same. */
  noVisibleChange?: boolean;
  /** Older Photoshop builds may not expose these. */
  noHistoryId?: boolean;
}

/**
 * Models the part of Photoshop these snippets got wrong: a pixel command edits
 * whichever channel is targeted, and records a history state either way.
 */
function fakePhotoshop(options: FakeOptions = {}) {
  const state = {
    target: options.target ?? ('pixels' as Target),
    hasMask: options.hasMask ?? options.target === 'mask',
    alphaChannels: options.target === 'alpha' ? 1 : 0,
    historyId: 100,
    pixelEdits: [] as string[],
    maskEdits: [] as string[],
    otherEdits: [] as string[],
    rgbVisible: options.target !== 'alpha',
  };
  const edit = (name: string) => {
    if (options.dropsCommands) return;
    state.historyId++;
    if (state.target === 'pixels') state.pixelEdits.push(name);
    else if (state.target === 'mask') state.maskEdits.push(name);
    else state.otherEdits.push(name);
  };

  class Reference {
    parts: string[] = [];
    putEnumerated(a: string, _b: string, c: string) {
      this.parts.push(a, c);
    }
    putProperty(a: string, b: string) {
      this.parts.push(a, b);
    }
    putClass(a: string) {
      this.parts.push(a);
    }
  }
  class Descriptor {
    ref: Reference | null = null;
    putReference(_key: string, ref: Reference) {
      this.ref = ref;
    }
  }
  for (const name of ['Boolean', 'Class', 'Double', 'Enumerated', 'Integer', 'List', 'Object', 'String', 'UnitDouble']) {
    (Descriptor.prototype as unknown as Record<string, unknown>)[`put${name}`] = () => {};
  }
  class List {
    putObject() {}
  }

  const is = (part: string | undefined, ...names: string[]) => names.includes(part ?? '');
  const px = (n: number) => ({ as: () => n });
  const components = [0, 1, 2].map((n) => ({
    get histogram() {
      if (!state.rgbVisible) throw new Error('You can only get a histogram for visible channels.');
      const bins = new Array(256).fill(0);
      bins[options.noVisibleChange ? 0 : state.pixelEdits.length] = 10 + n;
      return bins;
    },
  }));
  const layer: Record<string, unknown> = {
    name: 'photo',
    kind: 'NORMAL',
    blendMode: 'BM_NORMAL',
    allLocked: false,
    isBackgroundLayer: false,
    bounds: [px(0), px(0), px(10), px(10)],
    rasterize() {},
  };
  for (const name of [
    'applyGaussianBlur', 'applyUnSharpMask', 'applyAddNoise', 'applyMotionBlur', 'applySmartBlur',
    'adjustBrightnessContrast', 'autoLevels', 'autoContrast', 'desaturate', 'invert',
  ]) {
    layer[name] = () => edit(name);
  }
  const doc = {
    activeLayer: layer,
    width: px(10),
    height: px(10),
    componentChannels: components,
    suspend() {},
    resume() {},
    get quickMaskMode() {
      return state.target === 'quickmask';
    },
    get activeChannels() {
      return components;
    },
    set activeChannels(_value: unknown) {
      state.target = 'pixels';
      state.rgbVisible = true;
    },
    channels: {
      add() {
        state.alphaChannels++;
        state.target = 'alpha';
        state.rgbVisible = false;
        return {};
      },
    },
    selection: {
      bounds: [px(0), px(0), px(5), px(5)],
      selectAll() {},
      deselect() {},
      store() {},
      fill: () => edit('fill'),
    },
    mergeVisibleLayers() {
      if (!options.dropsCommands) state.historyId++;
    },
  };

  const sandbox: Record<string, unknown> = {
    app: {
      documents: [doc],
      activeDocument: doc,
      charIDToTypeID: (s: string) => s,
      stringIDToTypeID: (s: string) => s,
    },
    ActionReference: Reference,
    ActionDescriptor: Descriptor,
    ActionList: List,
    SolidColor: function () {
      return { rgb: {} };
    },
    DialogModes: { NO: 0 },
    LayerKind: { TEXT: 'TEXT', SMARTOBJECT: 'SMART', NORMAL: 'NORMAL' },
    BlendMode: { NORMAL: 'BM_NORMAL' },
    RasterizeType: { ENTIRELAYER: 0 },
    NoiseDistribution: { UNIFORM: 0 },
    SmartBlurQuality: { MEDIUM: 0 },
    SmartBlurMode: { NORMAL: 0 },
    ChannelType: { SELECTEDAREA: 0 },
    executeActionGet(ref: Reference) {
      const [kind, second] = ref.parts;
      if (is(kind, 'Chnl', 'channel')) {
        const index = state.target === 'pixels' ? -1 : 4;
        return { hasKey: () => true, getInteger: () => index };
      }
      if (is(kind, 'HstS', 'historyState')) {
        if (options.noHistoryId) throw new Error('not available');
        return { hasKey: () => true, getInteger: () => state.historyId };
      }
      return { hasKey: () => !is(second, 'none') };
    },
    executeAction(event: string, desc: Descriptor) {
      const parts = desc?.ref?.parts ?? [];
      const namesMask = is(parts[1], 'Msk ', 'mask');
      if (event === 'getd') return { hasKey: () => state.hasMask };
      if (event === 'slct') {
        // "Ordn Trgt" reselects whatever is already targeted.
        if (namesMask) state.target = 'mask';
        return undefined;
      }
      if (is(event, 'Dlt ', 'delete')) {
        if (namesMask || state.target === 'mask') {
          if (!state.hasMask) throw new Error('The command "Delete" is not currently available.');
          state.hasMask = false;
          state.target = 'pixels';
        } else if (state.target === 'alpha') {
          state.alphaChannels--;
          state.target = 'pixels';
        } else {
          throw new Error('The command "Apply" is not currently available.');
        }
        state.historyId++;
        return undefined;
      }
      edit(event);
      return undefined;
    },
  };

  const run = (snippet: string): Record<string, unknown> =>
    runInNewContext(`(function () {${inlineSuspendHistory(snippet)}\n})()`, sandbox) as Record<string, unknown>;
  return { state, layer, run };
}

const PIXEL_SNIPPETS: Array<[string, () => string]> = [
  ['applyGaussianBlur', () => ExtendScriptSnippets.applyGaussianBlur(4)],
  ['applyUnsharpMask', () => ExtendScriptSnippets.applyUnsharpMask(100, 1, 0)],
  ['applyAddNoise', () => ExtendScriptSnippets.applyAddNoise(10, 'UNIFORM', false)],
  ['applyMotionBlur', () => ExtendScriptSnippets.applyMotionBlur(0, 5)],
  ['applyHighPass', () => ExtendScriptSnippets.applyHighPass(5)],
  ['applySmartBlur', () => ExtendScriptSnippets.applySmartBlur(5, 5, 'NORMAL', 'MEDIUM')],
  ['adjustBrightnessContrast', () => ExtendScriptSnippets.adjustBrightnessContrast(10, 10)],
  ['adjustHueSaturation', () => ExtendScriptSnippets.adjustHueSaturation(10, 10, 0)],
  ['autoLevels', () => ExtendScriptSnippets.autoLevels()],
  ['autoContrast', () => ExtendScriptSnippets.autoContrast()],
  ['desaturate', () => ExtendScriptSnippets.desaturate()],
  ['invert', () => ExtendScriptSnippets.invert()],
  ['contentAwareFill', () => ExtendScriptSnippets.contentAwareFill()],
  ['fillLayer', () => ExtendScriptSnippets.fillLayer(1, 2, 3)],
  [
    'fillLinearGradient',
    () => ExtendScriptSnippets.fillLinearGradient(0, 0, 0, 255, 255, 255, 'left_to_right'),
  ],
];

describe.each(PIXEL_SNIPPETS)('%s', (_name, snippet) => {
  it.each(['pixels', 'mask', 'alpha'] as const)('edits layer pixels when %s is targeted', (target) => {
    const ps = fakePhotoshop({ target });
    const result = ps.run(snippet());
    expect(ps.state.pixelEdits).toHaveLength(1);
    expect(ps.state.maskEdits).toEqual([]);
    expect(ps.state.otherEdits).toEqual([]);
    expect(result.visible_change).toBe(true);
  });

  it('refuses to edit the Quick Mask', () => {
    const ps = fakePhotoshop({ target: 'quickmask' });
    expect(() => ps.run(snippet())).toThrow(/Quick Mask/);
    expect(ps.state.otherEdits).toEqual([]);
  });

  it('fails or warns when Photoshop drops the command', () => {
    const ps = fakePhotoshop({ dropsCommands: true });
    let message: unknown;
    try {
      const result = ps.run(snippet());
      message = result.ok === false ? result.message : result;
    } catch (error) {
      message = (error as Error).message;
    }
    // A script that runs as one undo step cannot see its own history states.
    if (snippet().includes('suspendHistory')) expect(message).toMatchObject({ visible_change: false });
    else expect(message).toMatch(/did not run/);
  });

  it('flags an edit that left the visible pixels alone', () => {
    const ps = fakePhotoshop({ noVisibleChange: true });
    expect(ps.run(snippet()).visible_change).toBe(false);
  });

  it('still edits when the history id cannot be read', () => {
    const ps = fakePhotoshop({ noHistoryId: true });
    ps.run(snippet());
    expect(ps.state.pixelEdits).toHaveLength(1);
  });
});

describe('content-aware fill on a layer without pixels', () => {
  it.each(['SMART', 'TEXT'])('names the layer instead of failing in Photoshop (%s)', (kind) => {
    const { run, state, layer } = fakePhotoshop();
    layer.kind = kind;
    expect(run(ExtendScriptSnippets.contentAwareFill())).toMatchObject({
      ok: false,
      message: expect.stringContaining('"photo"'),
      suggested_next_tool: 'photoshop_rasterize_layer',
    });
    expect(state.pixelEdits).toEqual([]);
  });
});

describe('channel targeting', () => {
  it('saveSelection hands the target back to the layer pixels', () => {
    const ps = fakePhotoshop();
    ps.run(ExtendScriptSnippets.saveSelection('subject'));
    expect(ps.state.alphaChannels).toBe(1);
    expect(ps.state.target).toBe('pixels');
    expect(ps.state.rgbVisible).toBe(true);
  });

  it('applyGradientMask paints the mask when the pixels are targeted', () => {
    const ps = fakePhotoshop({ target: 'pixels', hasMask: true });
    ps.run(ExtendScriptSnippets.applyGradientMask());
    expect(ps.state.maskEdits).toHaveLength(1);
    expect(ps.state.pixelEdits).toEqual([]);
  });

  it.each(['pixels', 'mask', 'alpha'] as const)('deletes the mask when %s is targeted', (target) => {
    const ps = fakePhotoshop({ target, hasMask: true });
    ps.run(ExtendScriptSnippets.deleteLayerMask());
    expect(ps.state.hasMask).toBe(false);
  });

  it.each(['pixels', 'alpha'] as const)('applies the mask, not the %s channel', (target) => {
    const ps = fakePhotoshop({ target, hasMask: true });
    const channels = ps.state.alphaChannels;
    ps.run(ExtendScriptSnippets.applyLayerMask());
    expect(ps.state.hasMask).toBe(false);
    expect(ps.state.alphaChannels).toBe(channels);
  });

  it('delete and apply fail when the layer has no mask', () => {
    expect(() => fakePhotoshop().run(ExtendScriptSnippets.deleteLayerMask())).toThrow(/no layer mask/);
    expect(() => fakePhotoshop().run(ExtendScriptSnippets.applyLayerMask())).toThrow(/no layer mask/);
  });

  it('gradient recipes share the fixed mask selection', () => {
    expect(MCP_LAYER_MASK_HELPERS).not.toMatch(/'Chnl'\), cTID\('Ordn'\)/);
  });

  it('mergeVisibleLayers fails when Photoshop records no history state', () => {
    expect(fakePhotoshop().run(ExtendScriptSnippets.mergeVisibleLayers()).merged).toBe(true);
    expect(() =>
      fakePhotoshop({ dropsCommands: true }).run(ExtendScriptSnippets.mergeVisibleLayers())
    ).toThrow(/did not run/);
  });
});

describe('tool results', () => {
  function connectionReturning(raw: string): PhotoshopConnection {
    return {
      getPhotoshopInfo: () => ({ version: '27.0.0' }),
      ensureDetected: async () => ({ version: '27.0.0' }),
      executeScript: async () => raw,
    } as unknown as PhotoshopConnection;
  }
  async function call(tools: ReturnType<typeof createFilterTools>, name: string, args = {}) {
    const tool = tools.find((t) => t.tool.name === name);
    const result = await tool!.handler(args);
    return { text: (result.content[0] as { text: string }).text, isError: result.isError === true };
  }

  it('says so when a filter left the visible pixels unchanged', async () => {
    const changed = await call(
      createFilterTools(connectionReturning('({visible_change:true})')),
      'photoshop_apply_gaussian_blur',
      { radius: 4 }
    );
    expect(changed.text).not.toMatch(/look unchanged/);
    const same = await call(
      createFilterTools(connectionReturning('({visible_change:false})')),
      'photoshop_apply_gaussian_blur',
      { radius: 4 }
    );
    expect(same.isError).toBe(false);
    expect(same.text).toMatch(/look unchanged/);
  });

  it('adds the same warning to content-aware fill', async () => {
    const result = await call(
      createSelectionTools(connectionReturning('({filled:true, visible_change:false})')),
      'photoshop_content_aware_fill'
    );
    expect(JSON.parse(result.text).details.warning).toMatch(/look unchanged/);
  });

  it.each([
    [true, /from selection/],
    [false, /reveals the whole layer/],
  ])('says what the new mask came from (selection: %s)', async (fromSelection, expected) => {
    const result = await call(
      createSelectionTools(
        connectionReturning(`({maskCreated:true, fromSelection:${fromSelection}})`)
      ),
      'photoshop_create_layer_mask'
    );
    expect(result.text).toMatch(expected);
  });

  it('reports an existing mask instead of claiming a new one', async () => {
    const result = await call(
      createSelectionTools(connectionReturning("({maskCreated:false, message:'Layer already has a mask'})")),
      'photoshop_create_layer_mask'
    );
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/already has a mask/);
  });
});
