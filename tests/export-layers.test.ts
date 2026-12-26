import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../src/platform/script-timeout.js';
import { createBatchTools } from '../src/tools/batch-tools.js';
import { FakeDocument, FakePhotoshop, parseToolResult } from './helpers/fake-photoshop.js';

let root: string;
let output: string;
let ps: FakePhotoshop;
let doc: FakeDocument;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'psmcp-layers-'));
  output = join(root, 'out');
  ps = new FakePhotoshop();
  ps.app.add(new FakeDocument(ps.app, 'other.psd', null, 10, 10));
  doc = ps.app.add(
    new FakeDocument(ps.app, 'art.psd', null, 200, 100, [
      { name: 'Title', text: 'Hi' },
      { name: 'Icons', layers: [{ name: 'star' }, { name: 'moon', visible: false }] },
      { name: 'Draft', visible: false, layers: [{ name: 'sketch' }] },
      { name: 'Curves 1', kind: 'LayerKind.CURVES' },
      { name: 'Blank', empty: true },
    ])
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function run(args: Record<string, unknown> = {}) {
  const tool = createBatchTools(ps.connection).find(
    (def) => def.tool.name === 'photoshop_export_layers'
  );
  const result = await tool!.handler({ output_dir: output, ...args });
  return { isError: result.isError === true, body: parseToolResult(result) };
}
const files = () => readdirSync(output).sort();
const saved = (name: string) => JSON.parse(readFileSync(join(output, name), 'utf8'));

describe('photoshop_export_layers', () => {
  it('exports visible top-level layers and groups, trimmed', async () => {
    const { body } = await run();
    expect(files()).toEqual(['Icons.png', 'Title.png']);
    expect(saved('Icons.png')).toMatchObject({ layer: 'Icons', trimmed: true, layerVisible: true });
    expect(body.details).toMatchObject({ succeeded: 2, skipped: 2, failed: 0 });
  });

  it('exports single layers at any depth, or only groups', async () => {
    await run({ include: 'layers' });
    expect(files()).toEqual(['Title.png', 'star.png']);
    rmSync(output, { recursive: true });
    await run({ include: 'groups', include_hidden: true });
    expect(files()).toEqual(['Draft.png', 'Icons.png']);
  });

  it('exports named or numbered layers even when hidden and reports unknown ones', async () => {
    const { body } = await run({
      layer_names: ['sketch', 'nope'],
      layer_ids: [doc.layer('moon').id],
      trim: false,
    });
    expect(files()).toEqual(['moon.png', 'sketch.png']);
    expect(saved('moon.png')).toMatchObject({ trimmed: false, width: 200, layerVisible: true });
    expect(body.details.items).toContainEqual(
      expect.objectContaining({ layer: 'nope', status: 'failed' })
    );
    expect(doc.layer('moon').visible).toBe(false);
  });

  it('turns layer names into safe, unique file names', async () => {
    doc = ps.app.add(
      new FakeDocument(ps.app, 'n.psd', null, 9, 9, [
        { name: 'a/b:c' },
        { name: "Ali's çığ 写真" },
        { name: 'Logo' },
        { name: 'logo' },
        { name: '../..' },
        { name: 'CON' },
      ])
    );
    await run();
    expect(files()).toEqual(
      ['a_b_c.png', "Ali's çığ 写真.png", 'Logo.png', 'logo-2.png', '_.png', 'CON_.png'].sort()
    );
  });

  it('releases a clipped layer so it is not hidden by the empty base', async () => {
    ps.app.add(new FakeDocument(ps.app, 'c.psd', null, 9, 9, [{ name: 'clip', grouped: true }]));
    await run();
    expect(saved('clip.png').layerGrouped).toBe(false);
  });

  it('does not overwrite existing files by default, and never the open document', async () => {
    mkdirSync(output);
    writeFileSync(join(output, 'Title.png'), 'keep');
    await run();
    expect(readFileSync(join(output, 'Title.png'), 'utf8')).toBe('keep');
    doc.path = join(output, 'Title.png');
    const { body } = await run({ overwrite: true, layer_names: ['Title', 'Icons'] });
    expect(readFileSync(join(output, 'Title.png'), 'utf8')).toBe('keep');
    expect(body.details).toMatchObject({ succeeded: 1, failed: 1 });
  });

  it('continues after a failed save, closes its documents and restores the active one', async () => {
    ps.app.failSaveFor = 'Title.png';
    const before = [...ps.app.open_];
    const { body } = await run();
    expect(body.details).toMatchObject({ succeeded: 1, failed: 1 });
    expect(ps.app.open_).toEqual(before);
    expect(ps.app.current).toBe(doc);
    expect(ps.scripts.every((s) => s.timeoutMs === BATCH_SCRIPT_TIMEOUT_MS)).toBe(true);
  });

  it('returns the shared envelope when no document is open', async () => {
    ps = new FakePhotoshop();
    const { isError, body } = await run();
    expect(isError).toBe(true);
    expect(body.code).toBe('no_active_document');
  });
});
