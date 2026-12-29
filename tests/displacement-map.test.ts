import { describe, expect, it } from 'vitest';
import { displacementSteps, type LocalWarp } from '../src/lib/displacement-map.js';

const canvas = { width: 1000, height: 800 };
const push = (extra: Partial<LocalWarp> = {}): LocalWarp =>
  ({ type: 'push', x: 500, y: 400, radius: 100, dx: 20, dy: 0, ...extra }) as LocalWarp;

/** Red and green at a relative position inside the map, with 128 as "stay". */
function readMap(map: Buffer, s: number, t: number): [number, number] {
  const [height, width] = [map.readUInt32BE(14), map.readUInt32BE(18)];
  const at = 40 + Math.floor(t * height) * width + Math.floor(s * width);
  return [map[at] - 128, map[at + width * height] - 128];
}

describe('displacementSteps', () => {
  it('writes an 8-bit RGB PSD, the only kind the filter takes without asking', () => {
    const [{ map }] = displacementSteps(push(), canvas);
    expect(map.toString('latin1', 0, 4)).toBe('8BPS');
    expect([map.readUInt16BE(4), map.readUInt16BE(12), map.readUInt16BE(22), map.readUInt16BE(24)]).toEqual([1, 3, 8, 3]);
    expect(map).toHaveLength(40 + 200 * 200 * 3);
  });

  it('moves the center by the full distance and the rim not at all', () => {
    const [{ box, map, scaleX, scaleY }] = displacementSteps(push(), canvas);
    expect(box).toEqual([400, 300, 600, 500]);
    expect(scaleX).toBeCloseTo((-20 / 128) * 100);
    expect(scaleY).toBeCloseTo(0);
    expect(readMap(map, 0.5, 0.5)).toEqual([127, 127]);
    expect(readMap(map, 0, 0.5)).toEqual([0, 0]);
    expect(readMap(map, 0.02, 0.02)).toEqual([0, 0]);
  });

  it('splits a long push and lets the circle travel along', () => {
    const steps = displacementSteps(push({ dx: 90 } as Partial<LocalWarp>), canvas);
    expect(steps.map(({ box }) => box[0])).toEqual([400, 430, 460]);
    const total = steps.reduce((sum, { scaleX }) => sum + (scaleX / 100) * 128, 0);
    expect(total).toBeCloseTo(-90);
  });

  it('keeps the circle round at the edge of the canvas', () => {
    const [{ box, map }] = displacementSteps(push({ x: 0 }), canvas);
    expect(box).toEqual([0, 300, 100, 500]);
    expect([map.readUInt32BE(14), map.readUInt32BE(18)]).toEqual([200, 100]);
    expect(readMap(map, 0, 0.5)[0]).toBe(127);
    expect(readMap(map, 0.99, 0.5)[0]).toBe(0);
  });

  it('pulls outwards for bloat and inwards for pucker', () => {
    const edit = { x: 500, y: 400, radius: 100, strength: 50 };
    const [bloat] = displacementSteps({ type: 'bloat', ...edit }, canvas);
    const [pucker] = displacementSteps({ type: 'pucker', ...edit }, canvas);
    expect(bloat.scaleX).toBeCloseTo((-10 / 128) * 100);
    expect(pucker.scaleX).toBeCloseTo((10 / 128) * 100);
    const [left] = readMap(bloat.map, 0.28, 0.5);
    const [right] = readMap(bloat.map, 0.72, 0.5);
    expect(right).toBeGreaterThan(120);
    expect(left).toBeLessThan(-120);
    expect(displacementSteps({ type: 'bloat', ...edit, strength: 100 }, canvas)).toHaveLength(2);
  });

  it('returns nothing for a circle outside the canvas', () => {
    expect(displacementSteps(push({ x: -200 }), canvas)).toEqual([]);
  });
});
