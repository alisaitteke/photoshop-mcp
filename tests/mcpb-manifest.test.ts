import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'mcpb/manifest.json'), 'utf8')) as {
  user_config: Record<string, Record<string, unknown>>;
};

// Keys and types the MCPB 0.4 manifest schema accepts for a user_config option.
// The schema is strict: any other key makes Claude Desktop reject the bundle.
const ALLOWED_KEYS = [
  'type',
  'title',
  'description',
  'required',
  'default',
  'multiple',
  'sensitive',
  'min',
  'max',
];
const ALLOWED_TYPES = ['string', 'number', 'boolean', 'directory', 'file'];

describe('MCPB manifest user_config', () => {
  it.each(Object.entries(manifest.user_config))('%s follows the schema', (_name, option) => {
    expect(Object.keys(option).filter((key) => !ALLOWED_KEYS.includes(key))).toEqual([]);
    expect(ALLOWED_TYPES).toContain(option.type);
    expect(option.title).toEqual(expect.any(String));
    expect(option.description).toEqual(expect.any(String));
  });
});
