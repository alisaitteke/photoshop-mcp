import { describe, expect, it } from 'vitest';
import { createLayerTools } from '../src/tools/layer-tools.js';
import { fakeActions } from './helpers/fake-actions.js';

function setup(selection: 'none' | 'normal' | 'weak') {
  const ps = fakeActions({
    selection: selection === 'normal',
    layers: [{ name: 'photo', props: selection === 'none' ? {} : { selection: {} } }],
  });
  const fill = async (args: Record<string, unknown> = {}) => {
    const tool = createLayerTools(ps.connection).find(
      (definition) => definition.tool.name === 'photoshop_fill_layer'
    )!;
    const result = await tool.handler({ red: 1, green: 2, blue: 3, ...args });
    return { text: (result.content as Array<{ text: string }>)[0].text, isError: result.isError };
  };
  return { ps, fill };
}

describe('photoshop_fill_layer', () => {
  it('says when it filled the whole layer', async () => {
    const { ps, fill } = setup('none');
    expect((await fill()).text).toBe('Whole layer filled with RGB(1, 2, 3)');
    expect(ps.calls).toEqual(['fill all']);
  });

  it('fills the selection and keeps it', async () => {
    const { ps, fill } = setup('normal');
    expect((await fill({ require_selection: true })).text).toContain('Selection filled');
    expect(ps.calls).toEqual(['fill user']);
    expect(ps.selection).toBe('user');
  });

  it('does not take a faint selection for no selection', async () => {
    const { ps, fill } = setup('weak');
    await fill();
    expect(ps.calls).not.toContain('fill all');
  });

  it('refuses to fill the whole layer when a selection is required', async () => {
    const { ps, fill } = setup('none');
    const result = await fill({ require_selection: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('no selection');
    expect(ps.calls).toEqual([]);
  });
});
