import {
  HIDDEN_PARENT_WARNING,
  KEPT_WORK_PATH_WARNING,
  pathLiteral,
  SHAPE_HELPERS,
} from '../api/shape-snippets.js';
import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { polygonPoints, smoothPoints, type PathPoint, type Point } from '../lib/shape-geometry.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { jsStringLiteral } from '../utils/js-string.js';
import {
  failExpression,
  invalidArguments,
  layerNameArg,
  WITHOUT_SELECTION_HELPER,
} from './layer-target.js';
import { CUTOUT_HELPERS } from './recipes/cutout-helpers.js';
import { clampInt, executeRecipe, heavyScriptTimeoutMs } from './recipes/_shared.js';

const MAX_STROKES = 200;
const MAX_POINTS = 5000;

interface Brush {
  size: number;
  color: [number, number, number];
}
/** Neighbouring strokes with the same brush, drawn as one path. */
interface Batch extends Brush {
  closed: boolean;
  lines: PathPoint[][];
}

const COLOR_SCHEMA = {
  type: 'object',
  properties: {
    red: { type: 'number', minimum: 0, maximum: 255 },
    green: { type: 'number', minimum: 0, maximum: 255 },
    blue: { type: 'number', minimum: 0, maximum: 255 },
  },
  required: ['red', 'green', 'blue'],
} as const;

export function createBrushTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_draw_strokes',
        description:
          'Draw brush strokes on a new layer: sketches, handwriting, underlines, hair strands, hand-drawn outlines. Uses the Photoshop brush, so edges can be hard or soft.\n\n' +
          'Users often say: draw with the brush, sketch this, underline by hand, "fırçayla çiz", "kalemle eskiz yap", 用画笔画.\n\n' +
          'Use when: the result should look drawn. Send all strokes of a drawing in one call.\n' +
          'Do NOT use when: a clean line, arrow or box is wanted — use photoshop_create_shape, which stays editable.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, strokes, bounds, warnings? } }.\n' +
          'Preconditions: active document in RGB, CMYK, Grayscale or Lab. Side effects: adds one pixel layer above the active layer. The brush, tool, color and selection of the user are put back. One history step.',
        inputSchema: {
          type: 'object',
          properties: {
            strokes: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_STROKES,
              items: {
                type: 'object',
                properties: {
                  points: {
                    type: 'array',
                    description: 'Document pixels, in drawing order. 2 or more.',
                    minItems: 2,
                    items: {
                      type: 'object',
                      properties: { x: { type: 'number' }, y: { type: 'number' } },
                      required: ['x', 'y'],
                    },
                  },
                  closed: { type: 'boolean', description: 'Join the last point to the first.', default: false },
                  size: { type: 'number', description: 'Overrides size for this stroke.', minimum: 1, maximum: 5000 },
                  color: { ...COLOR_SCHEMA, description: 'Overrides color for this stroke.' },
                },
                required: ['points'],
              },
            },
            size: { type: 'number', description: 'Brush diameter in pixels.', minimum: 1, maximum: 5000, default: 8 },
            hardness: {
              type: 'integer',
              description: 'Percent. 100 gives a sharp edge, 0 a soft one.',
              minimum: 0,
              maximum: 100,
              default: 100,
            },
            color: { ...COLOR_SCHEMA, description: 'Default: black.' },
            smooth: {
              type: 'boolean',
              description: 'Curve through the points. false draws straight segments.',
              default: true,
            },
            opacity: { type: 'integer', description: 'Layer opacity, percent.', minimum: 1, maximum: 100, default: 100 },
            layer_name: { type: 'string', description: 'Name for the new layer.', default: 'Brush strokes' },
          },
          required: ['strokes'],
        },
      },
      handler: async (args) => drawStrokes(connection, args),
    },
  ];
}

async function drawStrokes(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  let batches: Batch[];
  try {
    batches = parseStrokes(args);
  } catch (error) {
    return invalidArguments((error as Error).message);
  }
  const count = (args.strokes as unknown[]).length;
  const opacity = clampInt(args.opacity, 1, 100, 100);
  const runs = batches.map(
    ({ size, color, closed, lines }) =>
      `[${size}, ${JSON.stringify(color)}, ${closed}, ${pathLiteral(lines)}]`
  );

  const body = `
    ${CUTOUT_HELPERS}
    ${WITHOUT_SELECTION_HELPER}
    ${SHAPE_HELPERS}
    app.displayDialogs = DialogModes.NO;
    var doc = app.activeDocument;
    if (doc.mode === DocumentMode.BITMAP || doc.mode === DocumentMode.INDEXEDCOLOR || doc.mode === DocumentMode.MULTICHANNEL) {
      ${failExpression('unsupported_color_mode', `'Drawing on a new layer needs RGB, CMYK, Grayscale or Lab. This document is ' + String(doc.mode) + '.'`, 'photoshop_get_state')}
    }

    function brushOptions() {
      var ref = new ActionReference();
      ref.putProperty(sTID('property'), sTID('currentToolOptions'));
      ref.putEnumerated(sTID('application'), sTID('ordinal'), sTID('targetEnum'));
      return executeActionGet(ref).getObjectValue(sTID('currentToolOptions'));
    }
    function setBrushOptions(options) {
      var ref = new ActionReference();
      ref.putClass(sTID('paintbrushTool'));
      var desc = new ActionDescriptor();
      desc.putReference(sTID('target'), ref);
      desc.putObject(sTID('to'), sTID('target'), options);
      executeAction(sTID('set'), desc, DialogModes.NO);
    }
    function selectBrush() {
      var ref = new ActionReference();
      ref.putClass(sTID('paintbrushTool'));
      var desc = new ActionDescriptor();
      desc.putReference(sTID('null'), ref);
      executeAction(sTID('select'), desc, DialogModes.NO);
    }
    /** A plain round brush: the user's one may scatter, tilt or paint half transparent. */
    function setRoundBrush(size) {
      var tip = new ActionDescriptor();
      __mcp_putPx(tip, 'diameter', size);
      tip.putUnitDouble(sTID('hardness'), sTID('percentUnit'), ${clampInt(args.hardness, 0, 100, 100)});
      tip.putUnitDouble(sTID('angle'), sTID('angleUnit'), 0);
      tip.putUnitDouble(sTID('roundness'), sTID('percentUnit'), 100);
      tip.putUnitDouble(sTID('spacing'), sTID('percentUnit'), 10);
      tip.putBoolean(sTID('interpolation'), true);
      var options = brushOptions();
      options.putObject(sTID('brush'), sTID('computedBrush'), tip);
      options.putInteger(sTID('opacity'), 100);
      options.putInteger(sTID('flow'), 100);
      options.putEnumerated(sTID('mode'), sTID('blendMode'), sTID('normal'));
      var off = ['useTipDynamics', 'useScatter', 'useTexture', 'useColorDynamics', 'usePaintDynamics', 'wetEdges', 'noise', 'usePressureOverridesSize', 'usePressureOverridesOpacity'];
      for (var o = 0; o < off.length; o++) options.putBoolean(sTID(off[o]), false);
      var dual = new ActionDescriptor();
      dual.putBoolean(sTID('useDualBrush'), false);
      options.putObject(sTID('dualBrush'), sTID('dualBrush'), dual);
      setBrushOptions(options);
    }
    function strokeWorkPath(lines, closed) {
      var workPath = new ActionReference();
      workPath.putProperty(sTID('path'), sTID('workPath'));
      var desc = new ActionDescriptor();
      desc.putReference(sTID('null'), workPath);
      desc.putObject(sTID('to'), sTID('pathClass'), __mcp_pathDesc(lines, closed));
      executeAction(sTID('set'), desc, DialogModes.NO);
      var current = new ActionReference();
      current.putEnumerated(sTID('path'), sTID('ordinal'), sTID('targetEnum'));
      var stroke = new ActionDescriptor();
      stroke.putReference(sTID('null'), current);
      stroke.putClass(sTID('using'), sTID('paintbrushTool'));
      executeAction(sTID('stroke'), stroke, DialogModes.NO);
    }

    var runs = [${runs.join(',\n')}];
    var warnings = [];
    ${HIDDEN_PARENT_WARNING}
    if (__mcp_keepWorkPath(doc)) warnings.push(${jsStringLiteral(KEPT_WORK_PATH_WARNING)});
    var userTool = app.currentTool;
    var userColor = app.foregroundColor;
    var layer;
    selectBrush();
    var userBrush = brushOptions();
    try {
      __mcp_withoutSelection(doc, function () {
        // artLayers.add() would leave the group or artboard of the active layer.
        var layerRef = new ActionReference();
        layerRef.putClass(sTID('layer'));
        var newLayer = new ActionDescriptor();
        newLayer.putReference(sTID('null'), layerRef);
        executeAction(sTID('make'), newLayer, DialogModes.NO);
        layer = doc.activeLayer;
        layer.name = ${jsStringLiteral(layerNameArg(args) || 'Brush strokes')};
        for (var r = 0; r < runs.length; r++) {
          setRoundBrush(runs[r][0]);
          var color = new SolidColor();
          color.rgb.red = runs[r][1][0];
          color.rgb.green = runs[r][1][1];
          color.rgb.blue = runs[r][1][2];
          app.foregroundColor = color;
          strokeWorkPath(runs[r][3], runs[r][2]);
          __mcp_dropWorkPath(doc);
        }
      });
    } finally {
      __mcp_dropWorkPath(doc);
      app.foregroundColor = userColor;
      setBrushOptions(userBrush);
      app.currentTool = userTool;
    }
    if (${opacity} !== 100) layer.opacity = ${opacity};
    var bounds = __mcp_boundsPx(layer);
    if (bounds.width === 0) warnings.push('Nothing was drawn inside the canvas.');
    var details = { layer_name: layer.name, strokes: ${count}, bounds: bounds };
    if (warnings.length) details.warnings = warnings;
    return {
      ok: true,
      summary: 'Drew ${count} stroke(s) on "' + layer.name + '"',
      created_layer_ids: [layer.id],
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: details
    };
  `;
  return executeRecipe(connection, 'Draw Strokes', body, heavyScriptTimeoutMs());
}

function parseStrokes(args: Record<string, unknown>): Batch[] {
  const { strokes } = args;
  if (!Array.isArray(strokes) || strokes.length === 0) throw new Error('strokes needs at least one stroke.');
  if (strokes.length > MAX_STROKES) throw new Error(`strokes takes at most ${MAX_STROKES} strokes.`);
  const base: Brush = {
    size: parseSize(args.size, 'size') ?? 8,
    color: parseColor(args.color, 'color') ?? [0, 0, 0],
  };

  const batches: Batch[] = [];
  let total = 0;
  for (const [i, item] of strokes.entries()) {
    const stroke = (item ?? {}) as Record<string, unknown>;
    const label = `strokes[${i}]`;
    if (!Array.isArray(stroke.points) || stroke.points.length < 2) {
      throw new Error(`${label}.points needs at least 2 points.`);
    }
    total += stroke.points.length;
    if (total > MAX_POINTS) throw new Error(`A drawing takes at most ${MAX_POINTS} points in one call.`);
    const points = stroke.points.map((point: Record<string, unknown> | null, p): Point => {
      const { x, y } = point ?? {};
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x + y)) {
        throw new Error(`${label}.points[${p}] needs x and y.`);
      }
      return [x, y];
    });
    const closed = stroke.closed === true;
    const line = args.smooth === false ? polygonPoints(points) : smoothPoints(points, closed);
    const size = parseSize(stroke.size, `${label}.size`) ?? base.size;
    const color = parseColor(stroke.color, `${label}.color`) ?? base.color;

    const last = batches[batches.length - 1];
    if (last && last.size === size && last.closed === closed && String(last.color) === String(color)) {
      last.lines.push(line);
    } else {
      batches.push({ size, color, closed, lines: [line] });
    }
  }
  return batches;
}

function parseSize(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !(value >= 1 && value <= 5000)) {
    throw new Error(`${label} must be between 1 and 5000.`);
  }
  return value;
}

function parseColor(value: unknown, label: string): Brush['color'] | undefined {
  if (value === undefined || value === null) return undefined;
  const { red, green, blue } = value as Record<string, unknown>;
  const color = [red, green, blue];
  if (!color.every((part) => typeof part === 'number' && part >= 0 && part <= 255)) {
    throw new Error(`${label} needs red, green and blue between 0 and 255.`);
  }
  return color as Brush['color'];
}
