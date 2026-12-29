export type Point = [number, number];

/** A Bézier path point. `in` and `out` equal the anchor on a straight corner. */
export interface PathPoint {
  anchor: Point;
  in: Point;
  out: Point;
}

const corner = (x: number, y: number): PathPoint => ({ anchor: [x, y], in: [x, y], out: [x, y] });

export function polygonPoints(points: Point[]): PathPoint[] {
  return points.map(([x, y]) => corner(x, y));
}

/** Maps (distance along the line, offset to its right) to canvas coordinates. */
function alongLine(from: Point, to: Point) {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (length === 0) throw new Error('The start and end points are the same.');
  const ux = (to[0] - from[0]) / length;
  const uy = (to[1] - from[1]) / length;
  const at = (distance: number, offset: number): Point => [
    from[0] + ux * distance - uy * offset,
    from[1] + uy * distance + ux * offset,
  ];
  return { length, at };
}

export function linePoints(from: Point, to: Point, width: number): PathPoint[] {
  const { length, at } = alongLine(from, to);
  const half = width / 2;
  return polygonPoints([at(0, -half), at(length, -half), at(length, half), at(0, half)]);
}

/** The tip is at `to`. A head longer than the arrow is shortened to fit. */
export function arrowPoints(
  from: Point,
  to: Point,
  width: number,
  headLength: number,
  headWidth: number
): PathPoint[] {
  const { length, at } = alongLine(from, to);
  const neck = length - Math.min(headLength, length);
  const half = width / 2;
  const headHalf = headWidth / 2;
  return polygonPoints([
    at(0, -half),
    at(neck, -half),
    at(neck, -headHalf),
    to,
    at(neck, headHalf),
    at(neck, half),
    at(0, half),
  ]);
}

/** Runs a smooth curve through the points (Catmull-Rom turned into Bézier handles). */
export function smoothPoints(points: Point[], closed = false): PathPoint[] {
  const count = points.length;
  return points.map((anchor, i) => {
    const previous = points[i - 1] ?? (closed ? points[count - 1] : anchor);
    const next = points[i + 1] ?? (closed ? points[0] : anchor);
    const handle = [(next[0] - previous[0]) / 6, (next[1] - previous[1]) / 6];
    return {
      anchor,
      in: [anchor[0] - handle[0], anchor[1] - handle[1]],
      out: [anchor[0] + handle[0], anchor[1] + handle[1]],
    };
  });
}
