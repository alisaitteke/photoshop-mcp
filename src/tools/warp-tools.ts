import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import {
  displacementSteps,
  type DisplacementStep,
  type LocalWarp,
} from '../lib/displacement-map.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { atomicFailureFromError, parseSnippetResult, runSnippet } from './atomic-shared.js';
import { fileLiteral } from './batch/_shared.js';
import {
  failExpression,
  invalidArguments,
  LAYER_NAME_SCHEMA,
  layerNameArg,
  onTargetLayer,
} from './layer-target.js';
import { clampInt, executeRecipe, heavyScriptTimeoutMs } from './recipes/_shared.js';

/** Tool value → [Action Manager style, DOM WarpStyle for live text]. */
const WARP_STYLES = {
  arc: ['warpArc', 'ARC'],
  arc_lower: ['warpArcLower', 'ARCLOWER'],
  arc_upper: ['warpArcUpper', 'ARCUPPER'],
  arch: ['warpArch', 'ARCH'],
  bulge: ['warpBulge', 'BULGE'],
  shell_lower: ['warpShellLower', 'SHELLLOWER'],
  shell_upper: ['warpShellUpper', 'SHELLUPPER'],
  flag: ['warpFlag', 'FLAG'],
  wave: ['warpWave', 'WAVE'],
  fish: ['warpFish', 'FISH'],
  rise: ['warpRise', 'RISE'],
  fisheye: ['warpFisheye', 'FISHEYE'],
  inflate: ['warpInflate', 'INFLATE'],
  squeeze: ['warpSqueeze', 'SQUEEZE'],
  twist: ['warpTwist', 'TWIST'],
} as const;
type WarpStyleName = keyof typeof WARP_STYLES;

const MAX_EDITS = 50;
const MAX_STEPS = 200;
/** A longer push smears the picture instead of moving it. */
const MAX_PUSH_RADII = 4;

export function createWarpTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_warp_layer',
        description:
          'Bend a whole layer with one of the Photoshop warp presets: arc, flag, wave, bulge, fisheye, twist and more.\n\n' +
          'Users often say: curve this text, wrap the label around the bottle, make the flag wave, "yazıyı kavisli yap", 变形.\n\n' +
          'Use when: the whole layer should bend.\n' +
          'Do NOT use when: only a part should move or grow, such as a face or a waist — use photoshop_liquify.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, style, bend, editable, bounds } }.\n' +
          'Preconditions: active document and a pixel, text, shape or Smart Object layer. Side effects: text and Smart Objects stay editable, and a new call on them replaces the bend of text; a pixel layer is changed for good, so convert it with photoshop_convert_to_smart_object first to keep the original. One history step.',
        inputSchema: {
          type: 'object',
          properties: {
            style: { type: 'string', enum: Object.keys(WARP_STYLES) },
            bend: {
              type: 'integer',
              description: 'Percent. Negative bends the other way.',
              minimum: -100,
              maximum: 100,
              default: 50,
            },
            horizontal_distortion: { type: 'integer', minimum: -100, maximum: 100, default: 0 },
            vertical_distortion: { type: 'integer', minimum: -100, maximum: 100, default: 0 },
            orientation: {
              type: 'string',
              enum: ['horizontal', 'vertical'],
              default: 'horizontal',
            },
            ...LAYER_NAME_SCHEMA,
          },
          required: ['style'],
        },
      },
      handler: async (args) => warpLayer(connection, args),
    },
    {
      tool: {
        name: 'photoshop_liquify',
        description:
          'Push, enlarge or shrink round areas of a layer, like the Forward Warp, Bloat and Pucker brushes of Liquify.\n\n' +
          'Users often say: slim the face, bigger eyes, smaller nose, narrow the waist, lift the hair, "yüzü incelt", 液化, 瘦脸.\n\n' +
          'Use when: a part of the picture should change shape. Look at the picture first (photoshop_get_preview) and convert its pixels to document pixels.\n' +
          'Do NOT use when: the whole layer should bend — use photoshop_warp_layer.\n\n' +
          'Keep faces natural: radius about half of the feature, moves of 2 to 5% of the face width, strength 15 to 40. To slim a face, push both cheeks inwards.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, edits, worked_on_copy } }.\n' +
          'Preconditions: active document with 8 or 16 bits per channel; not a group or adjustment layer. Side effects: changes the pixels of a pixel layer, and a linked mask moves with them, so cut-outs keep their edge. Text, shapes and Smart Objects are kept, hidden, and a pixel copy named "<layer> (liquify)" is changed instead; a later call on the same layer goes on with that copy. The active selection is ignored and kept. One history step.',
        inputSchema: {
          type: 'object',
          properties: {
            edits: {
              type: 'array',
              description: 'Applied in order.',
              minItems: 1,
              maxItems: MAX_EDITS,
              items: {
                type: 'object',
                properties: {
                  type: {
                    type: 'string',
                    enum: ['push', 'bloat', 'pucker'],
                    description:
                      'push moves the area by dx, dy; bloat enlarges it; pucker shrinks it.',
                  },
                  x: { type: 'number', description: 'Center, document pixels' },
                  y: { type: 'number', description: 'Center, document pixels' },
                  radius: {
                    type: 'number',
                    description: 'Pixels. The effect fades to nothing at this distance.',
                    minimum: 5,
                  },
                  dx: {
                    type: 'number',
                    description: 'push only: pixels to the right. At most 4 times the radius.',
                  },
                  dy: { type: 'number', description: 'push only: pixels down' },
                  strength: {
                    type: 'number',
                    description: 'bloat and pucker only, percent. Default 30.',
                    minimum: 1,
                    maximum: 100,
                  },
                },
                required: ['type', 'x', 'y', 'radius'],
              },
            },
            ...LAYER_NAME_SCHEMA,
          },
          required: ['edits'],
        },
      },
      handler: async (args) => liquify(connection, args),
    },
  ];
}

async function warpLayer(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const style = args.style as WarpStyleName;
  if (typeof style !== 'string' || !(style in WARP_STYLES)) {
    return invalidArguments(`style must be one of ${Object.keys(WARP_STYLES).join(', ')}.`);
  }
  const [actionStyle, textStyle] = WARP_STYLES[style];
  const bend = clampInt(args.bend, -100, 100, 50);
  const horizontal = clampInt(args.horizontal_distortion, -100, 100, 0);
  const vertical = clampInt(args.vertical_distortion, -100, 100, 0);
  const orientation = args.orientation === 'vertical' ? 'vertical' : 'horizontal';

  const work = `
    var layer = target.layer;
    if (layer.typename === 'LayerSet') {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" is a group. Convert it to a Smart Object first.'`, 'photoshop_convert_to_smart_object')}
    }
    if (layer.isBackgroundLayer) {
      layer.isBackgroundLayer = false;
      layer = target.layer = doc.activeLayer;
    }
    var isText = layer.kind === LayerKind.TEXT;
    __mcp_withoutSelection(doc, function () {
      if (isText) {
        var item = layer.textItem;
        item.warpStyle = WarpStyle.${textStyle};
        item.warpBend = ${bend};
        item.warpHorizontalDistortion = ${horizontal};
        item.warpVerticalDistortion = ${vertical};
        item.warpDirection = Direction.${orientation.toUpperCase()};
        return;
      }
      var warp = new ActionDescriptor();
      warp.putEnumerated(sTID('warpStyle'), sTID('warpStyle'), sTID('${actionStyle}'));
      warp.putDouble(sTID('warpValue'), ${bend});
      warp.putDouble(sTID('warpPerspective'), ${horizontal});
      warp.putDouble(sTID('warpPerspectiveOther'), ${vertical});
      warp.putEnumerated(sTID('warpRotate'), sTID('orientation'), sTID('${orientation}'));
      var desc = new ActionDescriptor();
      desc.putReference(sTID('null'), __mcp_layerRef());
      desc.putEnumerated(sTID('freeTransformCenterState'), sTID('quadCenterState'), sTID('QCSAverage'));
      desc.putObject(sTID('warp'), sTID('warp'), warp);
      executeAction(sTID('transform'), desc, DialogModes.NO);
    });
    var b = layer.bounds;
    return {
      ok: true,
      summary: 'Warped "' + layer.name + '" (${style})',
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: {
        layer_name: layer.name,
        style: '${style}',
        bend: ${bend},
        editable: isText || layer.kind === LayerKind.SMARTOBJECT,
        bounds: {
          left: Math.round(b[0].as('px')),
          top: Math.round(b[1].as('px')),
          right: Math.round(b[2].as('px')),
          bottom: Math.round(b[3].as('px'))
        }
      }
    };
  `;
  return executeRecipe(
    connection,
    'Warp Layer',
    onTargetLayer(layerNameArg(args), work),
    heavyScriptTimeoutMs()
  );
}

async function liquify(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const edits = parseEdits(args.edits);
  if (typeof edits === 'string') return invalidArguments(edits);

  let canvas: { width: number; height: number };
  try {
    const raw = await runSnippet(
      connection,
      `
      if (app.documents.length === 0) throw new Error('No active document');
      return { width: app.activeDocument.width.as('px'), height: app.activeDocument.height.as('px') };
    `
    );
    canvas = parseSnippetResult(raw) as typeof canvas;
    if (!canvas) throw new Error(`Unparseable document size: ${String(raw)}`);
  } catch (error) {
    return atomicFailureFromError(error);
  }

  const steps: DisplacementStep[] = [];
  for (const [i, edit] of edits.entries()) {
    const added = displacementSteps(edit, canvas);
    if (added.length === 0) {
      return invalidArguments(
        `edits[${i}] lies outside the canvas (${canvas.width} x ${canvas.height} px).`
      );
    }
    steps.push(...added);
    if (steps.length > MAX_STEPS) {
      return invalidArguments('Too much work for one call. Split the edits over several calls.');
    }
  }

  let dir: string | undefined;
  let runs: string[];
  try {
    dir = await mkdtemp(join(tmpdir(), 'photoshop-mcp-liquify-'));
    runs = [];
    for (const [i, { box, map, scaleX, scaleY }] of steps.entries()) {
      const file = join(dir, `${i}.psd`);
      await writeFile(file, map);
      runs.push(`[new File(${fileLiteral(file)}), ${JSON.stringify(box)}, ${scaleX}, ${scaleY}]`);
    }
  } catch (error) {
    if (dir) await rm(dir, { recursive: true, force: true });
    return atomicFailureFromError(error);
  }

  const work = `
    var layer = target.layer;
    if (layer.typename === 'LayerSet') {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" is a group. Pick a layer inside it.'`)}
    }
    if (doc.bitsPerChannel === BitsPerChannelType.THIRTYTWO) {
      ${failExpression('unsupported_color_mode', `'Liquify edits do not work in 32-bit documents.'`, 'photoshop_get_state')}
    }
    var copyable = [LayerKind.SMARTOBJECT, LayerKind.TEXT, LayerKind.SOLIDFILL, LayerKind.GRADIENTFILL, LayerKind.PATTERNFILL];
    var copied = false;
    for (var k = 0; k < copyable.length; k++) if (layer.kind === copyable[k]) copied = true;
    if (!copied && layer.kind !== LayerKind.NORMAL) {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" (' + String(layer.kind) + ') has no pixels to move. Pick the photo layer.'`)}
    }
    if (copied) {
      var copyName = layer.name + ' (liquify)';
      // An earlier call left the original hidden below its copy: go on with that copy.
      var copy = wasHidden ? __mcp_findLayer(doc, copyName) : null;
      if (!copy || copy.kind !== LayerKind.NORMAL) {
        copy = layer.duplicate();
        doc.activeLayer = copy;
        copy.rasterize(RasterizeType.ENTIRELAYER);
        copy = doc.activeLayer;
        copy.name = copyName;
      }
      doc.activeLayer = copy;
      layer.visible = false;
      target.keepOriginal = true;
      layer = target.layer = copy;
    }
    var runs = [${runs.join(', ')}];
    __mcp_withoutSelection(doc, function () {
      for (var r = 0; r < runs.length; r++) {
        // Without its map the filter would open a file dialog.
        if (!runs[r][0].exists) throw new Error('A displacement map is missing from the temp folder.');
        var box = runs[r][1];
        doc.selection.select([[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]]);
        layer.applyDisplace(runs[r][2], runs[r][3], DisplacementMapType.STRETCHTOFIT, UndefinedAreas.REPEATEDGEPIXELS, runs[r][0]);
        doc.selection.deselect();
      }
    });
    return {
      ok: true,
      summary: 'Applied ${edits.length} liquify edit(s) to "' + layer.name + '"',
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: { layer_name: layer.name, edits: ${edits.length}, worked_on_copy: copied }
    };
  `;
  const result = await executeRecipe(
    connection,
    'Liquify',
    onTargetLayer(layerNameArg(args), work),
    heavyScriptTimeoutMs()
  );
  // After a timeout the script may still be running, and it needs its maps.
  const answer = parseSnippetResult((result.content[0] as { text: string }).text);
  if (answer?.code !== 'recipe_exception') await rm(dir, { recursive: true, force: true });
  return result;
}

function parseEdits(value: unknown): LocalWarp[] | string {
  if (!Array.isArray(value) || value.length === 0) return 'edits needs at least one entry.';
  if (value.length > MAX_EDITS) return `edits takes at most ${MAX_EDITS} entries.`;
  const edits: LocalWarp[] = [];
  for (const [i, item] of value.entries()) {
    const edit = (item ?? {}) as Record<string, unknown>;
    const { type } = edit;
    if (type !== 'push' && type !== 'bloat' && type !== 'pucker') {
      return `edits[${i}].type must be push, bloat or pucker.`;
    }
    const numbers: Record<string, unknown> = { x: edit.x, y: edit.y, radius: edit.radius };
    if (type === 'push') Object.assign(numbers, { dx: edit.dx ?? 0, dy: edit.dy ?? 0 });
    else numbers.strength = edit.strength ?? 30;
    for (const [key, number] of Object.entries(numbers)) {
      if (typeof number !== 'number' || !Number.isFinite(number)) {
        return `edits[${i}].${key} must be a number.`;
      }
    }
    const { radius, dx, dy, strength } = numbers as Record<string, number>;
    if (radius < 5) return `edits[${i}].radius must be at least 5.`;
    if (type === 'push' && dx === 0 && dy === 0) return `edits[${i}] needs dx or dy.`;
    if (type === 'push' && Math.hypot(dx, dy) > MAX_PUSH_RADII * radius) {
      return `edits[${i}] moves too far for its radius. Stay within ${MAX_PUSH_RADII} times the radius.`;
    }
    if (type !== 'push' && !(strength >= 1 && strength <= 100)) {
      return `edits[${i}].strength must be between 1 and 100.`;
    }
    edits.push({ type, ...numbers } as LocalWarp);
  }
  return edits;
}
