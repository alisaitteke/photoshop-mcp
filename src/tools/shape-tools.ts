import {
  pathLiteral,
  rgbLiteral,
  SHAPE_HELPERS,
  type Rgb,
} from '../api/shape-snippets.js';
import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import {
  arrowPoints,
  linePoints,
  polygonPoints,
  type PathPoint,
  type Point,
} from '../lib/shape-geometry.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { jsStringLiteral } from '../utils/js-string.js';
import {
  failExpression,
  invalidArguments,
  LAYER_NAME_SCHEMA,
  layerNameArg,
  onTargetLayer,
} from './layer-target.js';
import { CUTOUT_HELPERS } from './recipes/cutout-helpers.js';
import { executeRecipe, heavyScriptTimeoutMs } from './recipes/_shared.js';

const SHAPES = ['rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'path', 'selection'] as const;
type ShapeKind = (typeof SHAPES)[number];

const STROKE_ALIGNMENTS = {
  inside: 'strokeStyleAlignInside',
  center: 'strokeStyleAlignCenter',
  outside: 'strokeStyleAlignOutside',
} as const;
type StrokeAlignment = keyof typeof STROKE_ALIGNMENTS;

type Radii = [number, number, number, number];

interface Stroke {
  color: Rgb;
  width: number;
  align: StrokeAlignment;
}

type Args = Record<string, unknown>;

const COLOR_PROPERTIES = {
  red: { type: 'number', minimum: 0, maximum: 255 },
  green: { type: 'number', minimum: 0, maximum: 255 },
  blue: { type: 'number', minimum: 0, maximum: 255 },
} as const;

const STROKE_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    ...COLOR_PROPERTIES,
    width: { type: 'number', description: 'Pixels', minimum: 0.1, maximum: 1000 },
    align: { type: 'string', enum: Object.keys(STROKE_ALIGNMENTS), default: 'inside' },
  },
  required: ['red', 'green', 'blue', 'width'],
} as const;

const RADIUS_SCHEMA = {
  description:
    'Pixels. One number for all corners, or [top left, top right, bottom right, bottom left].',
  oneOf: [
    { type: 'number', minimum: 0 },
    { type: 'array', items: { type: 'number', minimum: 0 }, minItems: 4, maxItems: 4 },
  ],
} as const;

export function createShapeTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_create_shape',
        description:
          'Create a vector shape layer that stays editable: rectangle, rounded button, ellipse, line, arrow, polygon, free path, or the outline of the current selection.\n\n' +
          'Users often say: draw a button, box, divider line, arrow between two boxes, badge, "buton çiz", "ok ekle", 矩形, 箭头, "botão editável".\n\n' +
          'Use when: the user wants a box, button, line, arrow or icon that can be resized and recolored later.\n' +
          'Do NOT use when: painting pixels on an existing layer — use photoshop_fill_layer.\n' +
          'Do NOT use when: changing a shape that exists — use photoshop_set_shape_style.\n\n' +
          'Coordinates are document pixels from the top left corner, also inside an artboard. Fields per shape: rectangle and ellipse take x, y, width, height; line and arrow take x1, y1, x2, y2 (the arrow points at x2, y2); polygon and path take points; selection takes the active selection.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_id, layer_name, bounds, editable, warnings? } }. editable is live_shape (corner radius and size stay in the Properties panel) or vector_path.\n' +
          'Preconditions: active document in RGB, CMYK, Grayscale or Lab. Side effects: adds one layer above the active layer, one history step.',
        inputSchema: {
          type: 'object',
          properties: {
            shape: { type: 'string', enum: [...SHAPES] },
            x: { type: 'number', description: 'Left edge' },
            y: { type: 'number', description: 'Top edge' },
            width: { type: 'number', exclusiveMinimum: 0 },
            height: { type: 'number', exclusiveMinimum: 0 },
            corner_radius: { ...RADIUS_SCHEMA },
            x1: { type: 'number' },
            y1: { type: 'number' },
            x2: { type: 'number' },
            y2: { type: 'number' },
            thickness: {
              type: 'number',
              description: 'Width of a line or arrow shaft in pixels.',
              exclusiveMinimum: 0,
              default: 4,
            },
            head_length: {
              type: 'number',
              description: 'Arrow head length. Default: 4 × thickness.',
              exclusiveMinimum: 0,
            },
            head_width: {
              type: 'number',
              description: 'Arrow head width. Default: 3 × thickness.',
              exclusiveMinimum: 0,
            },
            points: {
              type: 'array',
              description:
                'At least 3 corners of a closed shape. For path, in_x/in_y and out_x/out_y are the Bézier handles before and after the point; leave them out for a straight corner.',
              items: {
                type: 'object',
                properties: {
                  x: { type: 'number' },
                  y: { type: 'number' },
                  in_x: { type: 'number' },
                  in_y: { type: 'number' },
                  out_x: { type: 'number' },
                  out_y: { type: 'number' },
                },
                required: ['x', 'y'],
              },
            },
            tolerance_px: {
              type: 'number',
              description: 'selection only: how far the outline may stray. Lower follows the edge more closely.',
              minimum: 0.5,
              maximum: 10,
              default: 2,
            },
            fill: {
              type: ['object', 'null'],
              description: 'Fill color. Default black; null for an outline only, which needs stroke.',
              properties: COLOR_PROPERTIES,
              required: ['red', 'green', 'blue'],
            },
            stroke: { ...STROKE_SCHEMA, description: 'Outline. Default: none.' },
            opacity: { type: 'number', minimum: 0, maximum: 100, default: 100 },
            layer_name: { type: 'string', description: 'Name for the new layer.' },
          },
          required: ['shape'],
        },
      },
      handler: async (args) => createShape(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_shape_style',
        description:
          'Change the fill, outline or corner radius of an existing vector shape layer.\n\n' +
          'Users often say: make the button blue, rounder corners, remove the border, "köşeleri yuvarla", "rengini değiştir".\n\n' +
          'Use when: the target is a shape layer, made here or in Photoshop.\n' +
          'Do NOT use when: the layer is text (photoshop_set_text_color) or pixels (photoshop_fill_layer).\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, changed, bounds, warnings? } }. Fields that are left out stay as they are.\n' +
          'Preconditions: shape layer. corner_radius needs a rectangle that is still live; it fails after free transform or path edits turned it into a plain path. Side effects: one history step.',
        inputSchema: {
          type: 'object',
          properties: {
            ...LAYER_NAME_SCHEMA,
            fill: {
              type: ['object', 'null'],
              description: 'New fill color, or null for no fill.',
              properties: COLOR_PROPERTIES,
              required: ['red', 'green', 'blue'],
            },
            stroke: { ...STROKE_SCHEMA, description: 'New outline, or null for none.' },
            corner_radius: { ...RADIUS_SCHEMA },
          },
        },
      },
      handler: async (args) => setShapeStyle(connection, args),
    },
  ];
}

async function createShape(connection: PhotoshopConnection, args: Args): Promise<ToolResult> {
  let source: { make: string; editable: string; warnings: string[] };
  let fill: Rgb | null;
  let stroke: Stroke | null;
  let opacity: number;
  try {
    const kind = args.shape as ShapeKind;
    if (!SHAPES.includes(kind)) throw new Error(`shape must be one of ${SHAPES.join(', ')}.`);
    fill = args.fill === undefined ? { red: 0, green: 0, blue: 0 } : parseColor(args.fill, 'fill');
    stroke = parseStroke(args.stroke);
    if (!fill && !stroke) throw new Error('A shape without fill needs a stroke.');
    opacity = optional(args, 'opacity', 100, 0, 100);
    source = shapeSource(kind, args);
  } catch (error) {
    return invalidArguments((error as Error).message);
  }

  const name = layerNameArg(args);
  const body = `
    ${CUTOUT_HELPERS}
    ${SHAPE_HELPERS}
    app.displayDialogs = DialogModes.NO;
    var doc = app.activeDocument;
    if (doc.mode === DocumentMode.BITMAP || doc.mode === DocumentMode.INDEXEDCOLOR || doc.mode === DocumentMode.MULTICHANNEL) {
      ${failExpression('unsupported_color_mode', `'Shape layers need RGB, CMYK, Grayscale or Lab. This document is ' + String(doc.mode) + '.'`, 'photoshop_get_state')}
    }
    var warnings = ${JSON.stringify(source.warnings)};
    for (var parent = doc.activeLayer.parent; parent && parent.typename === 'LayerSet'; parent = parent.parent) {
      if (!parent.visible) warnings.push('The new layer is inside the hidden group "' + parent.name + '".');
    }
    var fill = ${rgbLiteral(fill)};
    var stroke = ${strokeLiteral(stroke)};
    // Photoshop drops the selection when it creates a shape.
    var saved = null;
    if (__mcp_hasSel(doc)) {
      saved = doc.channels.add();
      doc.selection.store(saved);
      __mcp_targetPixels(doc);
    }
    var layer;
    try {
      ${source.make}
    } finally {
      if (saved) {
        doc.selection.load(saved);
        saved.remove();
        try { __mcp_targetPixels(doc); } catch (eTarget) {}
      }
    }
    var name = ${jsStringLiteral(name)};
    if (name) layer.name = name;
    if (${opacity} !== 100) layer.opacity = ${opacity};
    var details = {
      layer_id: layer.id,
      layer_name: layer.name,
      bounds: __mcp_boundsPx(layer),
      editable: '${source.editable}'
    };
    if (warnings.length) details.warnings = warnings;
    return {
      ok: true,
      summary: 'Created the shape layer "' + layer.name + '"',
      created_layer_ids: [layer.id],
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: details
    };
  `;
  return executeRecipe(connection, 'Create Shape', body, heavyScriptTimeoutMs());
}

function shapeSource(
  kind: ShapeKind,
  args: Args
): { make: string; editable: string; warnings: string[] } {
  const path = (points: PathPoint[]) => ({
    make: `layer = __mcp_makeShape('pathClass', __mcp_pathDesc(${pathLiteral(points)}, true), fill, stroke);`,
    editable: 'vector_path',
    warnings: [],
  });

  switch (kind) {
    case 'rectangle':
    case 'ellipse': {
      const x = required(args, 'x');
      const y = required(args, 'y');
      const width = positive(args, 'width');
      const height = positive(args, 'height');
      const warnings: string[] = [];
      let radii: Radii | null = null;
      if (kind === 'rectangle' && args.corner_radius != null) {
        const limit = Math.min(width, height) / 2;
        const asked = parseRadii(args.corner_radius);
        radii = asked.map((radius) => Math.min(radius, limit)) as Radii;
        if (asked.some((radius) => radius > limit)) {
          warnings.push(`corner_radius was limited to ${limit} px, half of the shorter side.`);
        }
      }
      const box = JSON.stringify([x, y, x + width, y + height]);
      return {
        make: `layer = __mcp_makeShape('${kind}', __mcp_boxDesc(${box}, ${JSON.stringify(radii)}), fill, stroke);`,
        editable: 'live_shape',
        warnings,
      };
    }
    case 'line':
    case 'arrow': {
      const from: Point = [required(args, 'x1'), required(args, 'y1')];
      const to: Point = [required(args, 'x2'), required(args, 'y2')];
      const width = positive(args, 'thickness', 4);
      return path(
        kind === 'line'
          ? linePoints(from, to, width)
          : arrowPoints(
              from,
              to,
              width,
              positive(args, 'head_length', 4 * width),
              positive(args, 'head_width', 3 * width)
            )
      );
    }
    case 'polygon':
    case 'path':
      return path(parsePoints(args.points, kind === 'path'));
    case 'selection': {
      const tolerance = Math.max(0.5, Math.min(10, optional(args, 'tolerance_px', 2)));
      return {
        make: `
          if (!saved) {
            ${failExpression('selection_required', `'Select the area first, for example with photoshop_select_subject.'`, 'photoshop_select_subject')}
          }
          var userWorkPath = null;
          for (var p = 0; p < doc.pathItems.length; p++) {
            if (doc.pathItems[p].kind === PathKind.WORKPATH) userWorkPath = doc.pathItems[p];
          }
          // Saving it under a name keeps it: makeWorkPath replaces the work path.
          if (userWorkPath) {
            userWorkPath.name = 'Work Path (kept)';
            warnings.push('Your work path was saved as "Work Path (kept)".');
          }
          try { __mcp_traceSelection(${tolerance}); } catch (eTrace) {}
          var outline = null;
          for (var q = 0; q < doc.pathItems.length; q++) {
            if (doc.pathItems[q].kind === PathKind.WORKPATH) outline = doc.pathItems[q];
          }
          if (!outline || outline.subPathItems.length === 0) {
            ${failExpression('selection_required', `'The selection is too small or too soft to give an outline.'`, 'photoshop_get_selection_bounds')}
          }
          outline.select();
          layer = __mcp_makeShape(null, null, fill, stroke);
          layer.name = 'Traced shape';
          for (var w = doc.pathItems.length - 1; w >= 0; w--) {
            if (doc.pathItems[w].kind === PathKind.WORKPATH) doc.pathItems[w].remove();
          }`,
        editable: 'vector_path',
        warnings: [],
      };
    }
  }
}

async function setShapeStyle(connection: PhotoshopConnection, args: Args): Promise<ToolResult> {
  let fill: Rgb | null | undefined;
  let stroke: Stroke | null | undefined;
  let radii: Radii | undefined;
  try {
    if (args.fill !== undefined) fill = parseColor(args.fill, 'fill');
    if (args.stroke !== undefined) stroke = parseStroke(args.stroke);
    if (args.corner_radius != null) radii = parseRadii(args.corner_radius);
  } catch (error) {
    return invalidArguments((error as Error).message);
  }
  if (fill === undefined && stroke === undefined && radii === undefined) {
    return invalidArguments('Nothing to change. Pass fill, stroke or corner_radius.');
  }

  const steps: string[] = [];
  if (radii) {
    steps.push(`
      var rect = __mcp_liveRect();
      if (!rect) {
        ${failExpression('not_a_live_rectangle', `'"' + layer.name + '" is not a live rectangle, so its corner radius cannot change. Create a new one with photoshop_create_shape.'`, 'photoshop_create_shape')}
      }
      var limit = Math.min(rect.width, rect.height) / 2;
      var radii = ${JSON.stringify(radii)};
      for (var r = 0; r < 4; r++) {
        if (radii[r] <= limit) continue;
        radii[r] = limit;
        warnings = ['corner_radius was limited to ' + limit + ' px, half of the shorter side.'];
      }
      __mcp_setCornerRadii(radii);
      changed.push('corner_radius');`);
  }
  if (fill !== undefined) {
    steps.push(`
      ${fill ? `__mcp_setContent('solidColorLayer', __mcp_solid(${rgbLiteral(fill)}));` : ''}
      __mcp_setStrokeStyle(__mcp_fillSwitch(${fill !== null}));
      changed.push('fill');`);
  }
  if (stroke !== undefined) {
    steps.push(`
      __mcp_setStrokeStyle(__mcp_strokeDesc(${strokeLiteral(stroke)}));
      changed.push('stroke');`);
  }

  const work = `
    ${SHAPE_HELPERS}
    function __mcp_fillSwitch(on) {
      var desc = new ActionDescriptor();
      desc.putInteger(sTID('strokeStyleVersion'), 2);
      desc.putBoolean(sTID('fillEnabled'), on);
      return desc;
    }
    var layer = target.layer;
    var info = __mcp_activeLayerInfo();
    if (layer.typename === 'LayerSet' || !info.hasKey(sTID('AGMStrokeStyleInfo')) || !info.hasKey(sTID('hasVectorMask')) || !info.getBoolean(sTID('hasVectorMask'))) {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" is not a vector shape layer.'`)}
    }
    var changed = [];
    var warnings = [];
    ${steps.join('\n')}
    var details = { layer_name: layer.name, changed: changed, bounds: __mcp_boundsPx(layer) };
    if (warnings.length) details.warnings = warnings;
    return {
      ok: true,
      summary: 'Changed ' + changed.join(', ') + ' of "' + layer.name + '"',
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: details
    };
  `;
  return executeRecipe(
    connection,
    'Set Shape Style',
    onTargetLayer(layerNameArg(args), work),
    heavyScriptTimeoutMs()
  );
}

function strokeLiteral(stroke: Stroke | null): string {
  if (!stroke) return 'null';
  return `{ width: ${stroke.width}, align: '${STROKE_ALIGNMENTS[stroke.align]}', color: ${rgbLiteral(stroke.color)} }`;
}

function optional(args: Args, key: string, fallback: number, min?: number, max?: number): number {
  return args[key] == null ? fallback : required(args, key, min, max);
}

function required(args: Args, key: string, min = -Infinity, max = Infinity): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a number.`);
  if (value < min || value > max) throw new Error(`${key} must be between ${min} and ${max}.`);
  return value;
}

function positive(args: Args, key: string, fallback?: number): number {
  const value = fallback === undefined ? required(args, key) : optional(args, key, fallback);
  if (value <= 0) throw new Error(`${key} must be greater than 0.`);
  return value;
}

function parseColor(value: unknown, label: string): Rgb | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object with red, green and blue, or null.`);
  }
  const channel = (key: string) => {
    try {
      return Math.round(required(value as Args, key, 0, 255));
    } catch (error) {
      throw new Error(`${label}.${(error as Error).message}`);
    }
  };
  return { red: channel('red'), green: channel('green'), blue: channel('blue') };
}

function parseStroke(value: unknown): Stroke | null {
  if (value === undefined) return null;
  const color = parseColor(value, 'stroke');
  if (!color) return null;
  const args = value as Args;
  const align = args.align ?? 'inside';
  if (typeof align !== 'string' || !(align in STROKE_ALIGNMENTS)) {
    throw new Error('stroke.align must be inside, center or outside.');
  }
  if (typeof args.width !== 'number' || !(args.width >= 0.1 && args.width <= 1000)) {
    throw new Error('stroke.width must be between 0.1 and 1000.');
  }
  return { color, width: args.width, align: align as StrokeAlignment };
}

function parseRadii(value: unknown): Radii {
  const radii = Array.isArray(value) ? value : [value, value, value, value];
  if (radii.length !== 4 || !radii.every((r) => typeof r === 'number' && r >= 0 && Number.isFinite(r))) {
    throw new Error('corner_radius must be a number, or 4 numbers from the top left corner clockwise.');
  }
  return radii as Radii;
}

function parsePoints(value: unknown, withHandles: boolean): PathPoint[] {
  if (!Array.isArray(value) || value.length < 3) throw new Error('points needs at least 3 points.');
  if (value.length > 500) throw new Error('points takes at most 500 points.');
  const parsed = value.map((item: unknown, i) => {
    const point = (item ?? {}) as Args;
    try {
      const anchor: Point = [required(point, 'x'), required(point, 'y')];
      return {
        anchor,
        in: [optional(point, 'in_x', anchor[0]), optional(point, 'in_y', anchor[1])] as Point,
        out: [optional(point, 'out_x', anchor[0]), optional(point, 'out_y', anchor[1])] as Point,
      };
    } catch (error) {
      throw new Error(`points[${i}].${(error as Error).message}`);
    }
  });
  return withHandles ? parsed : polygonPoints(parsed.map(({ anchor }) => anchor));
}
