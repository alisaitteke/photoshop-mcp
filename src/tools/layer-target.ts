import { MCP_SMART_OBJECT_HELPERS, SELECTION_EXISTS_HELPER } from '../api/extendscript.js';
import { jsStringLiteral } from '../utils/js-string.js';
import { CUTOUT_HELPERS } from './recipes/cutout-helpers.js';
import { toolFailure } from './recipes/_shared.js';

export const LAYER_NAME_SCHEMA = {
  layer_name: {
    type: 'string',
    description: 'Optional exact layer name (recursive search). Default: active layer.',
  },
} as const;

export function layerNameArg(args: Record<string, unknown>): string {
  return typeof args.layer_name === 'string' ? args.layer_name.trim() : '';
}

/**
 * Requires CUTOUT_HELPERS. For edits that would otherwise touch only the selected pixels,
 * or that drop the selection of the user.
 */
export const WITHOUT_SELECTION_HELPER = `
${SELECTION_EXISTS_HELPER}
function __mcp_withoutSelection(doc, work) {
  var saved = null;
  if (__mcp_selectionExists()) {
    saved = doc.channels.add();
    doc.selection.store(saved);
    __mcp_targetPixels(doc);
    __mcp_deselect(doc);
  }
  try {
    return work();
  } finally {
    if (saved) {
      doc.selection.load(saved);
      saved.remove();
      try { __mcp_targetPixels(doc); } catch (eTarget) {}
    }
  }
}
`;

export function invalidArguments(message: string) {
  return toolFailure({ ok: false, code: 'invalid_arguments', message });
}

/** ExtendScript `return` for an expected failure. `message` is an ExtendScript expression. */
export function failExpression(
  code: string,
  message: string,
  nextTool = 'photoshop_get_layers'
): string {
  return `return { ok: false, code: '${code}', message: ${message}, suggested_next_tool: '${nextTool}' };`;
}

/**
 * Recipe body that runs `work` with the target layer active, visible and unlocked, then
 * restores locks and visibility. `work` reads `doc` and `target.layer`, returns the tool
 * result, and assigns `target.layer` when it swaps the layer for another one. With
 * `target.keepOriginal` the original stays in the document and gets its own state back.
 */
export function onTargetLayer(layerName: string, work: string): string {
  return `
    ${MCP_SMART_OBJECT_HELPERS}
    ${CUTOUT_HELPERS}
    ${WITHOUT_SELECTION_HELPER}
    app.displayDialogs = DialogModes.NO;
    var doc = app.activeDocument;
    var layerName = ${jsStringLiteral(layerName)};
    var target = { layer: layerName ? __mcp_findLayer(doc, layerName) : doc.activeLayer };
    if (!target.layer) {
      ${failExpression('layer_not_found', `'Layer not found: ' + layerName`)}
    }
    var original = target.layer;
    var wasHidden = !original.visible;
    // Activating a layer reveals it, so the hidden state is read first.
    var hidden = __mcp_reveal(original);
    doc.activeLayer = original;
    var locks = __mcp_unlock(original);
    // A layer whose mask was clicked last would get its mask edited. Groups have no pixels.
    try { __mcp_targetPixels(doc); } catch (eTarget) {}
    try {
      return (function () {
        ${work}
      })();
    } finally {
      for (var l = 0; l < locks.length; l++) {
        if (locks[l].node === original && !target.keepOriginal) locks[l].node = target.layer;
      }
      __mcp_relock(locks);
      for (var h = 0; h < hidden.length; h++) {
        var node = hidden[h] === original && !target.keepOriginal ? target.layer : hidden[h];
        try { node.visible = false; } catch (eHide) {}
      }
    }
  `;
}
