import { readdir, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize } from 'node:path';
import { runWithDocumentId } from '../../core/document-target.js';
import type { ToolResult } from '../../core/tool-registry.js';
import {
  cameraRawFilterScript,
  parseCameraRawSettings,
  type CameraRawSettings,
} from '../../lib/camera-raw.js';
import { resolveExportPath } from '../../lib/export-paths.js';
import {
  isRawFile,
  needsHeicName,
  OPEN_FILE_HELPERS,
  RAW_EXTENSIONS,
} from '../../lib/raw-files.js';
import type { PhotoshopConnection } from '../../platform/connection.js';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../../platform/script-timeout.js';
import { clampInt, toolFailure } from '../recipes/_shared.js';
import { parseCutoutOptions } from '../recipes/cutout-helpers.js';
import { bindRemoveBackground } from '../recipes/remove-background.js';
import {
  batchResult,
  errorMessage,
  fileLiteral,
  invalidArguments,
  OutputGuard,
  runBatchScript,
  type BatchItem,
} from './_shared.js';

const IMAGE_EXTS = new Set([
  ...'jpg jpeg png tif tiff webp bmp gif psd psb heic heif hif'.split(' ').map((e) => `.${e}`),
  ...RAW_EXTENSIONS,
]);
/** Time for Camera Raw to finish rendering a file it has opened. */
const RAW_READY_MS = 30_000;
const MAX_SIDE_PX = 30_000;

interface Options {
  format: 'png' | 'jpg';
  quality: number;
  width: number;
  height: number;
  allowUpscale: boolean;
  removeBackground: boolean;
  cutout: Record<string, unknown>;
  cameraRaw: CameraRawSettings | null;
  suffix: string;
}

interface FileOutcome {
  item: BatchItem;
  /** Photoshop did not answer, so the remaining files would fail the same way. */
  stop: boolean;
}

/** Hosts can give up on a long call while it still runs here; a retry must not run beside it. */
let running: { done: number; total: number } | null = null;

export async function processImages(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const inputDir = typeof args.input_dir === 'string' ? args.input_dir.trim() : '';
  const files = Array.isArray(args.files)
    ? args.files.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
    : [];
  if ((inputDir === '') === (files.length === 0)) {
    return invalidArguments('Provide either input_dir or files.');
  }
  if ([inputDir, ...files].some((path) => path !== '' && !isAbsolute(path))) {
    return invalidArguments('input_dir and files must be absolute paths.');
  }
  const outputArg = typeof args.output_dir === 'string' ? args.output_dir.trim() : '';
  if (!outputArg) return invalidArguments('output_dir is required.');

  const format = args.format ?? 'png';
  if (format !== 'png' && format !== 'jpg') {
    return invalidArguments('format must be png or jpg.');
  }
  const suffix = typeof args.suffix === 'string' ? args.suffix : '';
  if (/[\\/:*?"<>|]/.test(suffix)) {
    return invalidArguments('suffix cannot contain path or reserved characters.');
  }
  for (const key of ['width_px', 'height_px']) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !(value >= 1 && value <= MAX_SIDE_PX)) {
      return invalidArguments(`${key} must be between 1 and ${MAX_SIDE_PX}.`);
    }
  }
  const cutout = args.cutout ?? {};
  if (typeof cutout !== 'object' || Array.isArray(cutout)) {
    return invalidArguments('cutout must be an object.');
  }
  if (Object.keys(cutout).length > 0 && args.remove_background !== true) {
    return invalidArguments('cutout needs remove_background: true.');
  }
  const cutoutOptions = parseCutoutOptions(cutout as Record<string, unknown>);
  if (typeof cutoutOptions === 'string') return invalidArguments(`cutout: ${cutoutOptions}`);
  const cameraRaw = args.camera_raw == null ? null : parseCameraRawSettings(args.camera_raw);
  if (typeof cameraRaw === 'string') return invalidArguments(`camera_raw: ${cameraRaw}`);
  if (running) {
    return toolFailure({
      ok: false,
      code: 'batch_in_progress',
      message: `Another image batch is still running (${running.done} of ${running.total} files done). Wait, then call again with the same arguments; finished files are skipped.`,
    });
  }

  const progress = { done: 0, total: files.length };
  running = progress;
  try {
    let sources = files.map((file) => normalize(file));
    if (inputDir) {
      try {
        sources = await listImages(inputDir);
      } catch (error) {
        return toolFailure({
          ok: false,
          code: 'file_not_found',
          message: `Cannot read input_dir: ${errorMessage(error)}`,
        });
      }
      if (sources.length === 0) {
        return toolFailure({
          ok: false,
          code: 'file_not_found',
          message: `No supported images in ${inputDir}. Supported: ${[...IMAGE_EXTS].join(', ')}`,
        });
      }
    }
    progress.total = sources.length;

    const guard = await OutputGuard.create(
      resolveExportPath(outputArg, format),
      args.overwrite === true,
      sources
    );
    const options: Options = {
      format,
      quality: clampInt(args.quality, 1, 12, 10),
      width: clampInt(args.width_px, 1, MAX_SIDE_PX, 0),
      height: clampInt(args.height_px, 1, MAX_SIDE_PX, 0),
      allowUpscale: args.allow_upscale === true,
      removeBackground: args.remove_background === true,
      cutout: cutout as Record<string, unknown>,
      cameraRaw,
      suffix,
    };

    const items: BatchItem[] = [];
    let stopped = false;
    for (const source of sources) {
      if (stopped) {
        items.push({ file: source, status: 'not_attempted' });
        continue;
      }
      const base = basename(source, extname(source)) + suffix;
      const output = guard.reserve(base, format);
      const outcome = await processOne(connection, source, output, guard, options);
      stopped = outcome.stop;
      items.push({ file: source, ...outcome.item });
      progress.done++;
    }
    return batchResult('Processed', items, { output_dir: guard.dir });
  } finally {
    running = null;
  }
}

async function listImages(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries
    .filter((name) => !name.startsWith('.') && IMAGE_EXTS.has(extname(name).toLowerCase()))
    .sort()
    .map((name) => join(dir, name));
}

async function processOne(
  connection: PhotoshopConnection,
  source: string,
  output: string,
  guard: OutputGuard,
  options: Options
): Promise<FileOutcome> {
  const failed = (error: unknown, stop = false): FileOutcome => ({
    item: { status: 'failed', error: errorMessage(error) },
    stop,
  });

  if (!IMAGE_EXTS.has(extname(source).toLowerCase())) return failed('Unsupported file type.');
  try {
    if (!(await stat(source)).isFile()) return failed('Not a file.');
  } catch {
    return failed('File not found.');
  }
  const blocked = await guard.check(output);
  if (blocked) return { item: { ...blocked, output }, stop: false };

  // A document_id from the caller must not steer scripts that manage their own documents.
  const run = (body: string) =>
    runWithDocumentId(undefined, () => runBatchScript(connection, body));

  let opened: Record<string, unknown>;
  try {
    opened = await run(openScript(source, options));
  } catch (error) {
    return failed(error, true);
  }
  if (opened.ok !== true) return failed(opened.message);

  const docId = Number(opened.doc_id);
  const previousId = Number(opened.previous_id);
  const close = async (): Promise<boolean> => {
    try {
      await run(finishScript(docId, previousId, null));
      return true;
    } catch {
      return false;
    }
  };

  let method: unknown;
  let warnings: unknown;
  if (options.removeBackground) {
    const removed = await removeBackground(connection, docId, options.cutout);
    if (removed.error !== undefined) {
      const closed = await close();
      return failed(`Background removal failed: ${removed.error}`, !closed);
    }
    ({ method, warnings } = removed);
  }

  try {
    const saved = await run(finishScript(docId, previousId, { output, options }));
    if (saved.ok !== true) return failed(saved.message);
    return {
      item: {
        status: 'ok',
        output,
        width: saved.width,
        height: saved.height,
        ...(method === undefined ? {} : { background_method: method }),
        ...(warnings === undefined ? {} : { warnings }),
        ...(opened.already_open === true
          ? { note: 'Already open in Photoshop; exported a copy of the open document.' }
          : {}),
      },
      stop: false,
    };
  } catch (error) {
    return failed(error, !(await close()));
  }
}

/** Runs the single-image recipe on a document of this batch, with the batch timeout. */
async function removeBackground(
  connection: PhotoshopConnection,
  docId: number,
  cutout: Record<string, unknown>
): Promise<{ method?: unknown; warnings?: unknown; error?: string }> {
  const patient = Object.create(connection) as PhotoshopConnection;
  patient.executeScript = (script, timeoutMs, options) =>
    connection.executeScript(script, Math.max(timeoutMs ?? 0, BATCH_SCRIPT_TIMEOUT_MS), options);

  const result = await runWithDocumentId(docId, () =>
    bindRemoveBackground(patient).handler(cutout)
  );
  const [content] = result.content;
  const text = content?.type === 'text' ? content.text : '';
  try {
    const body = JSON.parse(text) as {
      ok?: boolean;
      message?: string;
      details?: { method?: string; warnings?: string[] };
    };
    return body.ok === true
      ? { method: body.details?.method, warnings: body.details?.warnings }
      : { error: body.message ?? 'unknown error' };
  } catch {
    return { error: text || 'unknown error' };
  }
}

/**
 * app.open() returns the existing document when the file is already open.
 * Working on a duplicate then keeps the user's document out of the batch.
 */
function openScript(source: string, { removeBackground, cameraRaw }: Options): string {
  const singleLayer = removeBackground || cameraRaw !== null;
  return `
    ${OPEN_FILE_HELPERS}
    var previousId = app.documents.length > 0 ? app.activeDocument.id : 0;
    var openIds = {};
    for (var i = 0; i < app.documents.length; i++) openIds[app.documents[i].id] = true;
    var doc = null;
    var owned = false;
    try {
      doc = __mcp_openFile(${fileLiteral(source)}, ${needsHeicName(source)});
      var alreadyOpen = openIds[doc.id] === true;
      owned = !alreadyOpen;
      ${isRawFile(source) ? `if (!__mcp_waitUntilReady(doc, ${RAW_READY_MS})) throw new Error('Camera Raw did not finish opening the file.');` : ''}
      var layered = doc.layers.length > 1 || doc.layers[0].typename === 'LayerSet';
      if (alreadyOpen || (${singleLayer} && layered)) {
        var original = doc;
        doc = original.duplicate('mcp-batch-' + (new Date()).getTime(), true);
        if (owned) original.close(SaveOptions.DONOTSAVECHANGES);
        owned = true;
        app.activeDocument = doc;
      }
      if (doc.mode !== DocumentMode.RGB) doc.changeMode(ChangeMode.RGB);
      ${cameraRaw ? cameraRawFilterScript(cameraRaw) : ''}
      return { ok: true, doc_id: doc.id, previous_id: previousId, already_open: alreadyOpen };
    } catch (e) {
      var message = __mcp_error(e);
      if (doc && owned) {
        try { doc.close(SaveOptions.DONOTSAVECHANGES); } catch (eClose) {}
      }
      ${restoreActive('previousId')}
      return { ok: false, message: message };
    }
  `;
}

function restoreActive(idExpression: string): string {
  return `
      for (var r = 0; r < app.documents.length; r++) {
        if (app.documents[r].id === ${idExpression}) {
          app.activeDocument = app.documents[r];
          break;
        }
      }
  `;
}

function finishScript(
  docId: number,
  previousId: number,
  save: { output: string; options: Options } | null
): string {
  return `
    var doc = null;
    for (var i = 0; i < app.documents.length; i++) {
      if (app.documents[i].id === ${docId}) doc = app.documents[i];
    }
    if (!doc) return { ok: false, message: 'The document was closed before the batch finished it.' };
    var outcome = { ok: true };
    try {
      app.activeDocument = doc;
      ${save ? saveScript(save.output, save.options) : ''}
    } catch (e) {
      outcome = { ok: false, message: __mcp_error(e) };
    } finally {
      try { doc.close(SaveOptions.DONOTSAVECHANGES); } catch (eClose) {}
      ${restoreActive(String(previousId))}
    }
    return outcome;
  `;
}

function saveScript(output: string, options: Options): string {
  const { width, height, allowUpscale, format, quality } = options;
  const jpg = format === 'jpg';
  return `
      var w = doc.width.as('px');
      var h = doc.height.as('px');
      var scale = Math.min(${width} > 0 ? ${width} / w : Infinity, ${height} > 0 ? ${height} / h : Infinity);
      if (scale === Infinity || (scale > 1 && !${allowUpscale})) scale = 1;
      if (scale !== 1) {
        doc.resizeImage(
          UnitValue(Math.max(1, Math.round(w * scale)), 'px'),
          UnitValue(Math.max(1, Math.round(h * scale)), 'px'),
          null,
          scale < 1 ? ResampleMethod.BICUBICSHARPER : ResampleMethod.BICUBICSMOOTHER
        );
      }
      ${jpg ? 'doc.flatten();' : ''}
      if (${jpg ? 'doc.bitsPerChannel !== BitsPerChannelType.EIGHT' : 'doc.bitsPerChannel === BitsPerChannelType.THIRTYTWO'}) {
        doc.bitsPerChannel = BitsPerChannelType.EIGHT;
      }
      var outFile = new File(${fileLiteral(output)});
      var saveOptions = ${jpg ? 'new JPEGSaveOptions()' : 'new PNGSaveOptions()'};
      ${jpg ? `saveOptions.quality = ${quality}; saveOptions.embedColorProfile = true;` : 'saveOptions.compression = 6; saveOptions.interlaced = false;'}
      doc.saveAs(outFile, saveOptions, true, Extension.LOWERCASE);
      if (!outFile.exists) throw new Error('Photoshop reported success but wrote no file.');
      outcome.width = doc.width.as('px');
      outcome.height = doc.height.as('px');
  `;
}
