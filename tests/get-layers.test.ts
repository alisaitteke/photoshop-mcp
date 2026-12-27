import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { createLayerTools } from '../src/tools/layer-tools.js';
import { runLayerScript, type FakeDocument, type FakeLayer } from './helpers/fake-layer-document.js';

const nested: FakeDocument = {
  activeLayerId: 4,
  layers: [
    {
      id: 1,
      name: 'Phone',
      artboard: true,
      mode: 'passThrough',
      children: [
        {
          id: 2,
          name: 'Header',
          visible: false,
          mode: 'passThrough',
          children: [
            { id: 3, name: 'Title', layerKind: 3 },
            { id: 4, name: 'Logo', layerKind: 5, clipped: true, opacity: 128, mode: 'multiply' },
          ],
        },
        { id: 5, name: 'Empty', children: [] },
      ],
    },
    { id: 6, name: 'Levels', layerKind: 2, adjustment: 'levels' },
    { id: 7, name: 'title backdrop', layerKind: 4, adjustment: 'gradientLayer', locked: true },
  ],
  background: { id: 8, name: 'Background' },
};

const manyGroups = (groups: number): FakeDocument => ({
  layers: Array.from({ length: groups }, (_, g) => ({
    id: g * 10 + 1,
    name: `Group ${g}`,
    children: [
      { id: g * 10 + 2, name: `Text ${g}`, layerKind: 3 },
      { id: g * 10 + 3, name: `Pixels ${g}` },
    ],
  })),
});

interface Listing {
  layerCount: number;
  total: number;
  returned: number;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
  layers: Array<Record<string, unknown>>;
  context: Record<string, never>;
}

async function getLayers(doc: FakeDocument | null, args: Record<string, unknown> = {}) {
  let reads: Record<string, number> = {};
  let scripts = 0;
  const connection = {
    getPhotoshopInfo: () => ({ version: '2026', path: '/ps', isRunning: true }),
    ensureDetected: async () => ({ version: '2026', path: '/ps', isRunning: true }),
    executeScript: async (wrapped: string) => {
      scripts++;
      // The production wrapper turns thrown errors into "ERROR:"; run its body directly.
      const body = wrapped.split('var result = (function() {')[1].split('})();\n    if (typeof result')[0];
      const run = runLayerScript(body, doc);
      reads = run.reads;
      return run.result;
    },
  } as unknown as PhotoshopConnection;
  const tool = createLayerTools(connection).find((t) => t.tool.name === 'photoshop_get_layers')!;
  const response = await tool.handler(args);
  const text = (response.content[0] as { text: string }).text;
  const json = text.includes('{') ? JSON.parse(text.slice(text.indexOf('{'))) : null;
  return { text, isError: response.isError === true, listing: json as Listing, json, reads, scripts };
}

const names = (listing: Listing) => listing.layers.map((layer) => layer.name);

beforeAll(() => {
  process.env.PHOTOSHOP_MCP_API = 'extendscript';
});
afterAll(() => {
  delete process.env.PHOTOSHOP_MCP_API;
});

describe('photoshop_get_layers without arguments', () => {
  it('returns the whole nested tree of a small document in panel order', async () => {
    const { text, listing } = await getLayers(nested);
    expect(text.startsWith('Layers:\n')).toBe(true);
    expect(names(listing)).toEqual([
      'Phone', 'Header', 'Title', 'Logo', 'Empty', 'Levels', 'title backdrop', 'Background',
    ]);
    expect(listing).toMatchObject({
      layerCount: 8, total: 8, returned: 8, offset: 0, has_more: false, next_offset: null,
    });
  });

  it('keeps the previous fields and DOM value names', async () => {
    const { listing } = await getLayers(nested);
    const byName = Object.fromEntries(listing.layers.map((layer) => [layer.name, layer]));
    expect(byName.Logo).toMatchObject({
      kind: 'LayerKind.SMARTOBJECT', visible: true, opacity: 50.2,
      blendMode: 'BlendMode.MULTIPLY', is_artboard: false,
    });
    expect(byName.Phone).toMatchObject({
      kind: 'LayerSet', blendMode: 'BlendMode.PASSTHROUGH', is_artboard: true,
    });
    expect(byName.Header).toMatchObject({ visible: false, is_artboard: false });
    expect(byName.Title.kind).toBe('LayerKind.TEXT');
    expect(byName.Levels.kind).toBe('LayerKind.LEVELS');
    expect(byName['title backdrop'].kind).toBe('LayerKind.GRADIENTFILL');
    expect(byName.Background).toMatchObject({
      kind: 'LayerKind.NORMAL', opacity: 100, blendMode: 'BlendMode.NORMAL', is_background: true,
    });
  });

  it('places every layer by id, parent, depth and path', async () => {
    const { listing } = await getLayers(nested);
    const byName = Object.fromEntries(listing.layers.map((layer) => [layer.name, layer]));
    expect(byName.Phone).toMatchObject({ id: 1, parent_id: null, depth: 1, child_count: 2 });
    expect(byName.Phone).not.toHaveProperty('parent_path');
    expect(byName.Title).toMatchObject({ id: 3, parent_id: 2, depth: 3, parent_path: 'Phone/Header' });
    expect(byName.Empty).toMatchObject({ parent_id: 1, child_count: 0 });
    expect(byName.Levels).toMatchObject({ parent_id: null, depth: 1 });
  });

  it('flags clipped and locked layers only where they apply', async () => {
    const { listing } = await getLayers(nested);
    expect(listing.layers.filter((l) => l.clipped).map((l) => l.name)).toEqual(['Logo']);
    expect(listing.layers.filter((l) => l.locked).map((l) => l.name)).toEqual(['title backdrop']);
    expect(listing.layers.filter((l) => l.is_background).map((l) => l.name)).toEqual(['Background']);
  });

  it('keeps document and active layer context', async () => {
    const { listing } = await getLayers(nested);
    expect(listing.context).toMatchObject({
      hasDocument: true,
      openDocumentCount: 1,
      document: { id: 77, name: 'fixture.psd', width: 800, layerCount: 4, hasSelection: false },
      activeLayer: {
        id: 4, name: 'Logo', kind: 'LayerKind.SMARTOBJECT', locked: false, isBackground: false,
        bounds: { left: 1, top: 2, right: 30, bottom: 40 },
      },
    });
  });

  it('reports no active layer when none is selected', async () => {
    const { listing } = await getLayers({ ...nested, activeLayerId: undefined });
    expect(listing.context.activeLayer).toBeNull();
  });

  it('works on a document that only has a Background layer', async () => {
    const { listing } = await getLayers({ layers: [], background: { id: 1, name: 'Background' } });
    expect(names(listing)).toEqual(['Background']);
  });

  it('lists the last content layer when there is no Background layer', async () => {
    const { listing } = await getLayers({ layers: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] });
    expect(names(listing)).toEqual(['A', 'B']);
  });

  it('reports an unreadable layer instead of dropping it', async () => {
    const doc = { layers: [{ id: 1, name: 'A', broken: ['visible'] }, { id: 2, name: 'B' }] };
    const { listing } = await getLayers(doc);
    expect(listing.layers[0]).toMatchObject({ name: 'A', error: 'read failed' });
    expect(listing.layers[1]).toMatchObject({ name: 'B', visible: true });
  });

  it('fails when no document is open', async () => {
    const { isError, text } = await getLayers(null);
    expect(isError).toBe(true);
    expect(text).toContain('No active document');
  });
});

describe('photoshop_get_layers paging', () => {
  it('says so in the text when a large document does not fit one page', async () => {
    const { text, listing } = await getLayers(manyGroups(250));
    expect(listing).toMatchObject({
      layerCount: 750, total: 750, returned: 200, has_more: true, next_offset: 200,
    });
    expect(text.split('\n')[0]).toBe('Layers 1-200 of 750. More remain: call again with offset 200.');
  });

  it('covers every layer exactly once across pages', async () => {
    const doc = manyGroups(250);
    const seen: unknown[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const { listing } = await getLayers(doc, { limit: 320, offset });
      seen.push(...listing.layers.map((layer) => layer.id));
      offset = listing.next_offset;
    }
    expect(seen).toHaveLength(750);
    expect(new Set(seen).size).toBe(750);
  });

  it('keeps the parent of a layer whose group is on an earlier page', async () => {
    const { listing } = await getLayers(manyGroups(3), { offset: 4, limit: 1 });
    expect(listing.layers).toMatchObject([{ name: 'Text 1', parent_id: 11, parent_path: 'Group 1' }]);
  });

  it('returns an empty page past the end', async () => {
    const { listing, text } = await getLayers(nested, { offset: 50 });
    expect(listing).toMatchObject({ total: 8, returned: 0, has_more: false, next_offset: null });
    expect(text.split('\n')[0]).toBe('No layers at offset 50; 8 match.');
  });

  it('reads details for the requested page only', async () => {
    const { reads, scripts } = await getLayers(manyGroups(250), { limit: 10 });
    expect(scripts).toBe(1);
    // One per index (250 groups × 4 slots), plus the active layer for context.
    expect(reads.layerSection).toBe(1001);
    for (const key of ['name', 'visible', 'opacity', 'mode', 'layerID']) {
      expect(reads[key]).toBeLessThanOrEqual(20);
    }
  });
});

describe('photoshop_get_layers filters', () => {
  it('searches names without case and keeps the document total', async () => {
    const { listing } = await getLayers(nested, { name_contains: 'TITLE' });
    expect(names(listing)).toEqual(['Title', 'title backdrop']);
    expect(listing).toMatchObject({ layerCount: 8, total: 2 });
  });

  it('passes quotes and non-ASCII text in a search through intact', async () => {
    const layer: FakeLayer = { id: 1, name: 'Başlık "büyük" \\ 字' };
    const { listing } = await getLayers({ layers: [layer] }, { name_contains: 'başlık "büyük" \\ 字' });
    expect(names(listing)).toEqual([layer.name]);
  });

  it.each([
    ['group', ['Header', 'Empty']],
    ['artboard', ['Phone']],
    ['text', ['Title']],
    ['smart_object', ['Logo']],
    ['adjustment', ['Levels']],
    ['shape', ['title backdrop']],
    ['background', ['Background']],
    ['pixel', []],
  ])('filters by kind %s', async (kind, expected) => {
    const { listing } = await getLayers(nested, { kind });
    expect(names(listing)).toEqual(expected);
  });

  it('limits depth and still shows how much each group holds', async () => {
    const { listing } = await getLayers(nested, { max_depth: 1 });
    expect(names(listing)).toEqual(['Phone', 'Levels', 'title backdrop', 'Background']);
    expect(listing.layers[0].child_count).toBe(2);
  });

  it('lists one group by id, without the group itself', async () => {
    const { listing } = await getLayers(nested, { group_id: 1 });
    expect(names(listing)).toEqual(['Header', 'Title', 'Logo', 'Empty']);
  });

  it('lists one group by name and counts max_depth from it', async () => {
    const { listing } = await getLayers(nested, { group_name: 'Phone', max_depth: 1 });
    expect(names(listing)).toEqual(['Header', 'Empty']);
  });

  it('combines filters and pages through the matches', async () => {
    const { listing } = await getLayers(manyGroups(20), { kind: 'text', name_contains: 'text 1', limit: 5, offset: 5 });
    expect(names(listing)).toEqual(['Text 14', 'Text 15', 'Text 16', 'Text 17', 'Text 18']);
    expect(listing).toMatchObject({ layerCount: 60, total: 11, has_more: true, next_offset: 10 });
  });

  it('reports a missing group', async () => {
    const byId = await getLayers(nested, { group_id: 3 });
    expect(byId.isError).toBe(true);
    expect(byId.json).toMatchObject({ ok: false, code: 'layer_not_found' });
    const byName = await getLayers(nested, { group_name: 'nope' });
    expect(byName.json.code).toBe('layer_not_found');
  });

  it('asks for an id when several groups share the name', async () => {
    const doc = { layers: [{ id: 1, name: 'G', children: [] }, { id: 2, name: 'G', children: [] }] };
    const { json, isError } = await getLayers(doc, { group_name: 'G' });
    expect(isError).toBe(true);
    expect(json.code).toBe('ambiguous_name');
    expect(json.message).toContain('1, 2');
  });
});

describe('photoshop_get_layers arguments', () => {
  it.each([
    { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { offset: -1 }, { max_depth: 0 },
    { kind: 'layer' }, { name_contains: 5 }, { group_id: '1); alert(1' }, { group_id: 1, group_name: 'Phone' },
  ])('rejects %j before reaching Photoshop', async (args) => {
    const { json, isError, scripts } = await getLayers(nested, args);
    expect(isError).toBe(true);
    expect(json.code).toBe('invalid_arguments');
    expect(scripts).toBe(0);
  });

  it('treats null and empty strings as not given', async () => {
    const { listing } = await getLayers(nested, {
      limit: null, offset: null, kind: null, name_contains: '', group_id: null, group_name: '', max_depth: null,
    });
    expect(listing.total).toBe(8);
  });
});
