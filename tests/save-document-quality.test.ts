import { describe, expect, it } from 'vitest';
import { createDocumentTools } from '../src/tools/document-tools.js';
import { fakeActions } from './helpers/fake-actions.js';

async function save(args: Record<string, unknown>) {
  const ps = fakeActions();
  const scripts: string[] = [];
  (ps.connection as unknown as { executeScript: (script: string) => Promise<unknown> }).executeScript =
    async (script: string) => {
      scripts.push(script);
      return { path: '/tmp/out.jpg' };
    };
  const tool = createDocumentTools(ps.connection).find(
    (definition) => definition.tool.name === 'photoshop_save_document'
  )!;
  const result = await tool.handler(args);
  const text = (result.content as Array<{ text: string }>)[0].text;
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { result, body, scripts };
}

describe('photoshop_save_document quality', () => {
  it('rejects the 0-100 scale of photoshop_export_as with a clear error', async () => {
    const { result, body, scripts } = await save({
      path: '/tmp/out.jpg',
      format: 'JPEG',
      quality: 80,
    });
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(String(body?.message)).toContain('1-12');
    expect(String(body?.message)).toContain('0-100');
    expect(scripts).toEqual([]);
  });

  it('treats quality 0 as out of range instead of silently using 8', async () => {
    const { result, body, scripts } = await save({
      path: '/tmp/out.jpg',
      format: 'JPEG',
      quality: 0,
    });
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(scripts).toEqual([]);
  });

  it('uses the default quality 8 when quality is omitted', async () => {
    const { result, scripts } = await save({ path: '/tmp/out.jpg', format: 'JPEG' });
    expect(result.isError).toBeFalsy();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('jpegOptions.quality = 8;');
  });

  it('saves with a valid 1-12 quality', async () => {
    const { result, scripts } = await save({ path: '/tmp/out.jpg', format: 'JPEG', quality: 11 });
    expect(result.isError).toBeFalsy();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('jpegOptions.quality = 11;');
  });
});
