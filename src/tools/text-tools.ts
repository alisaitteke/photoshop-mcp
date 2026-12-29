import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { PhotoshopAPIFactory } from '../api/photoshop-api.js';
import { ExtendScriptSnippets } from '../api/extendscript.js';
import { atomicFailure, atomicFailureFromError, atomicSuccess, parseSnippetResult, runSnippet } from './atomic-shared.js';
import { installUserFont } from '../platform/install-font.js';
import {
  emitTextRangesLiteral,
  emitTextStyleLiteral,
  parseTextRangesArg,
  parseTextStyleArgs,
} from './text-style-options.js';
import { textListingScript } from '../api/text-listing.js';
import { clampInt } from './recipes/_shared.js';

export function createTextTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_list_fonts',
        description:
          'List installed fonts available to Photoshop.\n\n' +
          'Use when: choosing a font for photoshop_create_text_layer or photoshop_set_text_font.\n' +
          'TextItem.font requires the PostScript name — use postScriptName from results, or pass display name to set/create tools (they resolve automatically).\n\n' +
          'Returns: fonts array ({ name, postScriptName, family, style }), total count, truncated flag.\n' +
          'First call may be slow (app.fonts.length can exceed 1000). Side effects: none.',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Optional substring filter (matches name, postScriptName, or family)',
            },
            limit: {
              type: 'number',
              description: 'Maximum fonts to return (default: 200)',
              default: 200,
              minimum: 1,
              maximum: 1000,
            },
          },
        },
      },
      handler: async (args) => listFonts(connection, args),
    },
    {
      tool: {
        name: 'photoshop_install_font',
        description:
          'Install a font file for the current user and reload Photoshop\'s font list without quitting.\n\n' +
          'Use when: photoshop_list_fonts does not include a font the user wants, and they already have the font file.\n' +
          'Does not download fonts. file_path is an absolute path to a .ttf, .otf, .ttc, or .otc.\n' +
          'macOS copies it to ~/Library/Fonts (Font Book, Current User). Windows installs it for the current user only, not for all users.\n' +
          'If Photoshop is open, this calls app.refreshFonts() so the new PostScript names are listed immediately. Do not quit Photoshop.\n\n' +
          'Fredoka Bold is the Bold named instance inside the variable font Fredoka[wdth,wght].ttf (SIL Open Font License, Google Fonts). Its PostScript name is Fredoka-Bold. There is no separate Fredoka Bold file in that release.\n\n' +
          'Returns: installed_path, post_script_names, fonts_refreshed. Side effects: writes the current-user font folder and reloads the open app\'s font list.',
        inputSchema: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description: 'Absolute path to a .ttf, .otf, .ttc, or .otc file',
            },
          },
          required: ['file_path'],
        },
      },
      handler: async (args) => installFont(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_text_font',
        description:
          'Set font family and size for active text layer.\n\n' +
          'Accepts display name (e.g. "Arial") or PostScript name (e.g. "ArialMT") — resolved via app.fonts.\n' +
          'Use photoshop_list_fonts to discover available fonts. If the font is not listed, install its file with photoshop_install_font. That reloads the open app\'s font list; do not quit Photoshop.',
        inputSchema: {
          type: 'object',
          properties: {
            fontName: {
              type: 'string',
              description: 'Font display or PostScript name (see photoshop_list_fonts)',
            },
            fontSize: {
              type: 'number',
              description: 'Font size in points (optional)',
              minimum: 1,
            },
          },
          required: ['fontName'],
        },
      },
      handler: async (args) => setTextFont(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_text_color',
        description:
          'Set one RGB color on the whole active text layer.\n\n' +
          'Use when: the entire text layer should share one color.\n' +
          'Do NOT use when: creating the layer — pass red, green, and blue on photoshop_create_text_layer.\n' +
          'Do NOT use when: only a character range should change color — use photoshop_set_text_ranges.\n' +
          'Do NOT use when: font, size, tracking, or alignment should change too — use photoshop_set_text_style.\n\n' +
          'Returns: the RGB color applied.\n' +
          'Preconditions: active document and an active text layer. Side effects: updates the text color. The same RGB is idempotent. Reversible with photoshop_undo.',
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
          },
          required: ['red', 'green', 'blue'],
        },
      },
      handler: async (args) => setTextColor(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_text_alignment',
        description:
          'Set justification on the whole active text layer (LEFT through FULLYJUSTIFIED).\n\n' +
          'Use when: the entire text layer should share one alignment.\n' +
          'Do NOT use when: creating the layer — pass `alignment` on photoshop_create_text_layer.\n' +
          'Do NOT use when: only a character range should change, or font, color, and tracking should change too — use photoshop_set_text_ranges or photoshop_set_text_style.\n\n' +
          'Returns: confirmation of the alignment.\n' +
          'Preconditions: active document and an active text layer. Side effects: updates TextItem.justification. The same alignment is idempotent. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            alignment: {
              type: 'string',
              description: 'Text alignment',
              enum: ['LEFT', 'CENTER', 'RIGHT', 'LEFTJUSTIFIED', 'CENTERJUSTIFIED', 'RIGHTJUSTIFIED', 'FULLYJUSTIFIED'],
            },
          },
          required: ['alignment'],
        },
      },
      handler: async (args) => setTextAlignment(connection, args),
    },
    {
      tool: {
        name: 'photoshop_update_text_content',
        description:
          'Replace the string contents of the active text layer. Font, color, and alignment stay as they are.\n\n' +
          'Use when: the wording of an existing text layer should change.\n' +
          'Do NOT use when: no text layer exists yet — use photoshop_create_text_layer.\n' +
          'Do NOT use when: only style should change — use photoshop_set_text_style, photoshop_set_text_font, photoshop_set_text_color, or photoshop_set_text_alignment.\n\n' +
          'Returns: confirmation with the new text.\n' +
          'Preconditions: active document and an active text layer. Side effects: replaces the characters. The same string is idempotent. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'New text content',
            },
          },
          required: ['text'],
        },
      },
      handler: async (args) => updateTextContent(connection, args),
    },
    {
      tool: {
        name: 'photoshop_get_text_layers',
        description:
          'Read the type settings of text layers: text, font, size, line height, tracking, color, alignment and mixed styles inside one layer.\n\n' +
          'Users often say: which font is this, what size is the heading, read the typography, turn this design into CSS, "hangi font", 读取字体.\n\n' +
          'Use when: exact type values are needed, for example to rebuild a design in code or to match another layer.\n' +
          'Do NOT use when: text in pixels must be recognized; this reads live text layers only.\n\n' +
          'Returns: JSON { ok, summary, details: { total, returned, next_offset?, resolution, layers: [{ id, name, visible, text, kind, alignment, direction, styles: [{ from, to, font, family, style, size_pt, size_px, line_height_px, auto_leading, tracking, color }] }] } }. Sizes include free transform scaling; size_px and line_height_px are document pixels. from is inclusive, to is exclusive. color is left out for CMYK text.\n' +
          'Preconditions: active document. Side effects: none; hidden layers are read too and the active layer does not change.',
        inputSchema: {
          type: 'object',
          properties: {
            layer_name: {
              type: 'string',
              description: 'Exact layer name. Default: every text layer, top first.',
            },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
      },
      handler: async (args) => getTextLayers(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_text_style',
        description:
          'Set layer-wide typography on the active text layer: tracking, leading, point vs paragraph box, alignment, reading direction, font, size, color.\n\n' +
          'Users often say: letter spacing, tracking, line height, leading, text box width, paragraph text, 字间距, 行高, 文本框.\n\n' +
          'Use when: tightening/loosening type, setting line height, converting to a wrapped paragraph box, or batching several text attributes in one undo-friendly call.\n' +
          'Do NOT use when: creating a new layer — pass the same fields on photoshop_create_text_layer.\n' +
          'Do NOT use when: mixed fonts/colors inside one layer — use photoshop_set_text_ranges.\n' +
          'Do NOT use execute_script for tracking/leading/box.\n\n' +
          'Returns: JSON { ok, summary, details: { style } }.\n' +
          'Preconditions: active text layer. Side effects: mutates TextItem attributes.',
        inputSchema: {
          type: 'object',
          properties: {
            tracking: {
              type: 'number',
              description: 'Character spacing in 1/1000 em (−1000 to 10000)',
            },
            leading: {
              type: 'number',
              description: 'Line height in points. Sets auto_leading false.',
              minimum: 0.1,
            },
            auto_leading: {
              type: 'boolean',
              description: 'Use Photoshop auto leading',
            },
            kind: {
              type: 'string',
              enum: ['point', 'paragraph'],
              description: 'point or paragraph (wrapped) text',
            },
            box_width: {
              type: 'number',
              description: 'Paragraph box width in pixels (implies kind=paragraph)',
              minimum: 1,
            },
            box_height: {
              type: 'number',
              description: 'Paragraph box height in pixels (implies kind=paragraph)',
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
              description: 'Justification (same enum as photoshop_set_text_alignment)',
            },
            direction: {
              type: 'string',
              enum: ['ltr', 'rtl'],
              description:
                'Reading direction of the paragraphs. rtl for Arabic, Hebrew and similar scripts.',
            },
            fontName: {
              type: 'string',
              description: 'Font display or PostScript name',
            },
            fontSize: {
              type: 'number',
              description: 'Size in points',
              minimum: 1,
            },
            red: { type: 'number', description: 'Red 0–255', minimum: 0, maximum: 255 },
            green: { type: 'number', description: 'Green 0–255', minimum: 0, maximum: 255 },
            blue: { type: 'number', description: 'Blue 0–255', minimum: 0, maximum: 255 },
          },
        },
      },
      handler: async (args) => setTextStyle(connection, args),
    },
    {
      tool: {
        name: 'photoshop_set_text_ranges',
        description:
          'Apply mixed fonts, sizes, and colors inside a single text layer (Action Manager textStyleRange).\n\n' +
          'Users often say: mixed type, two fonts in one line, multicolor text, 混排, 同一文字层.\n\n' +
          'Use when: one layer must contain more than one font or color. from is inclusive, to is exclusive (JavaScript slice / ExtendScript string indexes).\n' +
          'Do NOT use when: the whole layer shares one style — use photoshop_set_text_style.\n' +
          'Do NOT split into extra layers for mixed type unless this tool errors.\n\n' +
          'Returns: JSON { ok, summary, details: { style, ranges } }.\n' +
          'Preconditions: active text layer. Unspecified gaps keep the layer default style. Side effects: rewrites character styles; restores tracking/leading/box afterward.',
        inputSchema: {
          type: 'object',
          properties: {
            ranges: {
              type: 'array',
              description: 'Non-overlapping character spans (from inclusive, to exclusive)',
              minItems: 1,
              maxItems: 64,
              items: {
                type: 'object',
                properties: {
                  from: { type: 'number', description: 'Start index (inclusive)', minimum: 0 },
                  to: { type: 'number', description: 'End index (exclusive)' },
                  fontName: { type: 'string', description: 'Font display or PostScript name for this span' },
                  fontSize: { type: 'number', description: 'Size in points', minimum: 1 },
                  red: { type: 'number', minimum: 0, maximum: 255 },
                  green: { type: 'number', minimum: 0, maximum: 255 },
                  blue: { type: 'number', minimum: 0, maximum: 255 },
                },
                required: ['from', 'to'],
              },
            },
          },
          required: ['ranges'],
        },
      },
      handler: async (args) => setTextRanges(connection, args),
    },
  ];
}

async function installFont(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const filePath = args.file_path;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return atomicFailure({
      ok: false,
      code: 'invalid_arguments',
      message: 'file_path is required.',
    });
  }
  try {
    const installed = await installUserFont(filePath);
    const refresh = await refreshPhotoshopFontList(connection, installed.postScriptNames);
    const names = installed.postScriptNames.length
      ? installed.postScriptNames.join(', ')
      : 'the name returned by photoshop_list_fonts';
    const summary = installFontSummary(installed.alreadyInstalled, names, refresh);
    return atomicSuccess(
      summary,
      {
        installed_path: installed.installedPath,
        post_script_names: installed.postScriptNames,
        family: installed.family,
        already_installed: installed.alreadyInstalled,
        fonts_refreshed: refresh.refreshed,
        visible_post_script_names: refresh.visible,
        needs_photoshop_restart: refresh.photoshopRunning && !refresh.refreshed,
      },
      'photoshop_list_fonts'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

interface FontRefreshResult {
  refreshed: boolean;
  visible: string[];
  photoshopRunning: boolean;
}

/**
 * Application.refreshFonts() forces the font list to refresh.
 * Adobe documents it on Application in the Photoshop JavaScript Reference,
 * and Photoshop 2026's CC Libraries panel calls app.refreshFonts() before
 * looking a font up. Copying a file into the user font folder does not
 * update an already-open session by itself.
 */
async function refreshPhotoshopFontList(
  connection: PhotoshopConnection,
  postScriptNames: string[]
): Promise<FontRefreshResult> {
  try {
    const api = await new PhotoshopAPIFactory(connection).createAPI();
    const result = await api.executeScript(
      ExtendScriptSnippets.refreshFonts(postScriptNames),
      undefined,
      { launch: false }
    );
    const visible = readVisiblePostScriptNames(result);
    const refreshed = postScriptNames.length === 0 || visible.length > 0;
    return { refreshed, visible, photoshopRunning: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      refreshed: false,
      visible: [],
      photoshopRunning: !/not running/i.test(message),
    };
  }
}

function readVisiblePostScriptNames(result: unknown): string[] {
  if (!result || typeof result !== 'object' || !('visible' in result)) return [];
  const visible = (result as { visible?: unknown }).visible;
  if (!Array.isArray(visible)) return [];
  return visible.filter((name): name is string => typeof name === 'string' && name.length > 0);
}

function installFontSummary(
  alreadyInstalled: boolean,
  names: string,
  refresh: FontRefreshResult
): string {
  if (refresh.refreshed) {
    return alreadyInstalled
      ? `Font is already installed. Photoshop reloaded its font list. Use postScriptName: ${names}.`
      : `Installed the font and reloaded Photoshop's font list. Use postScriptName: ${names}.`;
  }
  if (!refresh.photoshopRunning) {
    return `Installed the font for the current user. Photoshop is not open, so the names will be listed when it starts. Use postScriptName: ${names}.`;
  }
  return `Installed the font, but it was still missing after app.refreshFonts(). Quit Photoshop and open it again, then use postScriptName: ${names}.`;
}

async function listFonts(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const query = args.query as string | undefined;
  const limit = (args.limit as number | undefined) ?? 200;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.listFonts(query, limit);
    const result = await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Fonts listed${query ? ` (query: "${query}")` : ''}\nResult: ${JSON.stringify(result)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error listing fonts: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function setTextFont(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const fontName = args.fontName as string;
  const fontSize = args.fontSize as number | undefined;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.setTextFont(fontName, fontSize);
    const result = await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Text font set to ${fontName}${fontSize ? `, size ${fontSize}pt` : ''}\nResult: ${JSON.stringify(result)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error setting text font: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function setTextColor(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const red = args.red as number;
  const green = args.green as number;
  const blue = args.blue as number;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.setTextColor(red, green, blue);
    await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Text color set to RGB(${red}, ${green}, ${blue})`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error setting text color: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function setTextAlignment(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const alignment = args.alignment as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.setTextAlignment(alignment);
    await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Text alignment set to ${alignment}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error setting text alignment: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function updateTextContent(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const text = args.text as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.updateTextContent(text);
    await api.executeScript(script);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Text content updated to: "${text}"`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error updating text content: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function getTextLayers(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const layerName = typeof args.layer_name === 'string' && args.layer_name ? args.layer_name : undefined;
  const limit = clampInt(args.limit, 1, 200, 50);
  const offset = clampInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  try {
    const raw = await runSnippet(connection, textListingScript({ layerName, limit, offset }));
    const page = parseSnippetResult(raw) as {
      total: number;
      resolution: number;
      layers: unknown[];
    } | null;
    if (!page) return atomicFailureFromError(new Error(`Unparseable text layers: ${String(raw)}`));
    if (page.total === 0 && layerName) {
      return atomicFailure({
        ok: false,
        code: 'layer_not_found',
        message: `No text layer is named "${layerName}".`,
        suggested_next_tool: 'photoshop_get_layers',
      });
    }
    const returned = page.layers.length;
    const next = offset + returned;
    return atomicSuccess(
      `Read ${returned} of ${page.total} text layers`,
      {
        total: page.total,
        returned,
        ...(next < page.total ? { next_offset: next } : {}),
        resolution: page.resolution,
        layers: page.layers,
      },
      'photoshop_get_state'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function setTextStyle(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const parsed = parseTextStyleArgs(args, { requireSome: true });
  if (parsed.error) return atomicFailure(parsed.error);

  try {
    const raw = await runSnippet(connection, ExtendScriptSnippets.setTextStyle(emitTextStyleLiteral(parsed.style)));
    const details = parseSnippetResult(raw);
    if (!details) {
      return atomicFailureFromError(new Error(`Unparseable text style result: ${String(raw)}`));
    }
    const style = details.style && typeof details.style === 'object' ? (details.style as Record<string, unknown>) : details;
    const tracking = typeof style.tracking === 'number' ? ` tracking=${style.tracking}` : '';
    const kind = typeof style.kind === 'string' ? ` ${style.kind}` : '';
    return atomicSuccess(`Text style updated${kind}${tracking}`, details);
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function setTextRanges(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const parsed = parseTextRangesArg(args);
  if (parsed.error) return atomicFailure(parsed.error);

  try {
    const raw = await runSnippet(connection, ExtendScriptSnippets.setTextRanges(emitTextRangesLiteral(parsed.ranges)));
    const details = parseSnippetResult(raw);
    if (!details) {
      return atomicFailureFromError(new Error(`Unparseable text ranges result: ${String(raw)}`));
    }
    return atomicSuccess(`Applied ${parsed.ranges.length} text range(s)`, details);
  } catch (error) {
    return atomicFailureFromError(error);
  }
}
