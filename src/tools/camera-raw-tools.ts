import { MCP_PIXEL_EDIT_HELPERS } from '../api/extendscript.js';
import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import {
  CAMERA_RAW_SCHEMA,
  cameraRawFilterScript,
  parseCameraRawSettings,
} from '../lib/camera-raw.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import {
  failExpression,
  invalidArguments,
  LAYER_NAME_SCHEMA,
  layerNameArg,
  onTargetLayer,
} from './layer-target.js';
import { executeRecipe, heavyScriptTimeoutMs } from './recipes/_shared.js';

export function createCameraRawTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_camera_raw',
        description:
          'Adjust light, color and detail of a layer with the Camera Raw filter: exposure, white balance, highlights, shadows, dehaze, clarity, noise reduction and more. Runs without opening the Camera Raw window.\n\n' +
          'Users often say: brighten the photo, warmer tones, recover the sky, remove haze, reduce noise, "pozlamayı aç", "sisi azalt", 去雾, 色温, 降噪.\n\n' +
          'Use when: a photo needs tonal or color correction in one step, or a local AI tool is not wanted.\n' +
          'Do NOT use when: applying a ready-made look (photoshop_recipe_apply_color_grade, photoshop_apply_lut) or a whole folder (photoshop_batch_process_images with camera_raw).\n\n' +
          'Values are relative to the picture as it is now; anything left out stays 0. Usual corrections stay within 40 (exposure within 1).\n\n' +
          'Returns: JSON { ok, summary, details: { layer_name, applied, converted_to_smart_object, replaced, visible_change } }.\n' +
          'Preconditions: active document in RGB or Grayscale, and a layer with pixels, text or a Smart Object. Side effects: turns the layer into a Smart Object and adds an editable smart filter to all of it, also when a selection is active; one history step. A second call adds another filter on top unless replace is true.',
        inputSchema: {
          type: 'object',
          properties: {
            ...LAYER_NAME_SCHEMA,
            ...CAMERA_RAW_SCHEMA,
            replace: {
              type: 'boolean',
              description:
                'Remove earlier Camera Raw filters from this layer first, to correct a previous call.',
              default: false,
            },
          },
        },
      },
      handler: async (args) => applyCameraRaw(connection, args),
    },
  ];
}

async function applyCameraRaw(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const settings = parseCameraRawSettings(args);
  if (typeof settings === 'string') return invalidArguments(settings);

  const work = `
    ${MCP_PIXEL_EDIT_HELPERS}
    /** Newest first, so the remaining indexes stay valid. */
    function __mcp_removeCameraRaw() {
      var ref = new ActionReference();
      ref.putProperty(sTID('property'), sTID('smartObject'));
      ref.putEnumerated(sTID('layer'), sTID('ordinal'), sTID('targetEnum'));
      var info = executeActionGet(ref).getObjectValue(sTID('smartObject'));
      if (!info.hasKey(sTID('filterFX'))) return 0;
      var filters = info.getList(sTID('filterFX'));
      var removed = 0;
      for (var i = filters.count - 1; i >= 0; i--) {
        var filter = filters.getObjectValue(i);
        if (!filter.hasKey(sTID('filter'))) continue;
        if (filter.getObjectType(sTID('filter')) !== sTID('Adobe Camera Raw Filter')) continue;
        var filterRef = new ActionReference();
        filterRef.putIndex(sTID('filterFX'), i + 1);
        filterRef.putEnumerated(sTID('layer'), sTID('ordinal'), sTID('targetEnum'));
        var desc = new ActionDescriptor();
        desc.putReference(sTID('null'), filterRef);
        executeAction(sTID('delete'), desc, DialogModes.NO);
        removed++;
      }
      return removed;
    }

    var layer = target.layer;
    if (doc.mode !== DocumentMode.RGB && doc.mode !== DocumentMode.GRAYSCALE) {
      ${failExpression('unsupported_color_mode', `'Camera Raw needs RGB or Grayscale. This document is ' + String(doc.mode) + '.'`, 'photoshop_get_state')}
    }
    if (layer.typename === 'LayerSet') {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" is a group. Pick a layer inside it.'`)}
    }
    var kinds = [LayerKind.NORMAL, LayerKind.SMARTOBJECT, LayerKind.TEXT, LayerKind.SOLIDFILL];
    var usable = false;
    for (var k = 0; k < kinds.length; k++) if (layer.kind === kinds[k]) usable = true;
    if (!usable) {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" (' + String(layer.kind) + ') has no pixels to adjust.'`)}
    }

    var converted = layer.kind !== LayerKind.SMARTOBJECT;
    var replaced = 0;
    var before, after;
    // A selection would become the mask of the smart filter.
    __mcp_withoutSelection(doc, function () {
      if (converted) {
        executeAction(sTID('newPlacedLayer'), undefined, DialogModes.NO);
        layer = target.layer = doc.activeLayer;
      }
      if (${args.replace === true}) replaced = __mcp_removeCameraRaw();
      before = __mcp_visibleHistogram();
      ${cameraRawFilterScript(settings)}
      after = __mcp_visibleHistogram();
    });
    return {
      ok: true,
      summary: 'Applied Camera Raw to "' + layer.name + '"',
      undo_history_states_consumed: 1,
      next_suggested_tool: 'photoshop_get_preview',
      details: {
        layer_name: layer.name,
        applied: ${JSON.stringify(settings)},
        converted_to_smart_object: converted,
        replaced: replaced,
        visible_change: before === null ? null : before !== after
      }
    };
  `;
  return executeRecipe(
    connection,
    'Camera Raw',
    onTargetLayer(layerNameArg(args), work),
    heavyScriptTimeoutMs()
  );
}
