import { describe, expect, it, vi } from 'vitest';
import { PhotoshopAPIFactory } from '../src/api/photoshop-api.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { createStateTools } from '../src/tools/state-tools.js';

/** Runs the tool script against a Photoshop that only has this preference. */
function setup(stored: boolean | undefined) {
  const state = { value: stored, sets: 0 };
  class ActionReference {
    putProperty() {}
    putEnumerated() {}
  }
  class ActionDescriptor {
    value?: boolean;
    to?: ActionDescriptor;
    putReference() {}
    putBoolean(_key: string, value: boolean) {
      this.value = value;
    }
    putObject(_key: string, _type: string, value: ActionDescriptor) {
      this.to = value;
    }
  }
  const globals = {
    ActionReference,
    ActionDescriptor,
    DialogModes: { NO: 'no' },
    stringIDToTypeID: (name: string) => name,
    executeActionGet: () => ({
      getObjectValue: () => ({
        hasKey: () => state.value !== undefined,
        getBoolean: () => state.value,
      }),
    }),
    executeAction: (_event: string, desc: ActionDescriptor) => {
      state.sets += 1;
      state.value = desc.to?.value;
    },
  };
  vi.spyOn(PhotoshopAPIFactory.prototype, 'createAPI').mockResolvedValue({
    executeScript: async (script: string) =>
      new Function(...Object.keys(globals), script)(...Object.values(globals)),
  } as never);
  const tool = createStateTools({} as PhotoshopConnection).find(
    ({ tool: { name } }) => name === 'photoshop_set_home_screen'
  )!;
  const call = async (args: Record<string, unknown>) => {
    const result = await tool.handler(args);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { state, call };
}

describe('photoshop_set_home_screen', () => {
  it('changes the preference and returns the previous value', async () => {
    const { state, call } = setup(true);
    expect(await call({ show: false })).toMatchObject({
      ok: true,
      details: { show: false, previous: true },
    });
    expect(state).toEqual({ value: false, sets: 1 });
  });

  it('does not write a value that is already set', async () => {
    const { state, call } = setup(false);
    expect(await call({ show: false })).toMatchObject({ ok: true, details: { previous: false } });
    expect(state.sets).toBe(0);
  });

  it('says so when Photoshop does not have the preference', async () => {
    expect(await setup(undefined).call({ show: false })).toMatchObject({
      ok: false,
      code: 'version_unsupported',
    });
  });

  it('asks for a boolean', async () => {
    expect(await setup(true).call({ show: 'no' })).toMatchObject({ code: 'invalid_arguments' });
  });
});
