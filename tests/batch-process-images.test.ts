import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runWithDocumentId } from '../src/core/document-target.js';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../src/platform/script-timeout.js';
import { createBatchTools } from '../src/tools/batch-tools.js';
import { FakeDocument, FakePhotoshop, parseToolResult } from './helpers/fake-photoshop.js';

let root: string;
let input: string;
let output: string;
let ps: FakePhotoshop;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'psmcp-batch-'));
  input = join(root, 'in');
  output = join(root, 'out');
  mkdirSync(input);
  ps = new FakePhotoshop();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function addImages(...names: string[]): void {
  for (const name of names) writeFileSync(join(input, name), `source ${name}`);
}

async function run(args: Record<string, unknown>) {
  const tool = createBatchTools(ps.connection).find(
    (def) => def.tool.name === 'photoshop_batch_process_images'
  );
  const result = await tool!.handler({ output_dir: output, ...args });
  return { isError: result.isError === true, body: parseToolResult(result) };
}

const statuses = (body: Record<string, any>) =>
  Object.fromEntries(body.details.items.map((i: any) => [basename(i.file), i.status]));
const saved = (name: string) => JSON.parse(readFileSync(join(output, name), 'utf8'));

describe('photoshop_batch_process_images', () => {
  it('exports every image in a folder and ignores other files', async () => {
    addImages('a.jpg', 'b.png', 'notes.txt', '._a.jpg');
    const { body } = await run({ input_dir: input });
    expect(body.ok).toBe(true);
    expect(readdirSync(output).sort()).toEqual(['a.png', 'b.png']);
    expect(body.details).toMatchObject({ succeeded: 2, failed: 0, skipped: 0 });
  });

  it('accepts a list of files and keeps going after a broken one', async () => {
    addImages('good.jpg', 'later.jpg');
    writeFileSync(join(input, 'broken.jpg'), 'corrupt');
    const { body } = await run({
      files: ['good.jpg', 'broken.jpg', 'missing.jpg', 'later.jpg'].map((n) => join(input, n)),
    });
    expect(statuses(body)).toEqual({
      'good.jpg': 'ok',
      'broken.jpg': 'failed',
      'missing.jpg': 'failed',
      'later.jpg': 'ok',
    });
    expect(body.details.items[1].error).toContain("isn't valid");
    expect(ps.app.open_).toHaveLength(0);
  });

  it('reports an error when nothing could be processed', async () => {
    writeFileSync(join(input, 'broken.jpg'), 'corrupt');
    const { isError, body } = await run({ input_dir: input });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'batch_failed' });
    expect(body.details.items[0].status).toBe('failed');
  });

  it('handles apostrophes, non-ASCII and percent signs in paths', async () => {
    const name = "Ali's %20 çığ 写真";
    addImages(`${name}.jpg`);
    const { body } = await run({ input_dir: input });
    expect(body.details.succeeded).toBe(1);
    expect(readdirSync(output)).toEqual([`${name}.png`]);
  });

  it('fits the image inside the box without upscaling by default', async () => {
    addImages('a.jpg');
    await run({ input_dir: input, width_px: 1000, height_px: 1000 });
    expect(saved('a.png')).toMatchObject({ width: 1000, height: 500 });
    await run({ input_dir: input, width_px: 8000, suffix: '-big' });
    expect(saved('a-big.png')).toMatchObject({ width: 4000, height: 2000 });
    await run({ input_dir: input, width_px: 8000, suffix: '-up', allow_upscale: true });
    expect(saved('a-up.png')).toMatchObject({ width: 8000, height: 4000 });
  });

  it('writes flattened JPEGs', async () => {
    addImages('a.png');
    await run({ input_dir: input, format: 'jpg' });
    expect(saved('a.jpg')).toMatchObject({ format: 'jpg', flattened: true });
  });

  it('removes the background with the existing recipe', async () => {
    addImages('a.jpg');
    const { body } = await run({ input_dir: input, remove_background: true });
    expect(saved('a.png').masked).toBe(true);
    expect(body.details.items[0].background_method).toBe('remove_background');
  });

  it('passes the cutout options to the recipe and reports its warnings per image', async () => {
    addImages('a.jpg', 'b.jpg');
    const { body } = await run({
      input_dir: input,
      remove_background: true,
      cutout: { edge_shift_px: -1, feather_px: 2 },
    });
    const cuts = ps.scripts.filter(({ script }) => script.includes('__mcp_tryNativeRemoveBackground'));
    expect(cuts).toHaveLength(2);
    for (const { script } of cuts) expect(script).toContain('__mcp_refineMask(doc, -1, 2, fillHoles)');
    // The fake has no mask filters, so the recipe warns and the cutout is still saved.
    for (const item of body.details.items) {
      expect(item).toMatchObject({ status: 'ok', warnings: [expect.stringContaining('edge options')] });
    }
  });

  it('accepts an empty cutout object on a resize-only batch', async () => {
    addImages('a.jpg');
    const { body } = await run({ input_dir: input, cutout: {} });
    expect(body.ok).toBe(true);
  });

  it('leaves warnings out when there are none', async () => {
    addImages('a.jpg');
    const { body } = await run({ input_dir: input, remove_background: true });
    expect(body.details.items[0]).not.toHaveProperty('warnings');
  });

  it('rejects cutout options that would be ignored or are unknown', async () => {
    addImages('a.jpg');
    for (const args of [
      { cutout: { feather_px: 2 } },
      { remove_background: true, cutout: { method: 'magic' } },
      { remove_background: true, cutout: 'soft' },
    ]) {
      const { body } = await run({ input_dir: input, ...args });
      expect(body).toMatchObject({ ok: false, code: 'invalid_arguments' });
    }
    expect(ps.scripts).toEqual([]);
  });

  it('closes the document and saves nothing when background removal fails', async () => {
    addImages('a.jpg');
    ps.intercept = (script) =>
      script.includes('__mcp_tryNativeRemoveBackground') ? new Error('ERROR: no subject') : undefined;
    const { body } = await run({ input_dir: input, remove_background: true });
    expect(body.details.items[0]).toMatchObject({ status: 'failed' });
    expect(body.details.items[0].error).toContain('no subject');
    expect(readdirSync(output)).toEqual([]);
    expect(ps.app.open_).toHaveLength(0);
  });

  it('skips existing outputs unless overwrite is set', async () => {
    addImages('a.jpg', 'b.jpg');
    mkdirSync(output);
    writeFileSync(join(output, 'a.png'), 'keep me');
    const first = await run({ input_dir: input });
    expect(statuses(first.body)).toEqual({ 'a.jpg': 'skipped', 'b.jpg': 'ok' });
    expect(readFileSync(join(output, 'a.png'), 'utf8')).toBe('keep me');
    const second = await run({ input_dir: input, overwrite: true });
    expect(statuses(second.body)).toEqual({ 'a.jpg': 'ok', 'b.jpg': 'ok' });
    expect(saved('a.png').format).toBe('png');
  });

  it('never overwrites a source file, even with overwrite', async () => {
    addImages('a.png', 'b.jpg');
    const { body } = await run({ input_dir: input, output_dir: input, overwrite: true });
    expect(statuses(body)).toEqual({ 'a.png': 'failed', 'b.jpg': 'ok' });
    expect(readFileSync(join(input, 'a.png'), 'utf8')).toBe('source a.png');
  });

  it('gives sources that share a base name different outputs', async () => {
    addImages('a.jpg', 'a.tif');
    await run({ input_dir: input });
    expect(readdirSync(output).sort()).toEqual(['a-2.png', 'a.png']);
  });

  it('reads camera RAW and HEIF files from a folder', async () => {
    addImages('IMG_1.ARW', 'b.cr3', 'c.heic', 'd.raw');
    const { body } = await run({ input_dir: input, format: 'jpg' });
    expect(statuses(body)).toEqual({ 'IMG_1.ARW': 'ok', 'b.cr3': 'ok', 'c.heic': 'ok' });
  });

  it('keeps the JPG of a RAW and JPG pair apart', async () => {
    addImages('IMG_1.ARW', 'IMG_1.JPG');
    await run({ input_dir: input, format: 'jpg' });
    expect(readdirSync(output).sort()).toEqual(['IMG_1-2.jpg', 'IMG_1.jpg']);
    expect(readdirSync(input).sort()).toEqual(['IMG_1.ARW', 'IMG_1.JPG']);
  });

  it('waits until Camera Raw has finished opening a file', async () => {
    addImages('a.nef');
    ps.app.busyReads = 3;
    const { body } = await run({ input_dir: input, camera_raw: { exposure: 1 } });
    expect(statuses(body)).toEqual({ 'a.nef': 'ok' });
  });

  it('applies the light settings to every image', async () => {
    addImages('a.arw', 'b.jpg');
    await run({ input_dir: input, camera_raw: { exposure: 0.5, shadows: 20 } });
    for (const name of ['a.png', 'b.png']) {
      expect(saved(name).cameraRaw).toMatchObject({ Ex12: 0.5, Sh12: 20, Cr12: 0 });
    }
  });

  it('adjusts the light before it removes the background', async () => {
    addImages('a.jpg');
    await run({ input_dir: input, remove_background: true, camera_raw: { shadows: 20 } });
    expect(saved('a.png')).toMatchObject({ masked: true, cameraRaw: { Sh12: 20 } });
    const order = ps.scripts.map(({ script }) =>
      script.includes('Adobe Camera Raw Filter') ? 'light' : script.includes('removeBackground') ? 'cut' : 'save'
    );
    expect(order).toEqual(['light', 'cut', 'save']);
  });

  it('opens .hif files through a copy that it deletes', async () => {
    addImages('a.hif');
    ps.app.tempDir = join(root, 'temp');
    mkdirSync(ps.app.tempDir);
    const { body } = await run({ input_dir: input });
    expect(statuses(body)).toEqual({ 'a.hif': 'ok' });
    expect(readdirSync(ps.app.tempDir)).toEqual([]);
    expect(ps.app.open_).toEqual([]);
  });

  it.each([
    [{}, 'nothing to do'],
    [{ exposure: 9 }, 'exposure must be between -5 and 5'],
    ['bright', 'must be an object'],
  ])('rejects camera_raw %j before opening anything', async (camera_raw, message) => {
    addImages('a.jpg');
    const { body } = await run({ input_dir: input, camera_raw });
    expect(body).toMatchObject({ code: 'invalid_arguments' });
    expect(body.message).toContain(message);
    expect(ps.scripts).toEqual([]);
  });

  it('leaves documents the user had open alone and restores the active one', async () => {
    addImages('open.jpg', 'other.jpg');
    const opened = ps.app.add(
      new FakeDocument(ps.app, 'open.jpg', join(input, 'open.jpg'), 100, 50)
    );
    const active = ps.app.add(new FakeDocument(ps.app, 'work.psd', null, 10, 10));
    const { body } = await run({ input_dir: input });
    expect(body.details.succeeded).toBe(2);
    expect(ps.app.open_).toEqual([opened, active]);
    expect(ps.app.current).toBe(active);
    expect(body.details.items[0].note).toMatch(/already open/i);
  });

  it('closes its document when saving fails', async () => {
    addImages('a.jpg', 'b.jpg');
    ps.app.failSaveFor = 'a.png';
    const { body } = await run({ input_dir: input });
    expect(statuses(body)).toEqual({ 'a.jpg': 'failed', 'b.jpg': 'ok' });
    expect(ps.app.open_).toHaveLength(0);
  });

  it('stops when Photoshop stops answering and lists what was not attempted', async () => {
    addImages('a.jpg', 'b.jpg', 'c.jpg');
    let calls = 0;
    ps.intercept = () => (++calls > 2 ? new Error('Script execution timeout') : undefined);
    const { body } = await run({ input_dir: input });
    expect(statuses(body)).toEqual({ 'a.jpg': 'ok', 'b.jpg': 'failed', 'c.jpg': 'not_attempted' });
    expect(calls).toBe(3);
  });

  it('uses the batch timeout for every script and ignores a stray document_id', async () => {
    addImages('a.jpg');
    const { body } = await runWithDocumentId(999999, () =>
      run({ input_dir: input, remove_background: true })
    );
    expect(body.details.succeeded).toBe(1);
    expect(ps.scripts.map((s) => s.timeoutMs)).toEqual(
      ps.scripts.map(() => BATCH_SCRIPT_TIMEOUT_MS)
    );
  });

  it('refuses a second batch while one is running', async () => {
    addImages('a.jpg', 'b.jpg');
    const first = run({ input_dir: input });
    const second = await run({ input_dir: input });
    expect(second.body).toMatchObject({ ok: false, code: 'batch_in_progress' });
    expect((await first).body.details.succeeded).toBe(2);
    expect((await run({ input_dir: input })).body.details.skipped).toBe(2);
  });

  it.each([
    [{}, 'input_dir or files'],
    [{ input_dir: 'relative/dir' }, 'absolute'],
    [{ files: ['relative.jpg'] }, 'absolute'],
    [{ files: ['/x/a.jpg'], output_dir: '' }, 'output_dir'],
    [{ files: ['/x/a.jpg'], suffix: '/../x' }, 'suffix'],
    [{ files: ['/x/a.jpg'], format: 'webp' }, 'format'],
    [{ files: ['/x/a.jpg'], width_px: -5 }, 'width_px'],
  ])('rejects invalid arguments %j', async (args, message) => {
    const { isError, body } = await run(args);
    expect(isError).toBe(true);
    expect(body.code).toBe('invalid_arguments');
    expect(body.message).toContain(message);
    expect(ps.scripts).toHaveLength(0);
  });
});
