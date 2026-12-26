import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhotoshopAPIFactory } from '../src/api/photoshop-api.js';
import { runWithDocumentId } from '../src/core/document-target.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { MacOSExecutor } from '../src/platform/macos-executor.js';
import { WindowsExecutor } from '../src/platform/windows-executor.js';

const USER_DOC = 1;
const TARGET_DOC = 2;

interface FakeDoc {
  id: number;
}

/** The slice of the Photoshop DOM the wrapper and the guard touch. */
function fakePhotoshop(ids: number[]) {
  const documents: FakeDoc[] = ids.map((id) => ({ id }));
  let active: FakeDoc | undefined = documents[0];
  const app = {
    documents,
    preferences: {},
    get activeDocument() {
      if (!active) throw new Error('No such element');
      return active;
    },
    set activeDocument(doc: FakeDoc) {
      active = doc;
    },
    open(id: number) {
      active = { id };
      documents.push(active);
    },
    close(id: number) {
      documents.splice(
        documents.findIndex((d) => d.id === id),
        1
      );
      active = documents[documents.length - 1];
    },
  };
  const sandbox = {
    app,
    $: { writeln: () => {} },
    DialogModes: {},
    Units: {},
    TypeUnits: {},
  };
  return { app, run: (jsx: string): unknown => runInNewContext(jsx, sandbox) };
}

describe.each([
  ['MacOSExecutor', () => new MacOSExecutor()],
  ['WindowsExecutor', () => new WindowsExecutor()],
])('%s restores the user document', (_name, createExecutor) => {
  beforeEach(() => {
    vi.stubEnv('PHOTOSHOP_MCP_API', 'extendscript');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Real API wrapper and executor queue; only the OS bridge is replaced. */
  async function setup(ids: number[]) {
    const photoshop = fakePhotoshop(ids);
    const executor = createExecutor();
    (
      executor as unknown as { executeScript(script: string): Promise<unknown> }
    ).executeScript = async (script) => {
      const output = String(photoshop.run(script));
      if (output.startsWith('ERROR:')) throw new Error(output.slice(6).trim());
      return output;
    };
    const info = { version: '27.0.0', path: '/ps', isRunning: true };
    const connection = {
      getPhotoshopInfo: () => info,
      ensureDetected: async () => info,
      executeScript: (script: string, timeout?: number) => executor.execute(script, timeout),
    } as unknown as PhotoshopConnection;
    const api = await new PhotoshopAPIFactory(connection).createAPI();
    return { app: photoshop.app, api };
  }

  it('runs on the target, then returns to the previous document', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    const ranOn = await runWithDocumentId(TARGET_DOC, () =>
      api.executeScript('return app.activeDocument.id;')
    );
    expect(ranOn).toBe(String(TARGET_DOC));
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('returns to the previous document when the script throws', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    await expect(
      runWithDocumentId(TARGET_DOC, () => api.executeScript("throw new Error('boom');"))
    ).rejects.toThrow('boom');
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('does not stay on a temporary document a failed script left open', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    await expect(
      runWithDocumentId(TARGET_DOC, () => api.executeScript("app.open(9); throw new Error('boom');"))
    ).rejects.toThrow('boom');
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('keeps a document the script opened in front', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    await runWithDocumentId(TARGET_DOC, () => api.executeScript('app.open(9); return 1;'));
    expect(app.activeDocument.id).toBe(9);
  });

  it('restores after the target itself was closed', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC, 3]);
    await runWithDocumentId(TARGET_DOC, () => api.executeScript('app.close(2); return 1;'));
    expect(app.activeDocument.id).toBe(USER_DOC);
  });

  it('does not fail when the previous document was closed', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    const result = await runWithDocumentId(TARGET_DOC, () =>
      api.executeScript('app.close(1); return "ok";')
    );
    expect(result).toBe('ok');
    expect(app.activeDocument.id).toBe(TARGET_DOC);
  });

  it('works with no document open', async () => {
    const { api } = await setup([]);
    await expect(
      runWithDocumentId(TARGET_DOC, () => api.executeScript('return "ok";'))
    ).resolves.toBe('ok');
  });

  it('leaves document switches alone when no document_id was given', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC]);
    await api.executeScript('app.activeDocument = app.documents[1]; return 1;');
    expect(app.activeDocument.id).toBe(TARGET_DOC);
  });

  it('keeps each queued call on its own target', async () => {
    const { app, api } = await setup([USER_DOC, TARGET_DOC, 3]);
    const script = 'return app.activeDocument.id;';
    const results = await Promise.all([
      runWithDocumentId(TARGET_DOC, () => api.executeScript(script)),
      api.executeScript(script),
      runWithDocumentId(3, () => api.executeScript(script)),
    ]);
    expect(results).toEqual(['2', '1', '3']);
    expect(app.activeDocument.id).toBe(USER_DOC);
  });
});
