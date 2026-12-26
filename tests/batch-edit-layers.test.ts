import { beforeEach, describe, expect, it } from 'vitest';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../src/platform/script-timeout.js';
import { createBatchTools } from '../src/tools/batch-tools.js';
import { FakeDocument, FakePhotoshop, parseToolResult } from './helpers/fake-photoshop.js';

let ps: FakePhotoshop;
let doc: FakeDocument;

beforeEach(() => {
  ps = new FakePhotoshop();
  doc = ps.app.add(
    new FakeDocument(ps.app, 'art.psd', null, 200, 100, [
      { name: 'Title', text: 'Summer 2026\rSale 2026' },
      { name: 'Hidden', visible: false, layers: [{ name: 'Price', text: '10 USD', visible: false }] },
      { name: 'Copy' },
      { name: 'Copy' },
      { name: 'Locked', readOnly: true },
      { name: 'Stubborn', ignoresRename: true },
      { name: 'Background', background: true },
    ])
  );
});

async function run(args: Record<string, unknown>) {
  const tool = createBatchTools(ps.connection).find(
    (def) => def.tool.name === 'photoshop_batch_edit_layers'
  );
  const result = await tool!.handler(args);
  return { isError: result.isError === true, body: parseToolResult(result) };
}

describe('photoshop_batch_edit_layers', () => {
  it('renames and retypes several layers in one script', async () => {
    const { body } = await run({
      edits: [
        { layer_name: 'Title', new_name: "Ali's başlık", new_text: 'Kış\nindirimi' },
        { layer_id: doc.layer('Price').id, new_text: '20 €' },
      ],
    });
    expect(body.details).toMatchObject({ succeeded: 2, failed: 0 });
    expect(doc.layer("Ali's başlık").textItem?.contents).toBe('Kış\rindirimi');
    expect(doc.layer('Price').textItem?.contents).toBe('20 €');
    expect(ps.scripts).toHaveLength(1);
    expect(ps.scripts[0].timeoutMs).toBe(BATCH_SCRIPT_TIMEOUT_MS);
    expect(ps.scripts[0].script).toContain('suspendHistory');
  });

  it('keeps hidden layers and groups hidden and restores the active layer', async () => {
    const active = doc.activeLayer;
    await run({
      edits: [
        { layer_name: 'Price', new_name: 'Cost' },
        { layer_name: 'Hidden', new_name: 'Still hidden' },
      ],
    });
    expect(doc.layer('Cost').visible).toBe(false);
    expect(doc.layer('Still hidden').visible).toBe(false);
    expect(doc.activeLayer).toBe(active);
  });

  it('does not reveal a hidden active layer when it is restored', async () => {
    doc.activeLayer = doc.layer('Price');
    doc.layer('Price').visible = false;
    await run({ edits: [{ layer_name: 'Title', new_name: 'T' }] });
    expect(doc.activeLayer).toBe(doc.layer('Price'));
    expect(doc.layer('Price').visible).toBe(false);
  });

  it('resolves every target before editing, so names can be swapped', async () => {
    const title = doc.layer('Title');
    const hidden = doc.layer('Hidden');
    await run({
      edits: [
        { layer_name: 'Title', new_name: 'Hidden' },
        { layer_name: 'Hidden', new_name: 'Title' },
      ],
    });
    expect([title.name, hidden.name]).toEqual(['Hidden', 'Title']);
  });

  it('reports each problem and still applies the rest', async () => {
    const { body } = await run({
      edits: [
        { layer_name: 'Copy', new_name: 'x' },
        { layer_name: 'Nope', new_name: 'x' },
        { layer_name: 'Locked', new_name: 'x' },
        { layer_name: 'Stubborn', new_name: 'x' },
        { layer_name: 'Background', new_name: 'x' },
        { layer_name: 'Hidden', new_text: 'x' },
        { layer_name: 'Title', new_name: 'Done' },
      ],
    });
    const errors = body.details.items.map((item: any) => item.error ?? null);
    expect(errors[0]).toMatch(/2 layers.*ids/);
    expect(errors[0]).toContain(String(doc.layer('Copy').id));
    expect(errors[1]).toMatch(/not found/);
    expect(errors[2]).toMatch(/locked/);
    expect(errors[3]).toMatch(/did not apply/);
    expect(errors[4]).toMatch(/Background/);
    expect(errors[5]).toMatch(/not a text layer/);
    expect(errors[6]).toBeNull();
    expect(body).toMatchObject({ ok: true, details: { succeeded: 1, failed: 6 } });
  });

  it('finds and replaces literally in text or in names', async () => {
    const text = await run({ find: '2026', replace: '$& 2027' });
    expect(text.body.details.succeeded).toBe(1);
    expect(doc.layer('Title').textItem?.contents).toBe('Summer $& 2027\rSale $& 2027');
    const names = await run({ find: 'Copy', replace: 'Card', find_in: 'names' });
    expect(names.body.details.succeeded).toBe(2);
    expect(doc.layers.filter((layer) => layer.name === 'Card')).toHaveLength(2);
  });

  it('fails instead of silently doing nothing when nothing matches', async () => {
    const { isError, body } = await run({ find: 'zzz', replace: 'y' });
    expect(isError).toBe(true);
    expect(body.code).toBe('no_match');
  });

  it.each([
    [{}, 'edits or find'],
    [{ edits: [], find: '' }, 'edits or find'],
    [{ edits: [{ new_name: 'x' }] }, 'edits[0]'],
    [{ edits: [{ layer_name: 'x' }] }, 'edits[0]'],
    [{ edits: [{ layer_name: 'x', new_name: '  ' }] }, 'edits[0]'],
    [{ find: 'x' }, 'replace'],
    [{ edits: [{ layer_name: 'x', new_name: 'y' }], find: 'a', replace: 'b' }, 'not both'],
  ])('rejects invalid arguments %j', async (args, message) => {
    const { body } = await run(args);
    expect(body.code).toBe('invalid_arguments');
    expect(body.message).toContain(message);
    expect(ps.scripts).toHaveLength(0);
  });
});
