import type { ToolDefinition } from '../core/tool-registry.js';
import { CAMERA_RAW_SCHEMA } from '../lib/camera-raw.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { editLayers } from './batch/edit-layers.js';
import { exportLayers } from './batch/export-layers.js';
import { processImages } from './batch/process-images.js';
import { CUTOUT_OPTION_SCHEMA } from './recipes/cutout-helpers.js';

export function createBatchTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_batch_process_images',
        description:
          'Process a folder or list of image files in one call, camera RAW files included: optional light and color correction, background removal and resize, then export as PNG or JPG to output_dir.\n\n' +
          'Use when: the same steps apply to several image files ("remove the background from all these photos", "convert my RAW files to JPG", "resize this folder", "toplu arka plan sil").\n' +
          'Do NOT use when: editing the open document (photoshop_recipe_remove_background, photoshop_recipe_prepare_for_web) or adding a watermark (photoshop_recipe_batch_watermark).\n\n' +
          'Returns: JSON { ok, summary, details: { output_dir, counts, items: [{ file, status, output, error, warnings? }] } }. status is ok, skipped, failed or not_attempted; one failed file does not stop the rest. If the call times out, call again with the same arguments: finished files are skipped.\n' +
          'Preconditions: files on disk; no open document needed. Side effects: writes one file per image. Source files are never modified, and existing outputs are kept unless overwrite is true.',
        inputSchema: {
          type: 'object',
          properties: {
            input_dir: {
              type: 'string',
              description:
                'Absolute folder path; subfolders are not read. jpg, png, tif, webp, bmp, gif, psd, psb, heic and camera RAW (arw, cr2, cr3, dng, nef, raf and more). Use this or files.',
            },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: 'Absolute image paths. Use this or input_dir.',
            },
            output_dir: {
              type: 'string',
              description:
                'Output folder, created if missing. A relative path goes under ~/.photoshop-mcp/exports.',
            },
            remove_background: {
              type: 'boolean',
              description: 'Remove the background of each image. Use png to keep transparency.',
              default: false,
            },
            cutout: {
              type: 'object',
              description:
                'Edge options for remove_background, applied to every image. Same meaning as in photoshop_recipe_remove_background.',
              properties: { ...CUTOUT_OPTION_SCHEMA },
            },
            camera_raw: {
              type: 'object',
              description:
                'Light and color settings for every image, applied before the background is removed. Same meaning as in photoshop_camera_raw.',
              properties: { ...CAMERA_RAW_SCHEMA },
            },
            width_px: {
              type: 'number',
              description:
                'Maximum width. The aspect ratio is kept; with height_px too, the image fits inside the box.',
              minimum: 1,
              maximum: 30000,
            },
            height_px: {
              type: 'number',
              description: 'Maximum height. The aspect ratio is kept.',
              minimum: 1,
              maximum: 30000,
            },
            allow_upscale: {
              type: 'boolean',
              description: 'Also enlarge images smaller than the requested size.',
              default: false,
            },
            format: {
              type: 'string',
              enum: ['png', 'jpg'],
              description: 'Output format. jpg fills transparent areas with white.',
              default: 'png',
            },
            quality: {
              type: 'number',
              description: 'JPG quality, 1-12.',
              minimum: 1,
              maximum: 12,
              default: 10,
            },
            suffix: {
              type: 'string',
              description: 'Text added to each file name before the extension, e.g. "-web".',
            },
            overwrite: {
              type: 'boolean',
              description: 'Replace existing outputs instead of skipping them.',
              default: false,
            },
          },
          required: ['output_dir'],
        },
      },
      handler: async (args) => processImages(connection, args),
    },
    {
      tool: {
        name: 'photoshop_export_layers',
        description:
          'Export layers or groups of the active document as separate transparent PNG files named after each layer.\n\n' +
          'Use when: the user wants layers, icons or groups as individual files ("export each layer", "katmanları ayrı ayrı kaydet").\n' +
          'Do NOT use when: exporting the whole canvas (photoshop_export_as) or artboards (photoshop_export_artboards).\n\n' +
          'Returns: JSON { ok, summary, details: { output_dir, counts, items: [{ layer, layer_id, status, output, error }] } }. Empty and adjustment layers are skipped; one failure does not stop the rest.\n' +
          'Preconditions: active document. Side effects: writes PNG files; source document is unchanged. Each layer is exported on its own, without the masks or effects of its parent groups.',
        inputSchema: {
          type: 'object',
          properties: {
            output_dir: {
              type: 'string',
              description:
                'Output folder, created if missing. A relative path goes under ~/.photoshop-mcp/exports.',
            },
            include: {
              type: 'string',
              enum: ['top_level', 'layers', 'groups'],
              description:
                'top_level: each top-level layer or group as one file. layers: every single layer at any depth. groups: every group at any depth.',
              default: 'top_level',
            },
            layer_names: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Export only these layers or groups (exact names, any depth, hidden ones too). Overrides include.',
            },
            layer_ids: {
              type: 'array',
              items: { type: 'number' },
              description: 'Same as layer_names, by layer id.',
            },
            include_hidden: {
              type: 'boolean',
              description: 'Also export hidden layers matched by include.',
              default: false,
            },
            trim: {
              type: 'boolean',
              description: 'Crop each PNG to its content. false keeps the canvas size.',
              default: true,
            },
            overwrite: {
              type: 'boolean',
              description: 'Replace existing files instead of skipping them.',
              default: false,
            },
          },
          required: ['output_dir'],
        },
      },
      handler: async (args) => exportLayers(connection, args),
    },
    {
      tool: {
        name: 'photoshop_batch_edit_layers',
        description:
          'Rename many layers and replace the text of many text layers in one call and one undo step. Pass edits for specific layers, or find and replace for all of them.\n\n' +
          'Use when: more than one layer needs a new name or new text ("rename these layers", "translate all texts", "change 2025 to 2026 everywhere").\n' +
          'Do NOT use when: changing one layer (photoshop_rename_layer, photoshop_update_text_content) or tidying names automatically (photoshop_recipe_organize_layers).\n\n' +
          'Returns: JSON { ok, summary, details: { counts, items: [{ layer, layer_id, status, new_name, error }] } }. One failed layer does not stop the rest.\n' +
          'Preconditions: active document. Side effects: changes names and text only; visibility and the active layer are kept. New text takes the style of the first character, so reapply mixed styles with photoshop_set_text_ranges.',
        inputSchema: {
          type: 'object',
          properties: {
            edits: {
              type: 'array',
              description:
                'One entry per layer. All targets are resolved before the first change, so names can be swapped.',
              items: {
                type: 'object',
                properties: {
                  layer_name: {
                    type: 'string',
                    description:
                      'Exact current name, at any depth. Must be unique, otherwise use layer_id.',
                  },
                  layer_id: { type: 'number', description: 'Layer id; wins over layer_name.' },
                  new_name: { type: 'string' },
                  new_text: {
                    type: 'string',
                    description: 'Text layers only. \\n starts a new line.',
                  },
                },
              },
            },
            find: {
              type: 'string',
              description:
                'Literal, case-sensitive text to find in every layer. Use instead of edits.',
            },
            replace: { type: 'string', description: 'Replacement for find.' },
            find_in: {
              type: 'string',
              enum: ['text', 'names'],
              description: 'Search text layer contents or layer names.',
              default: 'text',
            },
          },
        },
      },
      handler: async (args) => editLayers(connection, args),
    },
  ];
}
