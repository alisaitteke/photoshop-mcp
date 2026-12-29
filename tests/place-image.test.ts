import { describe, expect, it } from 'vitest';
import { createImagePlacementTools } from '../src/tools/image-placement-tools.js';
import { fakeActions } from './helpers/fake-actions.js';

/** A 1280 x 1707 overlay whose content covers only a part of it. */
function setup(options: { left: number; top: number; scale: number; raster?: boolean }) {
  const transform = { ...options };
  const corners = () => {
    const [w, h] = [12.8 * transform.scale, 17.07 * transform.scale];
    const { left, top } = transform;
    return [left, top, left + w, top, left + w, top + h, left, top + h];
  };
  const ps = fakeActions({
    onAction: (event, _desc, fake) => {
      if (event !== 'Plc ') return;
      const layer = fake.addLayer({ name: 'overlay', bounds: [231, 399, 960, 487] });
      if (options.raster) return;
      const sync = () =>
        (layer.props = {
          smartObjectMore: { size: { width: 1280, height: 1707 }, transform: corners() },
        });
      sync();
      layer.onResize = (percent) => {
        const [cx, cy] = [transform.left + 6.4 * transform.scale, transform.top + 8.535 * transform.scale];
        transform.scale = (transform.scale * percent) / 100;
        transform.left = cx - 6.4 * transform.scale;
        transform.top = cy - 8.535 * transform.scale;
        sync();
      };
    },
  });
  const place = async (args: Record<string, unknown>) => {
    const tool = createImagePlacementTools(ps.connection).find(
      (definition) => definition.tool.name === 'photoshop_place_image'
    )!;
    const result = await tool.handler({ filePath: '/in/overlay.png', ...args });
    return { text: (result.content as Array<{ text: string }>)[0].text, isError: result.isError };
  };
  return { ps, place, transform };
}

describe('photoshop_place_image', () => {
  it('keeps aligning the visible content by default and reports the scale', async () => {
    const { ps, place } = setup({ left: 160, top: 213, scale: 75 });
    const { text } = await place({ x: 5, y: 6 });
    expect(ps.active.box.slice(0, 2)).toEqual([5, 6]);
    expect(ps.calls).not.toContainEqual(expect.stringContaining('resize'));
    expect(text).toContain('scaled the image to 75%');
    expect(text).toContain('"scale_percent":75');
  });

  it('undoes the scaling and places the corner of the whole image', async () => {
    const { ps, place, transform } = setup({ left: 160, top: 213.375, scale: 75 });
    const { text } = await place({ original_size: true });
    expect(ps.calls[0]).toBe('resize 133.33,133.33');
    expect(transform.scale).toBeCloseTo(100);
    // The image grew around its centre and ended at the canvas corner already.
    expect(transform.left).toBeCloseTo(0);
    expect(text).toContain('"scale_percent":100');
    expect(text).not.toContain('scaled the image');
  });

  it('moves by the image corner, not by the visible content', async () => {
    const { ps, place } = setup({ left: 0, top: 0, scale: 100 });
    await place({ original_size: true, x: 20, y: 30 });
    expect(ps.calls).toEqual(['translate 20,30']);
  });

  it('refuses original_size when the file was not placed as a Smart Object', async () => {
    const { ps, place } = setup({ left: 0, top: 0, scale: 100, raster: true });
    const result = await place({ original_size: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Smart Objects when Placing');
    expect(ps.layers.map((layer) => layer.name)).toEqual(['photo']);
  });
});
