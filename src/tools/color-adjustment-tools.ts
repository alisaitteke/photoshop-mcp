import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { ExtendScriptSnippets } from '../api/extendscript.js';
import type { GradientStop } from '../api/gradient-snippets.js';
import {
  atomicFailure,
  atomicFailureFromError,
  atomicSuccess,
  parseSnippetResult,
  runSnippet,
} from './atomic-shared.js';

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

export function createColorAdjustmentTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_apply_lut',
        description:
          'Apply a Color Lookup (3D LUT) adjustment layer for cinematic color grading. Accepts a built-in LUT name (e.g. "Crisp_Warm.3dl", "Kodak 5218 Fuji 3510.3dl", "Moonlight.3dl") or an absolute path to a .cube/.3dl/.look file.\n\n' +
          'Users often say: cinematic grade, film look, teal and orange, apply LUT, sinematik renk.\n\n' +
          'Use when: stylistic non-destructive color grade in one step.\n' +
          'Do NOT use when: basic tonal fixes — use photoshop_adjust_curves or photoshop_auto_levels.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, lut, lut_source } }.\n' +
          'Preconditions: active document. Side effects: adds a Color Lookup adjustment layer.',
        inputSchema: {
          type: 'object',
          properties: {
            lut: {
              type: 'string',
              description:
                'Built-in LUT file name (e.g. "Crisp_Warm.3dl") or absolute path to a .cube/.3dl/.look file',
            },
          },
          required: ['lut'],
        },
      },
      handler: async (args) => applyLut(connection, args),
    },
    {
      tool: {
        name: 'photoshop_adjust_vibrance',
        description:
          'Create a Vibrance adjustment layer. Vibrance boosts muted colors while protecting skin tones.\n\n' +
          'Users often say: make colors pop (safely), boost saturation without clown look.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, vibrance, saturation } }.\n' +
          'Preconditions: active document. Side effects: adds a Vibrance adjustment layer.',
        inputSchema: {
          type: 'object',
          properties: {
            vibrance: { type: 'number', description: 'Vibrance (-100 to 100)', minimum: -100, maximum: 100, default: 40 },
            saturation: { type: 'number', description: 'Saturation (-100 to 100)', minimum: -100, maximum: 100, default: 0 },
          },
        },
      },
      handler: async (args) => adjustVibrance(connection, args),
    },
    {
      tool: {
        name: 'photoshop_adjust_exposure',
        description:
          'Create an Exposure adjustment layer (stops, offset, gamma correction).\n\n' +
          'Users often say: fix underexposed photo, brighten by a stop, gamma fix.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, exposure, offset, gamma } }.\n' +
          'Preconditions: active document. Side effects: adds an Exposure adjustment layer.',
        inputSchema: {
          type: 'object',
          properties: {
            exposure: { type: 'number', description: 'Exposure in stops (-20 to 20)', minimum: -20, maximum: 20, default: 0.5 },
            offset: { type: 'number', description: 'Offset (-0.5 to 0.5)', minimum: -0.5, maximum: 0.5, default: 0 },
            gamma: { type: 'number', description: 'Gamma correction (0.01 to 9.99)', minimum: 0.01, maximum: 9.99, default: 1 },
          },
        },
      },
      handler: async (args) => adjustExposure(connection, args),
    },
    {
      tool: {
        name: 'photoshop_apply_photo_filter',
        description:
          'Create a Photo Filter adjustment layer (warming/cooling/custom tint with density control).\n\n' +
          'Users often say: warm it up, cool it down, add a tint, golden hour look.\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, color, density } }.\n' +
          'Preconditions: active document. Side effects: adds a Photo Filter adjustment layer.',
        inputSchema: {
          type: 'object',
          properties: {
            red: { type: 'number', description: 'Filter color red (0-255); warming ≈ 236', minimum: 0, maximum: 255, default: 236 },
            green: { type: 'number', description: 'Filter color green (0-255); warming ≈ 138', minimum: 0, maximum: 255, default: 138 },
            blue: { type: 'number', description: 'Filter color blue (0-255); warming ≈ 0', minimum: 0, maximum: 255, default: 0 },
            density: { type: 'number', description: 'Filter density percent (0-100)', minimum: 0, maximum: 100, default: 25 },
            preserve_luminosity: { type: 'boolean', description: 'Preserve luminosity (default true)', default: true },
          },
        },
      },
      handler: async (args) => applyPhotoFilter(connection, args),
    },
    {
      tool: {
        name: 'photoshop_apply_gradient_map',
        description:
          'Create a Gradient Map adjustment layer (black→white by default) for duotone/B&W tonal remapping.\n\n' +
          'Users often say: duotone look, gradient map B&W, remap tones, "purple to orange duotone".\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, reverse } }.\n' +
          'Preconditions: active document. Side effects: adds a Gradient Map adjustment layer.',
        inputSchema: {
          type: 'object',
          properties: {
            colors: {
              type: 'array',
              description:
                'Colors from the darkest to the brightest tone, 2 to 10. Default: black and white. position (0-100) is optional; without it the colors are spread evenly.',
              minItems: 2,
              maxItems: 10,
              items: {
                type: 'object',
                properties: {
                  red: { type: 'number', minimum: 0, maximum: 255 },
                  green: { type: 'number', minimum: 0, maximum: 255 },
                  blue: { type: 'number', minimum: 0, maximum: 255 },
                  position: { type: 'number', minimum: 0, maximum: 100 },
                },
                required: ['red', 'green', 'blue'],
              },
            },
            reverse: { type: 'boolean', description: 'Reverse the gradient (white→black)', default: false },
          },
        },
      },
      handler: async (args) => applyGradientMap(connection, args),
    },
  ];
}

async function runAdjustmentSnippet(
  connection: PhotoshopConnection,
  script: string,
  summary: string
): Promise<ToolResult> {
  try {
    const raw = await runSnippet(connection, script);
    const parsed = parseSnippetResult(raw);
    if (!parsed) {
      return atomicFailureFromError(new Error(`Unparseable adjustment result: ${String(raw)}`));
    }
    return atomicSuccess(summary, parsed);
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function applyLut(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const lut = typeof args.lut === 'string' ? args.lut.trim() : '';
  if (!lut) {
    return atomicFailureFromError(new Error('lut parameter is required'));
  }
  return runAdjustmentSnippet(
    connection,
    ExtendScriptSnippets.applyLut(lut),
    `Color Lookup adjustment layer created (${lut})`
  );
}

async function adjustVibrance(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const vibrance = clampNumber(args.vibrance, -100, 100, 40);
  const saturation = clampNumber(args.saturation, -100, 100, 0);
  return runAdjustmentSnippet(
    connection,
    ExtendScriptSnippets.adjustVibrance(vibrance, saturation),
    `Vibrance adjustment layer created (vibrance ${vibrance}, saturation ${saturation})`
  );
}

async function adjustExposure(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const exposure = clampNumber(args.exposure, -20, 20, 0.5);
  const offset = clampNumber(args.offset, -0.5, 0.5, 0);
  const gamma = clampNumber(args.gamma, 0.01, 9.99, 1);
  return runAdjustmentSnippet(
    connection,
    ExtendScriptSnippets.adjustExposure(exposure, offset, gamma),
    `Exposure adjustment layer created (${exposure} stops)`
  );
}

async function applyPhotoFilter(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const red = clampNumber(args.red, 0, 255, 236);
  const green = clampNumber(args.green, 0, 255, 138);
  const blue = clampNumber(args.blue, 0, 255, 0);
  const density = clampNumber(args.density, 0, 100, 25);
  const preserve = args.preserve_luminosity !== false;
  return runAdjustmentSnippet(
    connection,
    ExtendScriptSnippets.applyPhotoFilter(red, green, blue, density, preserve),
    `Photo Filter adjustment layer created (density ${density}%)`
  );
}

async function applyGradientMap(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const reverse = args.reverse === true;
  const stops = parseGradientColors(args.colors);
  if (typeof stops === 'string') {
    return atomicFailure({ ok: false, code: 'invalid_arguments', message: stops });
  }
  return runAdjustmentSnippet(
    connection,
    ExtendScriptSnippets.applyGradientMap(stops, reverse),
    `Gradient Map adjustment layer created${reverse ? ' (reversed)' : ''}`
  );
}

/** Returns a message when the colors are not usable. */
function parseGradientColors(value: unknown): GradientStop[] | string {
  if (value === undefined || value === null) {
    return [
      { red: 0, green: 0, blue: 0, position: 0 },
      { red: 255, green: 255, blue: 255, position: 100 },
    ];
  }
  if (!Array.isArray(value) || value.length < 2 || value.length > 10) {
    return 'colors needs 2 to 10 colors.';
  }
  const stops: GradientStop[] = [];
  for (const [i, item] of (value as Array<Record<string, unknown> | null>).entries()) {
    const stop = { position: (i / (value.length - 1)) * 100, ...item } as unknown as GradientStop;
    const limits = { red: 255, green: 255, blue: 255, position: 100 };
    for (const [key, max] of Object.entries(limits) as Array<[keyof GradientStop, number]>) {
      if (typeof stop[key] !== 'number' || !(stop[key] >= 0 && stop[key] <= max)) {
        return `colors[${i}].${key} must be between 0 and ${max}.`;
      }
    }
    stops.push(stop);
  }
  return stops.sort((a, b) => a.position - b.position);
}
