import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { PhotoshopAPIFactory } from '../api/photoshop-api.js';
import { ExtendScriptSnippets } from '../api/extendscript.js';
import { heavyScriptTimeoutMs } from '../platform/script-timeout.js';
import { parseSnippetResult } from './atomic-shared.js';

export function createImagePlacementTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_place_image',
        description:
          'Place an external image file as a new layer in the active document.\n\n' +
          'x/y are absolute canvas coordinates for the placed layer\'s top-left bound in pixels ' +
          '(0,0 = document top-left). They are NOT an offset from Photoshop\'s default centered Place.\n\n' +
          'Use when: compositing assets into an open document at a known position.\n' +
          'Do NOT use when: opening a file as a new document — use photoshop_open_image.\n\n' +
          'Photoshop scales a placed file when its resolution differs from the document or when it is larger than the canvas, and layer bounds leave out transparent margins. For an overlay that must line up with the canvas, pass original_size: true.\n\n' +
          'Returns: placed layer name, layerBounds, scale_percent, image_bounds (the whole image with its transparent margins) and position.semantics.\n' +
          'Preconditions: active document; file must exist. Side effects: adds a new layer.',
        inputSchema: {
          type: 'object',
          properties: {
            filePath: {
              type: 'string',
              description: 'Full path to the image file (JPEG, PNG, PSD, etc.)',
            },
            x: {
              type: 'number',
              description: 'Absolute canvas X of the placed layer top-left, in pixels (default: 0)',
              default: 0,
            },
            y: {
              type: 'number',
              description: 'Absolute canvas Y of the placed layer top-left, in pixels (default: 0)',
              default: 0,
            },
            original_size: {
              type: 'boolean',
              description:
                'Keep the image at 100%, one image pixel per document pixel. x/y then place the corner of the whole image, transparent margins included.',
              default: false,
            },
          },
          required: ['filePath'],
        },
      },
      handler: async (args) => placeImage(connection, args),
    },
    {
      tool: {
        name: 'photoshop_open_image',
        description:
          'Open an image file as a new Photoshop document. Camera RAW (arw, cr2, cr3, dng, nef, raf and more), HEIC and HIF files open too, without a dialog.\n\n' +
          'Use when: user provides a file path to edit or no document is open yet.\n' +
          'Do NOT use when: adding to an existing composite — use photoshop_place_image.\n\n' +
          'Returns: document id, name, width, height; for RAW files also raw, bits_per_channel and ready.\n' +
          'Preconditions: file must exist on disk. Side effects: opens document as active.',
        inputSchema: {
          type: 'object',
          properties: {
            filePath: {
              type: 'string',
              description: 'Full path to the image file',
            },
          },
          required: ['filePath'],
        },
      },
      handler: async (args) => openImage(connection, args),
    },
  ];
}

async function placeImage(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const filePath = args.filePath as string;
  const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : 0;
  const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : 0;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const originalSize = args.original_size === true;
    const script = ExtendScriptSnippets.placeImage(filePath, x, y, originalSize);
    const result = await api.executeScript(script, heavyScriptTimeoutMs());
    const details = parseSnippetResult(result);
    const scale = details?.scale_percent;
    const scaled =
      typeof scale === 'number' && Math.abs(scale - 100) > 0.05
        ? `\nPhotoshop scaled the image to ${scale}%. Pass original_size: true to keep every pixel.`
        : '';

    return {
      content: [
        {
          type: 'text' as const,
          text: `Image placed successfully: ${filePath}\nPosition (absolute top-left): (${x}, ${y})${scaled}\nResult: ${JSON.stringify(details ?? result)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error placing image: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function openImage(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const filePath = args.filePath as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.openImage(filePath);
    const result = await api.executeScript(script, heavyScriptTimeoutMs());
    const details = parseSnippetResult(result);
    const busy =
      details?.ready === false
        ? '\nCamera Raw is still rendering the file. Call photoshop_ping until it succeeds before the first edit.'
        : '';

    return {
      content: [
        {
          type: 'text' as const,
          text: `Image opened as new document: ${filePath}${busy}\nResult: ${JSON.stringify(details ?? result)}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error opening image: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}
