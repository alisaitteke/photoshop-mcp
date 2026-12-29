import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ExtendScriptSnippets } from '../src/api/extendscript.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { createSelectionTools } from '../src/tools/selection-tools.js';

interface Doc {
  name: string;
  mode: string;
  bitsPerChannel: string;
  [key: string]: unknown;
}

function fakePhotoshop(docOptions: Partial<Doc> = {}) {
  const opened: string[] = [];
  const closed: string[] = [];
  const actions: Array<{ event: string; values: Record<string, unknown>; on: string }> = [];
  const written = new Set<string>();

  class Descriptor {
    values: Record<string, unknown> = {};
    putObject(key: string, type: string, value: Descriptor) {
      this.values[key] = { type, ...value.values };
    }
  }
  for (const kind of ['Boolean', 'Class', 'Integer', 'Path', 'Reference', 'String']) {
    (Descriptor.prototype as unknown as Record<string, unknown>)[`put${kind}`] = function (
      this: Descriptor,
      key: string,
      value: unknown
    ) {
      this.values[key] = value;
    };
  }
  (Descriptor.prototype as unknown as Record<string, unknown>).putEnumerated = function (
    this: Descriptor,
    key: string,
    _type: string,
    value: string
  ) {
    this.values[key] = value;
  };

  const app: Record<string, unknown> = {
    documents: [] as Doc[],
    charIDToTypeID: (id: string) => id,
    stringIDToTypeID: (id: string) => id,
  };
  const makeDoc = (name: string, options: Partial<Doc> = {}): Doc => {
    const doc: Doc = {
      name,
      mode: 'RGB',
      bitsPerChannel: '8',
      layers: [{ name: 'Layer 1' }],
      activeLayer: { name: 'Layer 1', duplicate() {} },
      flatten() {
        if (/^photo$/.test(name)) throw new Error('changed the document of the user');
      },
      changeMode(mode: string) {
        doc.mode = mode;
      },
      duplicate() {
        const copy = makeDoc(`${doc.name} copy`, { mode: doc.mode, bitsPerChannel: doc.bitsPerChannel });
        app.activeDocument = copy;
        return copy;
      },
      close: () => closed.push(doc.name),
      ...options,
    };
    return doc;
  };
  const document = makeDoc('photo', docOptions);
  (app.documents as Doc[]).push(document);
  app.activeDocument = document;
  app.open = (file: { path: string }) => {
    opened.push(file.path);
    const documents = app.documents as Doc[];
    const existing = documents.find(({ name }) => name === file.path);
    if (existing) return existing;
    const opening = makeDoc(file.path);
    documents.push(opening);
    return opening;
  };

  const sandbox = {
    app,
    File: class {
      constructor(public path: string) {}
      get exists() {
        return written.has(this.path) || !/\.(webp|avif)$/.test(this.path);
      }
    },
    ActionDescriptor: Descriptor,
    ActionReference: class {
      putEnumerated() {}
    },
    DialogModes: { NO: 'NO' },
    SaveOptions: { DONOTSAVECHANGES: 'NO' },
    ElementPlacement: { PLACEATBEGINNING: 'TOP' },
    DocumentMode: { RGB: 'RGB' },
    ChangeMode: { RGB: 'RGB' },
    BitsPerChannelType: { EIGHT: '8' },
    executeAction(event: string, desc?: Descriptor) {
      const active = app.activeDocument as Doc;
      actions.push({ event, values: desc?.values ?? {}, on: `${active.name} ${active.mode} ${active.bitsPerChannel}` });
      if (event === 'save') written.add((desc?.values.in as { path: string }).path);
    },
  };
  const run = (snippet: string) =>
    runInNewContext(`(function () {${snippet}\n})()`, sandbox) as Record<string, unknown>;
  return { app, document, opened, closed, actions, run };
}

describe('image stack', () => {
  const files = ['C:\\Photos\\one.png', 'C:\\Photos\\it\'s "two".png', '/photos/three.png'];

  it('opens every file, also from paths with backslashes and quotes', () => {
    const { run, opened, closed, actions } = fakePhotoshop();
    expect(run(ExtendScriptSnippets.imageStackMode(files, 'medn'))).toMatchObject({
      stacked: true,
      file_count: 3,
    });
    expect(opened).toEqual(files);
    expect(closed).toEqual(files.slice(1));
    expect(actions.map(({ event }) => event)).toEqual([
      'selectAllLayers',
      'newPlacedLayer',
      'applyImageStackPluginRenderer',
    ]);
    expect(actions[2].values).toEqual({ 'Nm  ': 'medn', imageStackPlugin: 'medn' });
  });

  it('works on a copy of a file that is already open', () => {
    const { run, closed } = fakePhotoshop({ name: files[1] });
    run(ExtendScriptSnippets.imageStackMode(files, 'medn'));
    expect(closed).toEqual([`${files[1]} copy`, files[2]]);
  });
});

describe('WebP and AVIF export', () => {
  it('saves a WebP copy with the quality', () => {
    const { run, actions } = fakePhotoshop();
    expect(run(ExtendScriptSnippets.exportAs('C:\\out\\a.webp', 'WEBP', 70))).toMatchObject({ ok: true });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      event: 'save',
      on: 'photo RGB 8',
      values: { copy: true, as: { type: 'WebPFormat', compression: 'compressionLossy', quality: 70 } },
    });
  });

  it('saves an AVIF copy', () => {
    const { run, actions } = fakePhotoshop();
    expect(run(ExtendScriptSnippets.exportAs('/out/a.avif', 'AVIF', 60))).toMatchObject({ ok: true });
    expect(actions[0].values).toMatchObject({ as: { type: 'AVIFFormat', colorQuality: 60 } });
  });

  it('converts a copy when the format cannot hold the document', () => {
    const { run, actions, app, document, closed } = fakePhotoshop({ mode: 'CMYK', bitsPerChannel: '16' });
    expect(run(ExtendScriptSnippets.exportAs('/out/a.webp', 'WEBP', 70))).toMatchObject({ ok: true });
    expect(actions[0].on).toBe('photo copy RGB 8');
    expect(closed).toEqual(['photo copy']);
    expect(document).toMatchObject({ mode: 'CMYK', bitsPerChannel: '16' });
    expect(app.activeDocument).toBe(document);
  });
});

describe('content-aware fill', () => {
  it('says what to do on a layer without pixels', async () => {
    const connection = {
      ensureDetected: async () => ({ version: '28.1.0', path: '/x', isRunning: true }),
      getPhotoshopInfo: () => ({ version: '28.1.0', path: '/x', isRunning: true }),
      executeScript: async () => ({
        ok: false,
        code: 'layer_not_raster',
        message: 'Content-aware fill needs a pixel layer.',
        suggested_next_tool: 'photoshop_rasterize_layer',
      }),
    } as unknown as PhotoshopConnection;
    const tool = createSelectionTools(connection).find(
      (definition) => definition.tool.name === 'photoshop_content_aware_fill'
    );
    const result = await tool!.handler({});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('photoshop_rasterize_layer');
  });
});
