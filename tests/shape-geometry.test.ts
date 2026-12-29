import { describe, expect, it } from 'vitest';
import {
  arrowPoints,
  linePoints,
  smoothPoints,
  type PathPoint,
} from '../src/lib/shape-geometry.js';

const anchors = (points: PathPoint[]) =>
  points.map(({ anchor }) => anchor.map((value) => Math.round(value * 100) / 100 + 0));

describe('linePoints', () => {
  it('gives the line its width', () => {
    expect(anchors(linePoints([0, 0], [100, 0], 4))).toEqual([[0, -2], [100, -2], [100, 2], [0, 2]]);
  });

  it('rejects a line without length', () => {
    expect(() => linePoints([5, 5], [5, 5], 4)).toThrow('same');
  });
});

describe('arrowPoints', () => {
  it('puts the tip on the end point', () => {
    expect(anchors(arrowPoints([0, 0], [100, 0], 4, 20, 16))).toEqual([
      [0, -2],
      [80, -2],
      [80, -8],
      [100, 0],
      [80, 8],
      [80, 2],
      [0, 2],
    ]);
  });

  it('keeps the tip on the end point when rotated', () => {
    expect(arrowPoints([10, 10], [110, 110], 4, 20, 16)[3].anchor).toEqual([110, 110]);
  });

  it('shortens the head of a short arrow', () => {
    const points = anchors(arrowPoints([0, 0], [10, 0], 4, 20, 16));
    expect(points[1]).toEqual([0, -2]);
    expect(points[3]).toEqual([10, 0]);
  });
});

describe('smoothPoints', () => {
  it('passes through every point and points the handles along the neighbours', () => {
    const [first, middle, last] = smoothPoints([[0, 0], [30, 30], [60, 0]]);
    expect(first.in).toEqual([-5, -5]);
    expect(middle).toEqual({ anchor: [30, 30], in: [20, 30], out: [40, 30] });
    expect(last.anchor).toEqual([60, 0]);
  });

  it('joins the ends of a closed curve', () => {
    const [first] = smoothPoints([[0, 0], [30, 30], [60, 0]], true);
    expect(first.out).toEqual([0 + (30 - 60) / 6, 0 + (30 - 0) / 6]);
  });
});
