import { describe, expect, it } from 'vitest';
import { ExtendScriptSnippets } from '../src/api/extendscript.js';
import { asOneUndoStep } from '../src/api/undo-step.js';
import { inlineSuspendHistory } from './helpers/suspend-history.js';

function run(script: string, doc: Record<string, any> | null, history: string[] = []) {
  let suspended = false;
  const step = (name: string) => {
    if (!suspended) history.push(name);
  };
  const document = doc && {
    ...doc,
    suspend: () => (suspended = true),
    resume(name: string) {
      suspended = false;
      step(name);
    },
    get activeHistoryState() {
      return history.length;
    },
    set activeHistoryState(length: number) {
      history.length = length;
    },
  };
  const app = { documents: document ? [document] : [], activeDocument: document, step };
  return new Function('app', 'AnchorPosition', inlineSuspendHistory(script))(app, { MIDDLECENTER: 1 });
}

describe('asOneUndoStep', () => {
  it('records several edits as one step and returns the result', () => {
    const history = ['Open'];
    const script = asOneUndoStep('Edit', `app.step('a'); app.step('b'); return 7;`);
    expect(run(script, {}, history)).toBe(7);
    expect(history).toEqual(['Open', 'Edit']);
  });

  it('puts the document back and keeps the error when the body throws', () => {
    const history = ['Open'];
    const script = asOneUndoStep('Edit', `app.step('a'); throw new Error('font_not_found: X');`);
    expect(() => run(script, {}, history)).toThrow('font_not_found: X');
    expect(history).toEqual(['Open']);
  });

  it('leaves the no-document error to the body', () => {
    const script = asOneUndoStep('Edit', `throw new Error('No active document');`);
    expect(() => run(script, null)).toThrow('No active document');
  });

  it.each([
    ['photoshop_create_text_layer', ExtendScriptSnippets.createTextLayer('a')],
    ['photoshop_set_text_style', ExtendScriptSnippets.setTextStyle('{}')],
    ['photoshop_create_layer', ExtendScriptSnippets.newLayer('a')],
    ['photoshop_fill_layer', ExtendScriptSnippets.fillLayer(1, 2, 3)],
    ['photoshop_fill_gradient', ExtendScriptSnippets.fillLinearGradient(0, 0, 0, 9, 9, 9, 'left_to_right')],
    ['photoshop_content_aware_fill', ExtendScriptSnippets.contentAwareFill()],
    ['photoshop_adjust_hue_saturation', ExtendScriptSnippets.adjustHueSaturation(1, 2, 3)],
    ['photoshop_desaturate', ExtendScriptSnippets.desaturate()],
    ['photoshop_place_image', ExtendScriptSnippets.placeImage('/a.png')],
  ])('%s is one step', (_tool, script) => {
    expect(script.match(/__undoDoc\.suspendHistory\(/g)).toHaveLength(1);
  });
});

describe('fitLayerToDocument', () => {
  function fit(fill: boolean) {
    const px = (value: number) => ({ as: () => value });
    const history: string[] = [];
    let box = [100, 100, 300, 200];
    const layer = {
      isBackgroundLayer: false,
      get bounds() {
        return box.map(px);
      },
      resize(percent: number) {
        const [l, t, r, b] = box;
        const w = ((r - l) * percent) / 200;
        const h = ((b - t) * percent) / 200;
        box = [(l + r) / 2 - w, (t + b) / 2 - h, (l + r) / 2 + w, (t + b) / 2 + h];
      },
      translate(dx: number, dy: number) {
        box = [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
      },
    };
    const doc = { width: px(800), height: px(600), activeLayer: layer };
    const result = run(ExtendScriptSnippets.fitLayerToDocument(fill), doc, history);
    return { box, history, result };
  }

  it('fits and centres the layer in one undo step', () => {
    const { box, history, result } = fit(false);
    expect(box).toEqual([0, 100, 800, 500]);
    expect(history).toEqual(['Fit Layer to Document']);
    expect(result).toMatchObject({ fitted: true, mode: 'fit', scalePercent: 400 });
  });

  it('covers the canvas in fill mode', () => {
    expect(fit(true).box).toEqual([-200, 0, 1000, 600]);
  });
});
