/** Left, top, right, bottom in document pixels. */
export type Box = [number, number, number, number];

export type LocalWarp =
  | { type: 'push'; x: number; y: number; radius: number; dx: number; dy: number }
  | { type: 'bloat' | 'pucker'; x: number; y: number; radius: number; strength: number };

export interface DisplacementStep {
  box: Box;
  map: Buffer;
  /** Displace filter scales, percent. */
  scaleX: number;
  scaleY: number;
}

const MAP_SIDE = 256;
/** The Displace filter moves a pixel by at most this far at 100%. */
const FULL_SHIFT_PX = 128;
/** Longer moves are split: a step beyond this folds the picture over itself. */
const PUSH_STEP = 0.3;
const MAX_PUSH_STEP_PX = 60;
/** Peak shift at strength 100, as a part of the radius, and the largest part done in one step. */
const RADIAL_SHIFT = 0.2;
const RADIAL_STEP = 0.1;

/** 1 in the center of the circle, 0 at its rim, flat at both. */
function falloff(u: number, v: number): number {
  const distance = u * u + v * v;
  return distance >= 1 ? 0 : (1 - distance) ** 2;
}
/** Makes `u * falloff(u, 0)` peak at 1. */
const RADIAL_PEAK = 1 / (Math.sqrt(0.2) * falloff(Math.sqrt(0.2), 0));

/** Splits an edit into Displace runs. Empty when the circle lies outside the canvas. */
export function displacementSteps(
  warp: LocalWarp,
  canvas: { width: number; height: number }
): DisplacementStep[] {
  if (warp.type === 'push') {
    const length = Math.hypot(warp.dx, warp.dy);
    const count = Math.max(1, Math.ceil(length / Math.min(PUSH_STEP * warp.radius, MAX_PUSH_STEP_PX)));
    const [dx, dy] = [warp.dx / count, warp.dy / count];
    return Array.from({ length: count }, (_, i) =>
      // The circle travels with the content, like dragging the Liquify brush.
      step({ ...warp, x: warp.x + dx * i, y: warp.y + dy * i }, canvas, -dx, -dy, falloff, falloff)
    ).flat();
  }
  const shift = (warp.strength / 100) * RADIAL_SHIFT * warp.radius;
  const count = Math.max(1, Math.ceil(shift / (RADIAL_STEP * warp.radius) - 1e-9));
  const signed = (warp.type === 'bloat' ? -shift : shift) / count;
  const outward = (u: number, v: number) => u * falloff(u, v) * RADIAL_PEAK;
  return Array.from({ length: count }, () =>
    step(warp, canvas, signed, signed, outward, (u, v) => outward(v, u))
  ).flat();
}

type Field = (u: number, v: number) => number;

function step(
  circle: { x: number; y: number; radius: number },
  canvas: { width: number; height: number },
  shiftX: number,
  shiftY: number,
  fieldX: Field,
  fieldY: Field
): DisplacementStep[] {
  const { x, y, radius } = circle;
  const box: Box = [
    Math.max(0, Math.round(x - radius)),
    Math.max(0, Math.round(y - radius)),
    Math.min(canvas.width, Math.round(x + radius)),
    Math.min(canvas.height, Math.round(y + radius)),
  ];
  const width = box[2] - box[0];
  const height = box[3] - box[1];
  if (width < 1 || height < 1) return [];
  // The filter stretches the map over the selected box, so the map shows only what is inside it.
  const map = mapFile(Math.min(MAP_SIDE, width), Math.min(MAP_SIDE, height), (s, t) => {
    const u = (box[0] + s * width - x) / radius;
    const v = (box[1] + t * height - y) / radius;
    return [fieldX(u, v), fieldY(u, v)];
  });
  const percent = (shift: number) => (shift / FULL_SHIFT_PX) * 100;
  return [{ box, map, scaleX: percent(shiftX), scaleY: percent(shiftY) }];
}

/**
 * Flat 8-bit RGB PSD: red moves pixels sideways, green up and down, 128 leaves them alone.
 * The filter opens a dialog for anything that is not an 8-bit PSD.
 */
function mapFile(
  width: number,
  height: number,
  field: (s: number, t: number) => [number, number]
): Buffer {
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 'latin1');
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(3, 12);
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22);
  header.writeUInt16BE(3, 24);
  const plane = width * height;
  const pixels = Buffer.alloc(plane * 3, 128);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const [red, green] = field((column + 0.5) / width, (row + 0.5) / height);
      const at = row * width + column;
      pixels[at] = 128 + Math.round(red * 127);
      pixels[plane + at] = 128 + Math.round(green * 127);
    }
  }
  // Empty color mode, resource and layer sections, then raw image data.
  return Buffer.concat([header, Buffer.alloc(12 + 2), pixels]);
}
