import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { PhotoshopAPIFactory } from '../api/photoshop-api.js';
import { ExtendScriptSnippets } from '../api/extendscript.js';
import {
  LAYER_KIND_FILTER_NAMES,
  layerListingScript,
  type LayerKindFilter,
  type LayerListingOptions,
} from '../api/layer-listing.js';
import { atomicFailure, atomicFailureFromError, atomicSuccess, parseSnippetResult } from './atomic-shared.js';
import type { PhotoshopErrorCode } from '../errors/envelope.js';
import {
  emitTextStyleLiteral,
  hasTextStyle,
  parseTextStyleArgs,
  startsRightToLeft,
} from './text-style-options.js';

const DEFAULT_LAYER_LIMIT = 200;
const MAX_LAYER_LIMIT = 500;

export function createLayerTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_create_layer',
        description:
          'Create a new empty layer above the active layer.\n\n' +
          'Use when: user needs a blank layer for painting, fills, or stacking content.\n' +
          'Do NOT use when: adding text — use photoshop_create_text_layer.\n\n' +
          'Returns: created layer name and context.\n' +
          'Preconditions: active document. Side effects: adds layer to history.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Name for the new layer (optional)',
            },
          },
        },
      },
      handler: async (args) => createLayer(connection, args),
    },
    {
      tool: {
        name: 'photoshop_delete_layer',
        description:
          'Delete the active layer, including its pixels, mask, and effects.\n\n' +
          'Use when: the user wants that layer removed from the stack.\n' +
          'Do NOT use when: it should only be hidden — use photoshop_set_layer_visibility.\n' +
          'Do NOT use when: only the mask should go — use photoshop_delete_layer_mask.\n' +
          'Do NOT use when: the whole stack should collapse — use photoshop_flatten_image.\n\n' +
          'Returns: confirmation that the layer was deleted.\n' +
          'Preconditions: active document and a deletable active layer. Side effects: destroys the layer. Reversible with photoshop_undo while history holds it.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      handler: async () => deleteLayer(connection),
    },
    {
      tool: {
        name: 'photoshop_create_text_layer',
        description:
          'Create a text layer with content, position, font, and optional typography (tracking, leading, paragraph box, alignment, color).\n\n' +
          'Users often say: add title, letter spacing, line height, text box, 字间距, 行高, 排版.\n\n' +
          'Use when: adding labels, titles, or typography to the design.\n' +
          'Do NOT use when: editing existing text — use photoshop_update_text_content / photoshop_set_text_style.\n' +
          'Do NOT use execute_script for tracking/leading/box — pass those fields here.\n\n' +
          'Returns: JSON { ok, summary, details: { layerName, text, style, context } }.\n' +
          'Use photoshop_list_fonts to discover font names; photoshop_set_text_font / photoshop_set_text_style to change later.\n' +
          'Preconditions: active document. Side effects: adds text layer.',
        inputSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'Text content',
            },
            x: {
              type: 'number',
              description: 'X position in pixels (default: 100)',
              default: 100,
            },
            y: {
              type: 'number',
              description: 'Y position in pixels (default: 100)',
              default: 100,
            },
            fontSize: {
              type: 'number',
              description: 'Font size in points (default: 24)',
              default: 24,
            },
            fontName: {
              type: 'string',
              description:
                'Optional font display or PostScript name (resolved via app.fonts; see photoshop_list_fonts)',
            },
            tracking: {
              type: 'number',
              description: 'Character spacing in 1/1000 em (−1000 to 10000). Photoshop tracking.',
            },
            leading: {
              type: 'number',
              description: 'Line height in points. Sets auto_leading false.',
              minimum: 0.1,
            },
            auto_leading: {
              type: 'boolean',
              description: 'Use Photoshop auto leading (ignores leading when true)',
            },
            kind: {
              type: 'string',
              enum: ['point', 'paragraph'],
              description: 'point = single-line; paragraph = wrapped text box (default point unless box_width/height set)',
            },
            box_width: {
              type: 'number',
              description: 'Paragraph text box width in pixels (implies kind=paragraph)',
              minimum: 1,
            },
            box_height: {
              type: 'number',
              description: 'Paragraph text box height in pixels (implies kind=paragraph)',
              minimum: 1,
            },
            alignment: {
              type: 'string',
              enum: [
                'LEFT',
                'CENTER',
                'RIGHT',
                'LEFTJUSTIFIED',
                'CENTERJUSTIFIED',
                'RIGHTJUSTIFIED',
                'FULLYJUSTIFIED',
              ],
              description: 'Paragraph/point justification',
            },
            direction: {
              type: 'string',
              enum: ['ltr', 'rtl'],
              description:
                'Reading direction of the paragraphs. Default: rtl for text that starts in Arabic, Hebrew or another right-to-left script.',
            },
            red: { type: 'number', description: 'Text color red 0–255', minimum: 0, maximum: 255 },
            green: { type: 'number', description: 'Text color green 0–255', minimum: 0, maximum: 255 },
            blue: { type: 'number', description: 'Text color blue 0–255', minimum: 0, maximum: 255 },
          },
          required: ['text'],
        },
      },
      handler: async (args) => createTextLayer(connection, args),
    },
    {
      tool: {
        name: 'photoshop_fill_layer',
        description:
          'Fill the active layer with a solid RGB color. If a selection exists, only that region is filled and the selection stays; otherwise the whole layer is filled and the selection is cleared.\n\n' +
          'Use when: a flat color fill on the active layer or on the current selection.\n' +
          'Do NOT use when: a new empty layer is needed first — use photoshop_create_layer, then this.\n' +
          'Do NOT use when: the fill should be a two-color gradient — use photoshop_fill_gradient.\n' +
          'Do NOT use when: the selection should be filled with surrounding content — use photoshop_content_aware_fill.\n' +
          'Do NOT use when: the active layer is text — rasterize with photoshop_rasterize_layer first, or recolor type with photoshop_set_text_color.\n' +
          'A smart object is rasterized in place and then filled. No extra layer is created.\n\n' +
          'When only the selection may change, pass require_selection: true. Without it, a selection that turned out empty means the whole layer is filled.\n\n' +
          'Returns: the RGB color applied and whether it went to the selection or the whole layer.\n' +
          'Preconditions: active document and an unlocked non-text layer. Side effects: overwrites those pixels. The same color on the same pixels is idempotent. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            red: {
              type: 'number',
              description: 'Red component (0-255)',
              minimum: 0,
              maximum: 255,
            },
            green: {
              type: 'number',
              description: 'Green component (0-255)',
              minimum: 0,
              maximum: 255,
            },
            blue: {
              type: 'number',
              description: 'Blue component (0-255)',
              minimum: 0,
              maximum: 255,
            },
            require_selection: {
              type: 'boolean',
              description: 'Fail instead of filling the whole layer when nothing is selected.',
              default: false,
            },
          },
          required: ['red', 'green', 'blue'],
        },
      },
      handler: async (args) => fillLayer(connection, args),
    },
    {
      tool: {
        name: 'photoshop_fill_gradient',
        description:
          'Paint a two-color linear gradient on the active layer pixels, or add it as an editable gradient layer.\n\n' +
          'Use when: the user asks for a color gradient, blend, or "mavi yeşil" style ramp on a layer.\n' +
          'Do NOT use when: a flat color is enough — use photoshop_fill_layer.\n' +
          'Do NOT use when: the gradient should fade the layer into the background — use photoshop_recipe_gradient_fade.\n' +
          'Do NOT use when: you would write ExtendScript. Document.gradients does not exist.\n\n' +
          'Returns: the two colors and direction applied.\n' +
          'Preconditions: active document and, unless editable is true, an unlocked non-text layer. Side effects: overwrites those pixels, or adds one layer when editable is true; one history step. The same colors on the same pixels are idempotent. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            fromRed: { type: 'number', description: 'Start red (0-255)', minimum: 0, maximum: 255 },
            fromGreen: { type: 'number', description: 'Start green (0-255)', minimum: 0, maximum: 255 },
            fromBlue: { type: 'number', description: 'Start blue (0-255)', minimum: 0, maximum: 255 },
            toRed: { type: 'number', description: 'End red (0-255)', minimum: 0, maximum: 255 },
            toGreen: { type: 'number', description: 'End green (0-255)', minimum: 0, maximum: 255 },
            toBlue: { type: 'number', description: 'End blue (0-255)', minimum: 0, maximum: 255 },
            direction: {
              type: 'string',
              description: 'Gradient axis. Default left_to_right.',
              enum: ['left_to_right', 'right_to_left', 'top_to_bottom', 'bottom_to_top'],
            },
            editable: {
              type: 'boolean',
              description:
                'Add a gradient fill layer above the active layer instead of painting. Its colors and angle stay editable in Photoshop, and no pixels change.',
              default: false,
            },
          },
          required: ['fromRed', 'fromGreen', 'fromBlue', 'toRed', 'toGreen', 'toBlue'],
        },
      },
      handler: async (args) => fillGradient(connection, args),
    },
    {
      tool: {
        name: 'photoshop_get_layers',
        description:
          'List layers in the active document, nested groups included, in panel order (top first).\n\n' +
          'Use when: choosing a layer to edit, searching a large PSD by name or kind, or reading one group.\n' +
          'Do NOT use when: only session summary is needed — use photoshop_get_state (lighter).\n\n' +
          `One call returns up to ${DEFAULT_LAYER_LIMIT} layers. When has_more is true, call again with offset = next_offset and the same filters. ` +
          'On a large document, narrow first: max_depth 1 for the outline, then group_id, name_contains or kind.\n\n' +
          'Returns: layerCount (whole document), total (after filters), returned, has_more, next_offset, layers, context. ' +
          'Each layer has id, name, parent_id, depth, kind, visible, opacity, blendMode, is_artboard; nested layers add parent_path, groups add child_count. ' +
          'clipped, locked and is_background appear only when true. visible is the layer\'s own switch, so a visible layer in a hidden group is still hidden.\n' +
          'Preconditions: active document. Side effects: none.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: {
              type: 'integer',
              description: `Most layers to return in this call (default ${DEFAULT_LAYER_LIMIT}, max ${MAX_LAYER_LIMIT})`,
              minimum: 1,
              maximum: MAX_LAYER_LIMIT,
              default: DEFAULT_LAYER_LIMIT,
            },
            offset: {
              type: 'integer',
              description: 'Matching layers to skip. Pass next_offset from the previous call (default 0)',
              minimum: 0,
              default: 0,
            },
            name_contains: {
              type: 'string',
              description: 'Only layers whose name contains this text, ignoring case',
            },
            kind: {
              type: 'string',
              enum: LAYER_KIND_FILTER_NAMES,
              description: 'Only layers of this kind. group leaves out artboards',
            },
            group_id: {
              type: 'integer',
              description: 'Only layers inside the group or artboard with this layer id, at any depth',
            },
            group_name: {
              type: 'string',
              description:
                'Same as group_id, by exact name (case-sensitive). Fails if several groups share the name',
            },
            max_depth: {
              type: 'integer',
              description:
                'How many levels to list: 1 = top level only, or only direct children when a group is given',
              minimum: 1,
            },
          },
        },
      },
      handler: async (args) => getLayers(connection, args),
    },
    {
      tool: {
        name: 'photoshop_select_layer_by_name',
        description:
          'Select the active layer by exact name, including layers inside groups.\n\n' +
          'Use when: a transform or property tool must target a named layer (photoshop_scale_layer, etc.).\n' +
          'Do NOT use when: the layer is already active — check photoshop_get_state first.\n\n' +
          'Returns: selected, layerName, kind, bounds (best-effort), context.\n' +
          'First depth-first name match wins when duplicate names exist in different groups.\n' +
          'Preconditions: active document. Side effects: changes active layer.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Exact layer name (case-sensitive)',
            },
          },
          required: ['name'],
        },
      },
      handler: async (args) => selectLayerByName(connection, args),
    },
  ];
}

async function createLayer(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const name = args.name as string | undefined;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.newLayer(name);
    await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Layer created${name ? `: ${name}` : ''}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error creating layer: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function deleteLayer(connection: PhotoshopConnection): Promise<ToolResult> {
  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.deleteLayer();
    await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: 'Layer deleted successfully',
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error deleting layer: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function createTextLayer(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const text = args.text as string;
  if (typeof text !== 'string' || text.length === 0) {
    return atomicFailure({
      ok: false,
      code: 'invalid_arguments',
      message: 'text is required',
    });
  }
  const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : 100;
  const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : 100;
  const fontSize = typeof args.fontSize === 'number' && Number.isFinite(args.fontSize) ? args.fontSize : 24;
  const fontName = typeof args.fontName === 'string' && args.fontName.trim() ? args.fontName.trim() : undefined;
  const parsed = parseTextStyleArgs(args, { requireSome: false });
  if (parsed.error) return atomicFailure(parsed.error);
  if (!parsed.style.direction && startsRightToLeft(text)) parsed.style.direction = 'rtl';

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const styleLiteral = hasTextStyle(parsed.style) ? emitTextStyleLiteral(parsed.style) : '{}';
    const raw = await api.executeScript(
      ExtendScriptSnippets.createTextLayer(text, x, y, fontSize, fontName, styleLiteral)
    );
    const details = parseSnippetResult(raw) ?? { text, position: { x, y }, fontSize, font: fontName };
    return atomicSuccess(
      `Text layer created: "${text}" at (${x}, ${y})${fontName ? ` with font ${fontName}` : ''}`,
      details,
      'photoshop_get_preview'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function fillLayer(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const red = args.red as number;
  const green = args.green as number;
  const blue = args.blue as number;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.fillLayer(red, green, blue, args.require_selection === true);
    const area = parseSnippetResult(await api.executeScript(script))?.filled_area;

    return {
      content: [
        {
          type: 'text' as const,
          text: `${area === 'selection' ? 'Selection' : 'Whole layer'} filled with RGB(${red}, ${green}, ${blue})`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error filling layer: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

function colorByte(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a number from 0 to 255`);
  }
  return Math.max(0, Math.min(255, Math.round(value)));
}

async function fillGradient(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  let fromRed: number;
  let fromGreen: number;
  let fromBlue: number;
  let toRed: number;
  let toGreen: number;
  let toBlue: number;
  try {
    fromRed = colorByte(args.fromRed, 'fromRed');
    fromGreen = colorByte(args.fromGreen, 'fromGreen');
    fromBlue = colorByte(args.fromBlue, 'fromBlue');
    toRed = colorByte(args.toRed, 'toRed');
    toGreen = colorByte(args.toGreen, 'toGreen');
    toBlue = colorByte(args.toBlue, 'toBlue');
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error filling gradient: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
  const direction =
    args.direction === 'right_to_left' ||
    args.direction === 'top_to_bottom' ||
    args.direction === 'bottom_to_top'
      ? args.direction
      : 'left_to_right';

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();
    if (args.editable === true) {
      const angles = { left_to_right: 0, right_to_left: 180, top_to_bottom: -90, bottom_to_top: 90 };
      const created = await api.executeScript(
        ExtendScriptSnippets.createGradientFillLayer(
          [
            { position: 0, red: fromRed, green: fromGreen, blue: fromBlue },
            { position: 100, red: toRed, green: toGreen, blue: toBlue },
          ],
          angles[direction]
        )
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: `Editable gradient layer "${String(parseSnippetResult(created)?.layer_name)}" created, RGB(${fromRed}, ${fromGreen}, ${fromBlue}) to RGB(${toRed}, ${toGreen}, ${toBlue}) ${direction}`,
          },
        ],
      };
    }
    const script = ExtendScriptSnippets.fillLinearGradient(
      fromRed,
      fromGreen,
      fromBlue,
      toRed,
      toGreen,
      toBlue,
      direction
    );
    await api.executeScript(script);
    return {
      content: [
        {
          type: 'text' as const,
          text: `Layer filled with gradient RGB(${fromRed}, ${fromGreen}, ${fromBlue}) to RGB(${toRed}, ${toGreen}, ${toBlue}) ${direction}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error filling gradient: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

type ParsedLayerQuery = { ok: true; options: LayerListingOptions } | { ok: false; message: string };

function parseLayerQuery(args: Record<string, unknown>): ParsedLayerQuery {
  const errors: string[] = [];
  // Some hosts send every declared property, with null or "" for the unused ones.
  const given = (key: string) => (args[key] === null || args[key] === '' ? undefined : args[key]);
  const integer = (key: string, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const value = given(key);
    if (value === undefined) return undefined;
    if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value;
    errors.push(
      max === Number.MAX_SAFE_INTEGER
        ? `${key} must be an integer of at least ${min}`
        : `${key} must be an integer from ${min} to ${max}`
    );
    return undefined;
  };
  const text = (key: string) => {
    const value = given(key);
    if (value === undefined || typeof value === 'string') return value;
    errors.push(`${key} must be a string`);
    return undefined;
  };

  const kind = text('kind');
  if (kind !== undefined && !(LAYER_KIND_FILTER_NAMES as string[]).includes(kind)) {
    errors.push(`kind must be one of ${LAYER_KIND_FILTER_NAMES.join(', ')}`);
  }
  const options: LayerListingOptions = {
    limit: integer('limit', 1, MAX_LAYER_LIMIT) ?? DEFAULT_LAYER_LIMIT,
    offset: integer('offset', 0) ?? 0,
    nameContains: text('name_contains'),
    kind: kind as LayerKindFilter | undefined,
    groupId: integer('group_id', 1),
    groupName: text('group_name'),
    maxDepth: integer('max_depth', 1),
  };
  if (options.groupId !== undefined && options.groupName !== undefined) {
    errors.push('pass group_id or group_name, not both');
  }
  return errors.length > 0 ? { ok: false, message: errors.join('; ') } : { ok: true, options };
}

function layerPageHeading(page: Record<string, unknown>): string {
  const { offset, returned, total } = page as Record<string, number>;
  if (returned === 0 && offset > 0) return `No layers at offset ${offset}; ${total} match.`;
  if (!page.has_more && offset === 0) return 'Layers:';
  const range = `Layers ${offset + 1}-${offset + returned} of ${total}.`;
  return page.has_more ? `${range} More remain: call again with offset ${page.next_offset}.` : range;
}

async function getLayers(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const query = parseLayerQuery(args ?? {});
  if (!query.ok) {
    return atomicFailure({ ok: false, code: 'invalid_arguments', message: query.message });
  }

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const page = parseSnippetResult(await api.executeScript(layerListingScript(query.options)));
    if (!page) {
      throw new Error('Photoshop returned an unreadable layer list');
    }
    if (page.ok === false) {
      return atomicFailure({
        ok: false,
        code: page.code as PhotoshopErrorCode,
        message: String(page.message),
        suggested_next_tool: 'photoshop_get_layers',
      });
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: `${layerPageHeading(page)}\n${JSON.stringify(page)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error getting layers: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function selectLayerByName(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const name = args.name as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.selectLayerByName(name);
    const result = await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Layer selected:\n${JSON.stringify(result, null, 2)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error selecting layer: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}
