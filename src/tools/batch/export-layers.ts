import type { ToolResult } from '../../core/tool-registry.js';
import { resolveExportPath } from '../../lib/export-paths.js';
import type { PhotoshopConnection } from '../../platform/connection.js';
import { atomicFailureFromError } from '../atomic-shared.js';
import {
  batchResult,
  fileLiteral,
  invalidArguments,
  OutputGuard,
  runBatchScript,
  type BatchItem,
} from './_shared.js';

const INCLUDE = ['top_level', 'layers', 'groups'] as const;
type Include = (typeof INCLUDE)[number];

/** Adjustment layers have no pixels of their own to export. */
const ADJUSTMENT_KINDS = new Set(
  [
    'BLACKANDWHITE',
    'BRIGHTNESSCONTRAST',
    'CHANNELMIXER',
    'COLORBALANCE',
    'COLORLOOKUP',
    'CURVES',
    'EXPOSURE',
    'GRADIENTMAP',
    'HUESATURATION',
    'INVERSION',
    'LEVELS',
    'PHOTOFILTER',
    'POSTERIZE',
    'SELECTIVECOLOR',
    'THRESHOLD',
    'VIBRANCE',
  ].map((kind) => `LayerKind.${kind}`)
);

interface LayerInfo {
  id: number;
  name: string;
  group: boolean;
  depth: number;
  visible: boolean;
  kind: string;
}

export async function exportLayers(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const outputArg = typeof args.output_dir === 'string' ? args.output_dir.trim() : '';
  if (!outputArg) return invalidArguments('output_dir is required.');
  const include = (args.include ?? 'top_level') as Include;
  if (!INCLUDE.includes(include)) {
    return invalidArguments(`include must be one of: ${INCLUDE.join(', ')}.`);
  }
  const names = Array.isArray(args.layer_names) ? args.layer_names.map(String) : [];
  const ids = Array.isArray(args.layer_ids) ? args.layer_ids.map(Number) : [];

  try {
    const listed = await runBatchScript(connection, LIST_SCRIPT);
    if (listed.ok !== true) return atomicFailureFromError(new Error(String(listed.message)));
    const layers = listed.layers as LayerInfo[];

    const items: BatchItem[] = [];
    let targets: LayerInfo[];
    if (names.length > 0 || ids.length > 0) {
      targets = layers.filter((layer) => ids.includes(layer.id) || names.includes(layer.name));
      for (const missing of [
        ...ids.filter((id) => !layers.some((layer) => layer.id === id)),
        ...names.filter((name) => !layers.some((layer) => layer.name === name)),
      ]) {
        items.push({ layer: missing, status: 'failed', error: 'Layer not found.' });
      }
    } else {
      targets = layers.filter(
        (layer) =>
          (layer.visible || args.include_hidden === true) &&
          (include === 'top_level' ? layer.depth === 0 : layer.group === (include === 'groups'))
      );
      if (targets.length === 0) {
        return atomicFailureFromError(
          new Error(
            'Layer not found: no layer matches include. Try another include value or include_hidden.'
          )
        );
      }
    }

    const guard = await OutputGuard.create(
      resolveExportPath(outputArg, 'png'),
      args.overwrite === true,
      typeof listed.path === 'string' ? [listed.path] : []
    );
    const jobs: Array<{ item: BatchItem; id: number; output: string }> = [];
    for (const layer of targets) {
      const item: BatchItem = { layer: layer.name, layer_id: layer.id, status: 'not_attempted' };
      items.push(item);
      if (ADJUSTMENT_KINDS.has(layer.kind)) {
        Object.assign(item, { status: 'skipped', error: 'Adjustment layer, no pixels to export.' });
        continue;
      }
      const output = guard.reserve(safeFileName(layer.name), 'png');
      const blocked = await guard.check(output);
      if (blocked) Object.assign(item, blocked, { output });
      else jobs.push({ item, id: layer.id, output });
    }

    if (jobs.length > 0) {
      const exported = await runBatchScript(connection, exportScript(jobs, args.trim !== false));
      if (exported.ok !== true) return atomicFailureFromError(new Error(String(exported.message)));
      const results = exported.results as Array<{ status: BatchItem['status']; error?: string }>;
      jobs.forEach(({ item, output }, index) => {
        Object.assign(item, results[index]);
        if (item.status === 'ok') item.output = output;
      });
    }
    return batchResult('Exported', items, { output_dir: guard.dir });
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

export function safeFileName(layerName: string): string {
  const cleaned = layerName
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  // 80 code points stay under the 255-byte limit for any script except long emoji runs.
  const name = [...cleaned].slice(0, 80).join('').trim() || 'layer';
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? `${name}_` : name;
}

const LIST_SCRIPT = `
    if (app.documents.length === 0) throw new Error('No active document');
    var doc = app.activeDocument;
    var layers = [];
    function collect(container, depth, parentVisible) {
      for (var i = 0; i < container.layers.length; i++) {
        var layer = container.layers[i];
        var group = layer.typename === 'LayerSet';
        var visible = parentVisible && layer.visible;
        layers.push({
          id: layer.id,
          name: __mcp_clean(layer.name),
          group: group,
          depth: depth,
          visible: visible,
          kind: group ? '' : String(layer.kind)
        });
        if (group) collect(layer, depth + 1, visible);
      }
    }
    collect(doc, 0, true);
    var path = null;
    try { path = doc.fullName.fsName; } catch (eUnsaved) {}
    return { ok: true, layers: layers, path: path };
`;

/**
 * Each layer is copied into its own transparent document of the same size,
 * so the user's document is never modified, not even its visibility flags.
 */
function exportScript(jobs: Array<{ id: number; output: string }>, trim: boolean): string {
  const literal = jobs
    .map((job) => `{ id: ${job.id}, out: ${fileLiteral(job.output)} }`)
    .join(', ');
  return `
    var src = app.activeDocument;
    var jobs = [${literal}];
    var results = [];
    var byId = {};
    function index(container) {
      for (var i = 0; i < container.layers.length; i++) {
        byId[container.layers[i].id] = container.layers[i];
        if (container.layers[i].typename === 'LayerSet') index(container.layers[i]);
      }
    }
    index(src);
    var width = src.width.as('px');
    var height = src.height.as('px');
    var bits = src.bitsPerChannel === BitsPerChannelType.SIXTEEN ? BitsPerChannelType.SIXTEEN : BitsPerChannelType.EIGHT;
    var profile = null;
    if (src.mode === DocumentMode.RGB) {
      try { profile = src.colorProfileName; } catch (eProfile) {}
    }

    function newDocument(name) {
      if (profile) {
        try {
          return app.documents.add(width, height, src.resolution, name, NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, bits, profile);
        } catch (eCustomProfile) {}
      }
      return app.documents.add(width, height, src.resolution, name, NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, bits);
    }

    function copyLayer(layer, target) {
      try {
        layer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
      } catch (eDom) {
        var desc = new ActionDescriptor();
        var from = new ActionReference();
        from.putIdentifier(cTID('Lyr '), layer.id);
        desc.putReference(cTID('null'), from);
        var to = new ActionReference();
        to.putIdentifier(cTID('Dcmn'), target.id);
        desc.putReference(cTID('T   '), to);
        executeAction(cTID('Dplc'), desc, DialogModes.NO);
      }
    }

    for (var j = 0; j < jobs.length; j++) {
      var tmp = null;
      try {
        var layer = byId[jobs[j].id];
        if (!layer) throw new Error('Layer not found.');
        tmp = newDocument('mcp-layer-' + jobs[j].id);
        app.activeDocument = src;
        copyLayer(layer, tmp);
        app.activeDocument = tmp;
        if (tmp.layers.length < 2) throw new Error('Photoshop did not copy the layer.');
        var copy = tmp.layers[0];
        copy.visible = true;
        // The layer below is empty, so a layer still clipped to it would vanish.
        try { if (copy.grouped) copy.grouped = false; } catch (eGroup) {}
        var b = copy.bounds;
        if (b[2].as('px') <= b[0].as('px') || b[3].as('px') <= b[1].as('px')) {
          results.push({ status: 'skipped', error: 'The layer is empty.' });
        } else {
          ${trim ? 'tmp.revealAll(); tmp.trim(TrimType.TRANSPARENT, true, true, true, true);' : ''}
          var outFile = new File(jobs[j].out);
          var options = new PNGSaveOptions();
          options.compression = 6;
          options.interlaced = false;
          tmp.saveAs(outFile, options, true, Extension.LOWERCASE);
          if (!outFile.exists) throw new Error('Photoshop reported success but wrote no file.');
          results.push({ status: 'ok' });
        }
      } catch (e) {
        results.push({ status: 'failed', error: __mcp_error(e) });
      } finally {
        if (tmp) {
          try { tmp.close(SaveOptions.DONOTSAVECHANGES); } catch (eClose) {}
        }
        app.activeDocument = src;
      }
    }
    return { ok: true, results: results };
  `;
}
