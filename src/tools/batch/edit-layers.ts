import type { ToolResult } from '../../core/tool-registry.js';
import type { PhotoshopConnection } from '../../platform/connection.js';
import { jsStringLiteral } from '../../utils/js-string.js';
import { atomicFailureFromError } from '../atomic-shared.js';
import { toolFailure, wrapInSuspendHistory } from '../recipes/_shared.js';
import {
  batchResult,
  CLEAN_TEXT_HELPER,
  invalidArguments,
  runWrappedScript,
  type BatchItem,
} from './_shared.js';

export async function editLayers(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const edits = Array.isArray(args.edits) ? args.edits : [];
  const find = typeof args.find === 'string' ? args.find : '';
  if (edits.length === 0 && find === '') return invalidArguments('Provide edits or find.');
  if (edits.length > 0 && find !== '') {
    return invalidArguments('Provide edits or find and replace, not both.');
  }

  let plan: string;
  if (edits.length > 0) {
    const literals: string[] = [];
    for (const [index, edit] of edits.entries()) {
      const literal = editLiteral(edit);
      if (!literal) {
        return invalidArguments(
          `edits[${index}] needs layer_id or layer_name, plus a non-empty new_name or a new_text.`
        );
      }
      literals.push(literal);
    }
    plan = `resolveEdits([${literals.join(', ')}])`;
  } else {
    if (typeof args.replace !== 'string') {
      return invalidArguments(
        'replace is required with find. Use an empty string to delete the match.'
      );
    }
    const inNames = args.find_in === 'names';
    const literal = (value: string) => jsStringLiteral(inNames ? value : photoshopLines(value));
    plan = `findMatches(${literal(find)}, ${literal(args.replace)}, ${inNames})`;
  }

  try {
    const result = await runWrappedScript(
      connection,
      wrapInSuspendHistory('Edit Layers', editScript(plan))
    );
    if (result.ok !== true) return atomicFailureFromError(new Error(String(result.message)));
    const items = result.items as BatchItem[];
    if (items.length === 0) {
      return toolFailure({
        ok: false,
        code: 'no_match',
        message: `No layer contains ${JSON.stringify(find)}. The search is case-sensitive.`,
        suggested_next_tool: 'photoshop_get_layers',
      });
    }
    return batchResult('Edited', items);
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

/** Photoshop text uses carriage returns for line breaks. */
function photoshopLines(text: string): string {
  return text.replace(/\r\n|\n/g, '\r');
}

function editLiteral(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null;
  const edit = raw as Record<string, unknown>;
  const fields: string[] = [];
  if (typeof edit.layer_id === 'number' && Number.isInteger(edit.layer_id)) {
    fields.push(`id: ${edit.layer_id}`);
  } else if (typeof edit.layer_name === 'string' && edit.layer_name !== '') {
    fields.push(`target: ${jsStringLiteral(edit.layer_name)}`);
  } else {
    return null;
  }
  const { new_name: newName, new_text: newText } = edit;
  if (newName === undefined && newText === undefined) return null;
  if (newName !== undefined) {
    if (typeof newName !== 'string' || newName.trim() === '') return null;
    fields.push(`name: ${jsStringLiteral(newName)}`);
  }
  if (newText !== undefined) {
    if (typeof newText !== 'string') return null;
    fields.push(`text: ${jsStringLiteral(photoshopLines(newText))}`);
  }
  return `{ ${fields.join(', ')} }`;
}

function editScript(plan: string): string {
  return `
    ${CLEAN_TEXT_HELPER}
    var doc = app.activeDocument;
    var entries = [];
    function collect(container, parents) {
      for (var i = 0; i < container.layers.length; i++) {
        var layer = container.layers[i];
        var chain = parents.concat([{ layer: layer, visible: layer.visible }]);
        entries.push({ layer: layer, id: layer.id, name: layer.name, chain: chain });
        if (layer.typename === 'LayerSet') collect(layer, chain);
      }
    }
    collect(doc, []);

    function isText(layer) {
      return layer.typename !== 'LayerSet' && layer.kind === LayerKind.TEXT;
    }

    function resolveEdits(edits) {
      var plan = [];
      for (var i = 0; i < edits.length; i++) {
        var edit = edits[i];
        var found = [];
        for (var k = 0; k < entries.length; k++) {
          if (edit.id !== undefined ? entries[k].id === edit.id : entries[k].name === edit.target) {
            found.push(entries[k]);
          }
        }
        var step = { entry: found[0], label: edit.id !== undefined ? edit.id : edit.target, name: edit.name, text: edit.text };
        if (found.length === 0) step.error = 'Layer not found.';
        if (found.length > 1) {
          var ids = [];
          for (var m = 0; m < found.length; m++) ids.push(found[m].id);
          step.entry = null;
          step.error = found.length + ' layers have this name. Use layer_id; ids: ' + ids.join(', ');
        }
        plan.push(step);
      }
      return plan;
    }

    function findMatches(find, replacement, inNames) {
      var plan = [];
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (!inNames && !isText(entry.layer)) continue;
        try {
          var value = inNames ? entry.name : String(entry.layer.textItem.contents);
          if (value.indexOf(find) < 0) continue;
          var next = value.split(find).join(replacement);
          plan.push(inNames ? { entry: entry, name: next } : { entry: entry, text: next });
        } catch (eRead) {
          plan.push({ entry: entry, error: __mcp_error(eRead) });
        }
      }
      return plan;
    }

    // Editing a layer can activate it, and activating a hidden layer shows it.
    function restoreVisibility(chain) {
      for (var i = 0; i < chain.length; i++) {
        if (chain[i].layer.visible !== chain[i].visible) chain[i].layer.visible = chain[i].visible;
      }
    }

    function apply(step) {
      var layer = step.entry.layer;
      var changed = false;
      if (step.name !== undefined && layer.isBackgroundLayer) {
        throw new Error('The Background layer cannot be renamed while it is a background. Unlock it first.');
      }
      if (step.text !== undefined) {
        if (!isText(layer)) throw new Error('This is not a text layer.');
        if (layer.textItem.contents !== step.text) {
          layer.textItem.contents = step.text;
          if (layer.textItem.contents !== step.text) throw new Error('Photoshop did not apply the new text.');
          changed = true;
        }
      }
      // After the text, because an auto-named text layer takes its name from its contents.
      if (step.name !== undefined && layer.name !== step.name) {
        layer.name = step.name;
        if (layer.name !== step.name) throw new Error('Photoshop did not apply the new name.');
        changed = true;
      }
      return changed;
    }

    var active = null;
    try {
      for (var a = 0; a < entries.length; a++) {
        if (entries[a].id === doc.activeLayer.id) active = entries[a];
      }
    } catch (eNoActive) {}

    var plan = ${plan};
    var items = [];
    for (var p = 0; p < plan.length; p++) {
      var step = plan[p];
      var item = { layer: step.entry ? __mcp_clean(step.entry.name) : step.label };
      if (step.entry) item.layer_id = step.entry.id;
      try {
        if (step.error) throw new Error(step.error);
        item.status = apply(step) ? 'ok' : 'unchanged';
        if (step.name !== undefined) item.new_name = __mcp_clean(step.name);
      } catch (e) {
        item.status = 'failed';
        item.error = __mcp_error(e);
      }
      if (step.entry) restoreVisibility(step.entry.chain);
      items.push(item);
    }

    if (active) {
      try {
        if (doc.activeLayer.id !== active.id) doc.activeLayer = active.layer;
        restoreVisibility(active.chain);
      } catch (eRestore) {}
    }
    return { ok: true, items: items };
  `;
}
