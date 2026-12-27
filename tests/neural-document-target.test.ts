import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoshopConnection } from '../src/platform/connection.js';

vi.mock('../src/platform/uxp-bridge-client.js', () => ({
  invokeNeuralFilter: vi.fn(),
  isUxpBridgeReachable: async () => true,
}));

const { invokeNeuralFilter } = await import('../src/platform/uxp-bridge-client.js');
const { wrapDocumentIdHandler, withActiveDocumentRestore } =
  await import('../src/core/document-target.js');
const { createNeuralTools } = await import('../src/tools/neural-tools.js');
const { bindEnhancePortrait } = await import('../src/tools/recipes/enhance-portrait.js');

const USER_DOC = 1;
const TARGET_DOC = 2;
const OTHER_DOC = 3;
const invoke = vi.mocked(invokeNeuralFilter);

function setup() {
  const documents = [{ id: USER_DOC }, { id: TARGET_DOC }, { id: OTHER_DOC }];
  const app = { documents, preferences: {}, activeDocument: documents[0] };
  const sandbox = { app, $: { writeln: () => {} }, DialogModes: {}, Units: {}, TypeUnits: {} };
  const info = { version: '27.0.0', path: '/ps', isRunning: true };
  const connection = {
    getVersion: async () => info.version,
    getPhotoshopInfo: () => info,
    ensureDetected: async () => info,
    // Same restore wrapper the platform executors apply.
    executeScript: async (script: string) => {
      const output = String(runInNewContext(withActiveDocumentRestore(script), sandbox));
      if (output.startsWith('ERROR:')) throw new Error(output.slice(6).trim());
      return output;
    },
  } as unknown as PhotoshopConnection;
  const neural = wrapDocumentIdHandler(
    'photoshop_neural_filter',
    createNeuralTools(connection)[0].handler
  );
  const portrait = wrapDocumentIdHandler(
    'photoshop_recipe_enhance_portrait',
    bindEnhancePortrait(connection).handler
  );
  return { app, neural, portrait };
}

describe('neural filters honor document_id', () => {
  beforeEach(() => vi.stubEnv('PHOTOSHOP_MCP_API', 'extendscript'));
  afterEach(() => {
    vi.unstubAllEnvs();
    invoke.mockReset();
  });

  it('filters the target, then returns to the user document', async () => {
    const { app, neural } = setup();
    let filtered: number | undefined;
    invoke.mockImplementation(async () => {
      filtered = app.activeDocument.id;
      return { ok: true };
    });
    const result = await neural({ filter: 'colorize', document_id: TARGET_DOC });
    expect(result.isError).toBeFalsy();
    expect(filtered).toBe(TARGET_DOC);
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('returns to the user document when the filter fails', async () => {
    const { app, neural } = setup();
    invoke.mockResolvedValue({ ok: false, error: 'boom' });
    const result = await neural({ filter: 'colorize', document_id: TARGET_DOC });
    expect(result.isError).toBe(true);
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('does not pull the user back when they switched documents meanwhile', async () => {
    const { app, neural } = setup();
    invoke.mockImplementation(async () => {
      app.activeDocument = app.documents[2];
      return { ok: true };
    });
    await neural({ filter: 'colorize', document_id: TARGET_DOC });
    expect(app.activeDocument.id).toBe(OTHER_DOC);
  });

  it('runs no filter when the target is not open', async () => {
    const { app, neural } = setup();
    await expect(neural({ filter: 'colorize', document_id: 99 })).rejects.toThrow(
      /document_not_found/
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('uses the active document without an id', async () => {
    const { app, neural } = setup();
    let filtered: number | undefined;
    invoke.mockImplementation(async () => {
      filtered = app.activeDocument.id;
      return { ok: true };
    });
    await neural({ filter: 'colorize', document_id: null });
    expect(filtered).toBe(USER_DOC);
  });

  it('targets the document for neural skin in enhance_portrait', async () => {
    const { app, portrait } = setup();
    let filtered: number | undefined;
    invoke.mockImplementation(async () => {
      filtered = app.activeDocument.id;
      return { ok: false, error: 'stop here' };
    });
    await portrait({ use_neural_skin: true, document_id: TARGET_DOC });
    expect(filtered).toBe(TARGET_DOC);
    expect(app.activeDocument.id).toBe(USER_DOC);
  });
});
