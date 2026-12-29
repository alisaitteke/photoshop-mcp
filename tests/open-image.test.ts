import { describe, expect, it } from 'vitest';
import { createImagePlacementTools } from '../src/tools/image-placement-tools.js';
import { fakeActions } from './helpers/fake-actions.js';

async function open(filePath: string, busyReads = 0) {
  const ps = fakeActions();
  let left = busyReads;
  Object.defineProperty(ps.doc.componentChannels[0], 'histogram', {
    get: () => {
      if (left-- > 0) throw new Error('The command is not currently available.');
      return [1];
    },
  });
  const tool = createImagePlacementTools(ps.connection).find(
    (definition) => definition.tool.name === 'photoshop_open_image'
  )!;
  const result = await tool.handler({ filePath });
  return { ps, text: (result.content as Array<{ text: string }>)[0].text };
}

describe('photoshop_open_image', () => {
  it('waits until a RAW file accepts edits', async () => {
    const { text } = await open('/in/a.ARW', 5);
    expect(text).toContain('"ready":true');
    expect(text).not.toContain('still rendering');
  });

  it('gives up after 15 seconds and says what to do', async () => {
    const { text } = await open('/in/a.cr3', Infinity);
    expect(text).toContain('"ready":false');
    expect(text).toContain('photoshop_ping');
  });

  it('does not wait for other files', async () => {
    const { ps, text } = await open("/in/it's.jpg", Infinity);
    expect(ps.calls).toEqual(["open /in/it's.jpg"]);
    expect(text).not.toContain('ready');
  });
});
