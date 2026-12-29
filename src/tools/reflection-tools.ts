import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { failExpression, LAYER_NAME_SCHEMA, layerNameArg, onTargetLayer } from './layer-target.js';
import { FLIP_HELPER } from './layer-transform-tools.js';
import { clampInt, executeRecipe, heavyScriptTimeoutMs } from './recipes/_shared.js';

export function reflectionTool(connection: PhotoshopConnection): ToolDefinition {
  return {
    tool: {
      name: 'photoshop_add_reflection',
      description:
        'Add a mirrored reflection below a cut-out object, as if it stood on a glossy floor. Fades out downwards.\n\n' +
        'Users often say: product reflection, mirror effect under the bottle, "altına yansıma ekle", 倒影.\n\n' +
        'Use when: the layer holds one object on transparency, for example after background removal.\n' +
        'Do NOT use when: a shadow is wanted — use photoshop_apply_layer_style. To mirror the layer itself, use photoshop_flip_layer.\n\n' +
        'Returns: JSON { ok, summary, details: { layer_name, reflection_layer, bounds, warnings? } }.\n' +
        'Preconditions: active document; not the Background layer. Side effects: adds one Smart Object layer with a mask below the object; the object does not change. The reflection is a copy and does not follow later edits. One history step.',
      inputSchema: {
        type: 'object',
        properties: {
          ...LAYER_NAME_SCHEMA,
          opacity: { type: 'integer', description: 'Percent.', minimum: 1, maximum: 100, default: 40 },
          length_pct: {
            type: 'integer',
            description: 'Where the reflection has faded out, in percent of the object height.',
            minimum: 5,
            maximum: 100,
            default: 50,
          },
          gap_px: {
            type: 'integer',
            description: 'Space between the object and its reflection. Negative moves it up behind the object.',
            minimum: -500,
            maximum: 500,
            default: 0,
          },
          blur_px: { type: 'integer', minimum: 0, maximum: 100, default: 0 },
        },
      },
    },
    handler: async (args) => addReflection(connection, args),
  };
}

async function addReflection(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const opacity = clampInt(args.opacity, 1, 100, 40);
  const length = clampInt(args.length_pct, 5, 100, 50);
  const gap = clampInt(args.gap_px, -500, 500, 0);
  const blur = clampInt(args.blur_px, 0, 100, 0);

  const work = `
    ${FLIP_HELPER}
    var layer = target.layer;
    if (layer.isBackgroundLayer) {
      ${failExpression('background_layer', `'The Background layer has no transparent area to show a reflection in. Remove the background first.'`, 'photoshop_recipe_remove_background')}
    }
    // Without effects: a drop shadow would push the reflection away from the object.
    function edge(node, side) {
      var bounds = null;
      try { bounds = node.boundsNoEffects; } catch (eBounds) {}
      return (bounds || node.bounds)[side].as('px');
    }
    var bottom = edge(layer, 3);
    var height = bottom - edge(layer, 1);
    if (height <= 0) {
      ${failExpression('unsupported_layer_kind', `'"' + layer.name + '" is empty.'`)}
    }
    var floor = bottom + ${gap};
    var end = floor + height * ${length} / 100;

    return __mcp_withoutSelection(doc, function () {
      // Placed first: moving a layer in the stack later can shift it inside an artboard.
      var copy = layer.duplicate(layer, ElementPlacement.PLACEAFTER);
      doc.activeLayer = copy;
      // A Smart Object holds masks, effects and groups together while it is flipped.
      executeAction(sTID('newPlacedLayer'), undefined, DialogModes.NO);
      copy = doc.activeLayer;
      copy.name = layer.name + ' reflection';
      // The flip keeps the center in place. Moving it by this much mirrors around the floor.
      var center = (edge(copy, 1) + edge(copy, 3)) / 2;
      __mcp_flip('vertical');
      copy.translate(UnitValue(0, 'px'), UnitValue(2 * bottom - 2 * center + ${gap}, 'px'));
      ${blur > 0 ? `copy.applyGaussianBlur(${blur});` : ''}
      copy.opacity = ${opacity};

      __mcp_makeLayerMaskAtChannel('revealAll');
      __mcp_targetMask();
      var middle = (edge(copy, 0) + edge(copy, 2)) / 2;
      __mcp_gradientFillLayerMask(middle, floor, middle, end, true);
      __mcp_targetPixels(doc);
      doc.activeLayer = layer;

      var details = {
        layer_name: layer.name,
        reflection_layer: copy.name,
        bounds: { left: Math.round(edge(copy, 0)), top: Math.round(floor), right: Math.round(edge(copy, 2)), bottom: Math.round(end) }
      };
      var missing = Math.round(end - doc.height.as('px'));
      var warnings = [];
      if (missing > 0) warnings.push('The canvas ends ' + missing + ' px before the reflection has faded out.');
      if (wasHidden) {
        copy.visible = false;
        warnings.push('The object is hidden, so its reflection is hidden too.');
      }
      if (warnings.length) details.warnings = warnings;
      return {
        ok: true,
        summary: 'Added a reflection below "' + layer.name + '"',
        created_layer_ids: [copy.id],
        undo_history_states_consumed: 1,
        next_suggested_tool: 'photoshop_get_preview',
        details: details
      };
    });
  `;
  return executeRecipe(
    connection,
    'Reflection',
    onTargetLayer(layerNameArg(args), work),
    heavyScriptTimeoutMs()
  );
}
