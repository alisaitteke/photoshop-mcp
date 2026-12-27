import vm from 'node:vm';

export interface FakeLayer {
  id: number;
  name: string;
  /** Action Manager layerKind; ignored for groups. */
  layerKind?: number;
  /** stringID of the first entry in the adjustment list. */
  adjustment?: string;
  children?: FakeLayer[];
  artboard?: boolean;
  visible?: boolean;
  /** 0-255, as Action Manager reports it. */
  opacity?: number;
  mode?: string;
  clipped?: boolean;
  locked?: boolean;
  /** Properties whose read throws. */
  broken?: string[];
}

export interface FakeDocument {
  /** Top of the layer panel first. */
  layers: FakeLayer[];
  background?: FakeLayer;
  activeLayerId?: number;
}

type Slot = { section: 'layerSectionStart' | 'layerSectionEnd' | 'layerSectionContent'; layer: FakeLayer };

/** Bottom to top, with an end marker under each group, as Photoshop indexes them from 1. */
function flatten(layers: FakeLayer[]): Slot[] {
  return [...layers].reverse().flatMap((layer): Slot[] =>
    layer.children
      ? [
          { section: 'layerSectionEnd', layer: { id: -layer.id, name: '</Layer group>' } },
          ...flatten(layer.children),
          { section: 'layerSectionStart', layer },
        ]
      : [{ section: 'layerSectionContent', layer }]
  );
}

/**
 * Runs a script against a stand-in for the parts of ExtendScript it may use.
 * executeAction, layer collections and activeLayer are absent or throw, so a
 * script that walks the DOM or changes the document fails.
 */
export function runLayerScript(script: string, doc: FakeDocument | null) {
  const reads: Record<string, number> = {};
  const slots = doc ? flatten(doc.layers) : [];
  const ids = new Map<string, number>();
  const s2t = (name: string): number => {
    if (!ids.has(name)) ids.set(name, ids.size + 1000);
    return ids.get(name)!;
  };
  const nameOf = (id: number) => [...ids].find(([, value]) => value === id)?.[0] ?? '';

  const descriptor = (values: Record<string, unknown>) => {
    const get = (key: number) => {
      const name = nameOf(key);
      if (!(name in values)) throw new Error(`missing key ${name}`);
      return values[name];
    };
    return {
      hasKey: (key: number) => nameOf(key) in values,
      getInteger: get,
      getString: get,
      getBoolean: get,
      getDouble: get,
      getUnitDoubleValue: get,
      getObjectValue: get,
      getList: get,
      getEnumerationValue: (key: number) => s2t(get(key) as string),
    };
  };

  const propertiesOf = (slot: Slot): Record<string, unknown> => {
    const { layer, section } = slot;
    const isBackground = layer === doc?.background;
    return {
      layerSection: section,
      layerID: layer.id,
      name: layer.name,
      visible: layer.visible ?? true,
      // Photoshop leaves opacity and mode off the Background layer.
      ...(isBackground ? {} : { opacity: layer.opacity ?? 255, mode: layer.mode ?? 'normal' }),
      group: layer.clipped ?? false,
      layerKind: section === 'layerSectionStart' ? 7 : (layer.layerKind ?? 1),
      layerLocking: descriptor({ protectAll: layer.locked ?? false }),
      bounds: descriptor({ left: 1, top: 2, right: 30, bottom: 40 }),
      ...(layer.children ? { artboardEnabled: layer.artboard ?? false } : {}),
      ...(layer.adjustment
        ? { adjustment: { count: 1, getObjectType: () => s2t(layer.adjustment!) } }
        : {}),
    };
  };

  class ActionReference {
    property = '';
    slot: Slot | undefined;
    isDocument = false;
    putProperty(_cls: number, key: number) {
      this.property = nameOf(key);
    }
    putIndex(_cls: number, index: number) {
      this.slot =
        index === 0 && doc?.background
          ? { section: 'layerSectionContent', layer: doc.background }
          : slots[index - 1];
    }
    putEnumerated(cls: number) {
      if (nameOf(cls) === 'document') this.isDocument = true;
      else {
        const all = doc?.background
          ? [...slots, { section: 'layerSectionContent' as const, layer: doc.background }]
          : slots;
        this.slot = all.find((entry) => entry.layer.id === doc?.activeLayerId);
      }
    }
  }

  const executeActionGet = (ref: ActionReference) => {
    if (!ref.property) throw new Error('full descriptor reads are too slow for this tool');
    if (ref.isDocument) return descriptor({ numberOfLayers: slots.length });
    reads[ref.property] = (reads[ref.property] ?? 0) + 1;
    if (!ref.slot) throw new Error('The object "layer" is not currently available.');
    if (ref.slot.layer.broken?.includes(ref.property)) throw new Error('read failed');
    const all = propertiesOf(ref.slot);
    return descriptor(ref.property in all ? { [ref.property]: all[ref.property] } : {});
  };

  const activeDocument = {
    id: 77,
    name: 'fixture.psd',
    width: { as: () => 800 },
    height: { as: () => 600 },
    resolution: 72,
    mode: 'DocumentMode.RGB',
    get backgroundLayer() {
      if (!doc?.background) throw new Error('No such element');
      return {};
    },
    get selection(): unknown {
      throw new Error('No such element');
    },
    get layers(): unknown {
      throw new Error('DOM layer walk');
    },
    get activeLayer(): unknown {
      throw new Error('DOM activeLayer access');
    },
  };

  const context = vm.createContext({
    app: { documents: { length: doc ? 1 : 0 }, activeDocument },
    stringIDToTypeID: s2t,
    ActionReference,
    executeActionGet,
    __reads: reads,
  });
  // ExtendScript is ES3: these do not exist there.
  vm.runInContext(
    `delete Array.prototype.indexOf; delete Array.prototype.map; delete Array.prototype.filter;
     delete Array.prototype.forEach; delete String.prototype.trim; delete String.prototype.includes;
     delete Object.keys; JSON = undefined;`,
    context
  );
  const result = vm.runInContext(`(function () { ${script} })()`, context) as unknown;
  return { result: structuredClone(JSON.parse(JSON.stringify(result))), reads };
}
