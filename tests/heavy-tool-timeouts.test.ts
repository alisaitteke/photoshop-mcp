import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import type { ToolDefinition } from '../src/core/tool-registry.js';
import {
  BATCH_SCRIPT_TIMEOUT_MS,
  HEAVY_SCRIPT_TIMEOUT_MS,
  heavyScriptTimeoutMs,
} from '../src/platform/script-timeout.js';
import { createActionTools } from '../src/tools/action-tools.js';
import { createDocumentTools } from '../src/tools/document-tools.js';
import { createExportTools } from '../src/tools/export-tools.js';
import { createFilterTools } from '../src/tools/filter-tools.js';
import { createImagePlacementTools } from '../src/tools/image-placement-tools.js';
import { createImageTools } from '../src/tools/image-tools.js';
import { createLayerPropertiesTools } from '../src/tools/layer-properties-tools.js';
import { createRecipeTools } from '../src/tools/recipes/index.js';
import { createSelectionTools } from '../src/tools/selection-tools.js';
import { createSmartObjectTools } from '../src/tools/smart-object-tools.js';
import { createStateTools } from '../src/tools/state-tools.js';

const executeScript = vi.fn(async (_script: string, _timeoutMs?: number) => {
  throw new Error('stop here');
});

const connection = {
  ping: async () => true,
  getVersion: async () => '27.0.0',
  getPhotoshopInfo: () => ({ version: '27.0.0', path: '/x', isRunning: true }),
  ensureDetected: async () => ({ version: '27.0.0', path: '/x', isRunning: true }),
  executeScript,
} as unknown as PhotoshopConnection;

const tools = new Map<string, ToolDefinition>(
  [
    createActionTools,
    createDocumentTools,
    createExportTools,
    createFilterTools,
    createImagePlacementTools,
    createImageTools,
    createLayerPropertiesTools,
    createRecipeTools,
    createSelectionTools,
    createSmartObjectTools,
    createStateTools,
  ]
    .flatMap((create) => create(connection))
    .map((definition) => [definition.tool.name, definition])
);

async function timeoutUsedBy(name: string, args: Record<string, unknown>): Promise<unknown> {
  executeScript.mockClear();
  await tools.get(name)!.handler(args);
  expect(executeScript, name).toHaveBeenCalled();
  return executeScript.mock.calls[0][1];
}

const previous = process.env.PHOTOSHOP_SCRIPT_TIMEOUT;

beforeEach(() => {
  delete process.env.PHOTOSHOP_SCRIPT_TIMEOUT;
});

afterEach(() => {
  if (previous === undefined) delete process.env.PHOTOSHOP_SCRIPT_TIMEOUT;
  else process.env.PHOTOSHOP_SCRIPT_TIMEOUT = previous;
});

describe('heavyScriptTimeoutMs', () => {
  it('ignores an env default below the heavy budget', () => {
    process.env.PHOTOSHOP_SCRIPT_TIMEOUT = '20000';
    expect(heavyScriptTimeoutMs()).toBe(HEAVY_SCRIPT_TIMEOUT_MS);
  });

  it('keeps an env default above the heavy budget', () => {
    process.env.PHOTOSHOP_SCRIPT_TIMEOUT = '400000';
    expect(heavyScriptTimeoutMs()).toBe(400_000);
  });
});

describe('pixel-heavy tools', () => {
  it.each<[string, Record<string, unknown>]>([
    ['photoshop_recipe_remove_background', {}],
    ['photoshop_recipe_enhance_portrait', {}],
    ['photoshop_recipe_prepare_for_web', {}],
    ['photoshop_recipe_frequency_separation', {}],
    ['photoshop_recipe_dodge_burn', {}],
    ['photoshop_recipe_gradient_fade', { direction: 'bottom_to_top' }],
    ['photoshop_recipe_sticker_outline', {}],
    ['photoshop_recipe_passport_photo', { spec: 'us_2x2' }],
    ['photoshop_recipe_apply_color_grade', { preset: 'teal_orange' }],
    ['photoshop_select_subject', {}],
    ['photoshop_content_aware_fill', {}],
    ['photoshop_apply_gaussian_blur', { radius: 5 }],
    ['photoshop_apply_sharpen', { amount: 100, radius: 1 }],
    ['photoshop_apply_noise', { amount: 5 }],
    ['photoshop_apply_motion_blur', { angle: 0, radius: 5 }],
    ['photoshop_apply_high_pass', { radius: 5 }],
    ['photoshop_apply_smart_blur', { radius: 5, threshold: 10 }],
    ['photoshop_save_document', { path: '/tmp/a.psd' }],
    ['photoshop_close_document', { save: true }],
    ['photoshop_export_as', { path: '/tmp/a.png' }],
    ['photoshop_open_image', { filePath: '/tmp/a.png' }],
    ['photoshop_place_image', { filePath: '/tmp/a.png' }],
    ['photoshop_resize_image', { width: 10, height: 10 }],
    ['photoshop_crop_document', { left: 0, top: 0, right: 5, bottom: 5 }],
    ['photoshop_flatten_image', {}],
    ['photoshop_merge_visible_layers', {}],
    ['photoshop_rasterize_layer', {}],
    ['photoshop_convert_to_smart_object', {}],
    ['photoshop_get_preview', {}],
  ])('%s gets the heavy budget', async (name, args) => {
    expect(await timeoutUsedBy(name, args)).toBe(HEAVY_SCRIPT_TIMEOUT_MS);
  });

  it('gives a recorded action the batch budget', async () => {
    expect(
      await timeoutUsedBy('photoshop_play_action', { actionName: 'a', actionSetName: 'b' })
    ).toBe(BATCH_SCRIPT_TIMEOUT_MS);
  });

  it('leaves cheap tools on the default', async () => {
    expect(await timeoutUsedBy('photoshop_get_document_info', {})).toBeUndefined();
    expect(await timeoutUsedBy('photoshop_set_layer_opacity', { opacity: 50 })).toBeUndefined();
  });
});
