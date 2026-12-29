import { runInNewContext } from 'node:vm';
import type { PhotoshopConnection } from '../../src/platform/connection.js';

/** A descriptor or list as plain data: `{ width: 4 }`, `[{ ... }]`. Units are dropped. */
export type Plain = any;

export interface FakeActionsLayer {
  name?: string;
  kind?: string;
  typename?: string;
  background?: boolean;
  visible?: boolean;
  locked?: boolean;
  /** left, top, right, bottom */
  bounds?: [number, number, number, number];
  textItem?: Record<string, unknown>;
  shadow?: number;
  /** Extra Action Manager properties of the layer, as plain data. */
  props?: Record<string, Plain>;
}

export interface FakeActionsOptions {
  layers?: FakeActionsLayer[];
  /** Index into layers. */
  active?: number;
  mode?: string;
  /** 'faint' is under 50% everywhere, so Photoshop gives it no bounds. */
  selection?: boolean | 'faint';
  /** How many Displace runs work before one throws. */
  failDisplaceAfter?: number;
  /** The mask of the active layer was clicked last. */
  maskTargeted?: boolean;
  /** Tracing the selection finds no outline. */
  emptyOutline?: boolean;
  /** Action Manager properties of the document, as plain data. */
  docProps?: Record<string, Plain>;
  /** Runs after an action is recorded; may throw or change state. */
  onAction?: (event: string, desc: Plain, ps: FakeActions) => void;
}

const px = (value: number) => ({ as: () => value, value });

export type FakeActions = ReturnType<typeof fakeActions>;

/** Runs generated ExtendScript and records every Action Manager call as plain data. */
export function fakeActions(options: FakeActionsOptions = {}) {
  const actions: Array<{ event: string; desc: Plain }> = [];
  const calls: string[] = [];
  let nextId = 1;
  let clock = 0;
  let selection: string | null = options.selection ? 'user' : null;
  /** Displace runs before one fails. */
  let displacesLeft = options.failDisplaceAfter ?? Infinity;

  class Layer {
    id = nextId++;
    name: string;
    kind: string;
    typename: string;
    isBackgroundLayer: boolean;
    private shown: boolean;
    get visible(): boolean {
      return this.shown;
    }
    set visible(value: boolean) {
      if (this.isBackgroundLayer) throw new Error('The command "Show" is not currently available.');
      this.shown = value;
    }
    /** What Photoshop does when a layer becomes the active one. */
    reveal() {
      this.shown = true;
    }
    allLocked: boolean;
    pixelsLocked = false;
    positionLocked = false;
    transparentPixelsLocked = false;
    opacity = 100;
    /** Pixels that a drop shadow adds below the layer. */
    shadow: number;
    box: [number, number, number, number];
    parent: unknown = null;
    textItem?: Record<string, unknown>;
    props: Record<string, Plain>;
    constructor(spec: FakeActionsLayer = {}) {
      this.name = spec.name ?? 'Layer 1';
      this.kind = spec.kind ?? 'LayerKind.NORMAL';
      this.typename = spec.typename ?? 'ArtLayer';
      this.isBackgroundLayer = spec.background ?? false;
      this.shown = spec.visible ?? true;
      this.allLocked = spec.locked ?? false;
      this.box = spec.bounds ?? [0, 0, 400, 300];
      this.shadow = spec.shadow ?? 0;
      this.textItem = spec.textItem;
      this.props = spec.props ?? {};
    }
    get bounds() {
      const [left, top, right, bottom] = this.box;
      return [left, top, right, bottom + this.shadow].map(px);
    }
    get boundsNoEffects() {
      return this.box.map(px);
    }
    rasterize() {
      calls.push(`rasterize ${this.name}`);
      this.kind = 'LayerKind.NORMAL';
    }
    duplicate(other: Layer = this, how = 'PLACEBEFORE') {
      const copy = new Layer({ ...this, bounds: this.box, background: false } as FakeActionsLayer);
      copy.name = `${this.name} copy`;
      copy.parent = this.parent;
      layers.splice(layers.indexOf(other) + (how.endsWith('AFTER') ? 1 : 0), 0, copy);
      return copy;
    }
    translate(x: number | { as(): number }, y: number | { as(): number }) {
      const [dx, dy] = [x, y].map((value) => (typeof value === 'number' ? value : value.as()));
      calls.push(`translate ${dx},${dy}`);
      this.box = [this.box[0] + dx, this.box[1] + dy, this.box[2] + dx, this.box[3] + dy];
    }
    move(other: Layer, how: string) {
      layers.splice(layers.indexOf(this), 1);
      layers.splice(layers.indexOf(other) + (how.endsWith('AFTER') ? 1 : 0), 0, this);
    }
    remove() {
      layers.splice(layers.indexOf(this), 1);
      if (active === this) active = layers[0];
    }
    applyDisplace(sx: number, sy: number, _type: string, _edges: string, file: { fsName: string }) {
      if (doc.activeChannels !== components) throw new Error('would displace the mask');
      if (displacesLeft-- <= 0) throw new Error('the selected area is empty');
      calls.push(
        `displace ${Math.round(sx * 10) / 10},${Math.round(sy * 10) / 10} in ${selection} with ${file.fsName.split(/[\\/]/).pop()}`
      );
    }
    resize(width: number, height: number) {
      calls.push(`resize ${Math.round(width * 100) / 100},${Math.round(height * 100) / 100}`);
      this.onResize?.(width);
    }
    onResize?: (percent: number) => void;
    applyGaussianBlur(radius: number) {
      calls.push(`blur ${radius}`);
    }
  }

  const layers = (options.layers ?? [{ name: 'photo' }]).map((spec) => new Layer(spec));
  let active = layers[options.active ?? 0];
  const components = ['Red', 'Green', 'Blue'].map((name) => ({ name, histogram: [actions] }));
  const channels: unknown[] = [];
  const pathItems: any[] = [];
  const addPath = (name: string, kind: string, points: unknown[] = [1]) => {
    const item = {
      kind,
      subPathItems: points,
      label: name,
      get name() {
        return this.label;
      },
      // Photoshop saves a work path when it gets a name.
      set name(value: string) {
        this.label = value;
        this.kind = 'PathKind.NORMALPATH';
      },
      select: () => calls.push(`select path ${item.label}`),
      deselect: () => calls.push(`deselect path ${item.label}`),
      remove: () => pathItems.splice(pathItems.indexOf(item), 1),
    };
    pathItems.push(item);
    return item;
  };

  /** Enough of a history to go back to: the layer stack, its state and the pixel edits. */
  const snapshot = () => ({
    layers: layers.map((layer) => ({ layer, shown: layer.visible, name: layer.name })),
    active,
    calls: calls.length,
  });

  const doc: Record<string, any> = {
    get activeHistoryState() {
      return snapshot();
    },
    set activeHistoryState(state: ReturnType<typeof snapshot>) {
      layers.splice(0, layers.length, ...state.layers.map(({ layer }) => layer));
      for (const { layer, shown, name } of state.layers) {
        layer.reveal();
        if (!shown) layer.visible = false;
        layer.name = name;
      }
      active = state.active;
      calls.length = state.calls;
    },
    id: 7,
    typename: 'Document',
    name: 'test.psd',
    mode: options.mode ?? 'DocumentMode.RGB',
    bitsPerChannel: 'BitsPerChannelType.EIGHT',
    resolution: 300,
    width: px(400),
    height: px(300),
    layers,
    layerSets: [],
    pathItems,
    componentChannels: components,
    activeChannels: options.maskTargeted ? ['mask'] : components,
    artLayers: {
      add: () => addLayer({ name: 'Layer 1', bounds: [0, 0, 0, 0] }),
    },
    channels: {
      add: () => {
        const channel = {
          name: 'Alpha 1',
          content: '',
          remove: () => channels.splice(channels.indexOf(channel), 1),
        };
        channels.push(channel);
        return channel;
      },
    },
    get activeLayer() {
      return active;
    },
    set activeLayer(layer: Layer) {
      active = layer;
      layer.reveal();
    },
    selection: {
      get bounds() {
        if (selection === null || options.selection === 'faint') throw new Error('No selection');
        return [10, 10, 60, 60].map(px);
      },
      select: (points: number[][]) => {
        selection = `${points[0].map(Math.round)}-${points[2].map(Math.round)}`;
      },
      selectAll: () => (selection = 'all'),
      deselect: () => (selection = null),
      store: (channel: { content: string }) => {
        if (selection === null) throw new Error('No selection');
        channel.content = selection;
      },
      load: (channel: { content: string }) => (selection = channel.content),
      fill: () => calls.push(`fill ${selection}`),
      makeWorkPath: () => {
        throw new Error('The command "Make" is not currently available.');
      },
    },
  };
  for (const layer of layers) layer.parent = doc;

  function addLayer(spec: FakeActionsLayer): Layer {
    const layer = new Layer(spec);
    layer.parent = doc;
    layers.splice(Math.max(0, layers.indexOf(active)), 0, layer);
    active = layer;
    return layer;
  }

  class Reference {
    parts: Plain[] = [];
  }
  for (const name of ['Enumerated', 'Property', 'Class', 'Identifier', 'Index', 'Name']) {
    (Reference.prototype as any)[`put${name}`] = function (...parts: Plain[]) {
      this.parts.push(parts.filter((part) => part !== 'ordinal').join('.'));
    };
  }

  /** Reads and writes plain data through the ActionDescriptor interface. */
  class Descriptor {
    constructor(readonly data: Record<string, Plain> = {}) {}
    get count() {
      return Object.keys(this.data).length;
    }
    hasKey(key: string) {
      return this.data[key] !== undefined;
    }
    private read(key: string) {
      if (this.data[key] === undefined) throw new Error('The requested property does not exist.');
      return this.data[key];
    }
    getObjectValue(key: string) {
      return new Descriptor(this.read(key));
    }
    getList(key: string) {
      return new List(this.read(key));
    }
  }
  class List {
    constructor(readonly data: Plain[] = []) {}
    get count() {
      return this.data.length;
    }
    getObjectValue(index: number) {
      return new Descriptor(this.data[index]);
    }
    getObjectType(index: number) {
      return this.data[index]._obj;
    }
    getDouble(index: number) {
      return this.data[index];
    }
  }
  const plain = (value: Plain): Plain =>
    value instanceof Descriptor || value instanceof List
      ? value.data
      : value instanceof Reference
        ? value.parts
        : value instanceof File
          ? value.fsName
          : value;
  for (const name of ['Boolean', 'Class', 'Double', 'Integer', 'List', 'Path', 'Reference', 'String', 'Data']) {
    (Descriptor.prototype as any)[`put${name}`] = function (key: string, value: Plain) {
      this.data[key] = plain(value);
    };
    (List.prototype as any)[`put${name}`] = function (value: Plain) {
      this.data.push(plain(value));
    };
  }
  for (const name of ['Enumerated', 'UnitDouble']) {
    (Descriptor.prototype as any)[`put${name}`] = function (key: string, _type: string, value: Plain) {
      this.data[key] = plain(value);
    };
  }
  (Descriptor.prototype as any).putObject = function (key: string, type: string, value: Plain) {
    this.data[key] = { _obj: type, ...plain(value) };
  };
  (List.prototype as any).putObject = function (type: string, value: Plain) {
    this.data.push({ _obj: type, ...plain(value) });
  };
  (Descriptor.prototype as any).getUnitDoubleType = () => 'pointsUnit';
  for (const name of ['Boolean', 'Double', 'Integer', 'String', 'UnitDoubleValue', 'EnumerationValue']) {
    (Descriptor.prototype as any)[`get${name}`] = function (key: string) {
      return this.read(key);
    };
  }
  (Descriptor.prototype as any).getObjectType = function (key: string) {
    return this.read(key)._obj;
  };

  class File {
    exists = true;
    constructor(readonly fsName: string) {}
    get name() {
      return this.fsName.split(/[\\/]/).pop();
    }
  }

  const executeAction = (event: string, desc?: Descriptor) => {
    if (event === 'getd') return new Descriptor(active.props);
    const data = desc ? desc.data : {};
    if (data.null?.includes('path.workPath')) {
      for (const item of [...pathItems]) if (item.kind === 'PathKind.WORKPATH') item.remove();
      addPath('Work Path', 'PathKind.WORKPATH');
    }
    if (event === 'make' && data.from) {
      calls.push(`work path from ${selection}, tolerance ${data.tolerance}`);
      for (const item of [...pathItems]) if (item.kind === 'PathKind.WORKPATH') item.remove();
      addPath('Work Path', 'PathKind.WORKPATH', options.emptyOutline ? [] : [1]);
      selection = null;
      return;
    }
    actions.push({ event, desc: data });
    if (event === 'make' && data.null?.[0] === 'layer') addLayer({ name: 'Layer 1', bounds: [0, 0, 0, 0] });
    options.onAction?.(event, data, ps);
  };
  const executeActionGet = (ref: Reference) => {
    if (ref.parts.includes('property.selection')) {
      return new Descriptor(selection === null ? {} : { selection: {} });
    }
    if (ref.parts.includes('application.targetEnum')) return new Descriptor({ currentToolOptions: { brush: 'user brush' } });
    if (options.docProps && ref.parts.some((part) => part.startsWith('document.'))) {
      return new Descriptor(options.docProps);
    }
    const id = ref.parts.map((part) => /^(?:layer|Lyr )\.(\d+)$/.exec(part)?.[1]).find(Boolean);
    const layer = id ? layers.find((candidate) => candidate.id === Number(id))! : active;
    return new Descriptor(layer.props);
  };

  const enumOf = (name: string) =>
    new Proxy({}, { get: (_target, key) => `${name}.${String(key)}` });
  const app: Record<string, any> = {
    documents: [doc],
    activeDocument: doc,
    displayDialogs: 'ALL',
    currentTool: 'moveTool',
    foregroundColor: 'user colour',
    preferences: { rulerUnits: 'Units.CM' },
    stringIDToTypeID: (id: string) => id,
    charIDToTypeID: (id: string) => id,
    typeIDToStringID: (id: string) => id,
    refresh: () => undefined,
    open: (file: File) => {
      calls.push(`open ${file.fsName}`);
      return doc;
    },
  };
  const run = (script: string): unknown => {
    // The real suspendHistory evaluates its second argument in the caller's scope.
    const runnable = script.replace(
      /(?:__mcp_recipe_doc|__undoDoc)\.suspendHistory\(([\s\S]*?)\n\s*\);/,
      'eval([$1][1]);'
    );
    const toSource = `Object.defineProperty(Object.prototype, 'toSource', {
      value: function () { return JSON.stringify(this); }
    });`;
    const result = runInNewContext(`${toSource}\n${runnable}`, {
      app,
      executeAction,
      executeActionGet,
      ActionDescriptor: Descriptor,
      ActionReference: Reference,
      ActionList: List,
      File,
      SolidColor: class {
        rgb = {};
      },
      UnitValue: (value: number) => px(value),
      stringIDToTypeID: (id: string) => id,
      charIDToTypeID: (id: string) => id,
      typeIDToStringID: (id: string) => id,
      $: { sleep: (ms: number) => (clock += ms) },
      Date: class {
        getTime() {
          return clock;
        }
      },
      ...Object.fromEntries(
        [
          'AnchorPosition',
          'BitsPerChannelType',
          'DialogModes',
          'Direction',
          'DisplacementMapType',
          'DocumentMode',
          'ElementPlacement',
          'Justification',
          'LayerKind',
          'PathKind',
          'RasterizeType',
          'SelectionType',
          'TextType',
          'UndefinedAreas',
          'Units',
          'WarpStyle',
        ].map((name) => [name, enumOf(name)])
      ),
    });
    if (typeof result === 'string' && result.startsWith('ERROR:')) throw new Error(result);
    return result;
  };

  const ps = {
    connection: {
      ping: async () => true,
      getVersion: async () => '27.0.0',
      getPhotoshopInfo: () => ({ version: '27.0.0', path: '/fake', isRunning: true }),
      ensureDetected: async () => ({ version: '27.0.0', path: '/fake', isRunning: true }),
      executeScript: async (script: string) => run(script),
    } as unknown as PhotoshopConnection,
    app,
    doc,
    layers,
    channels,
    pathItems,
    addPath,
    actions,
    calls,
    addLayer,
    last: (event: string) => actions.filter((action) => action.event === event).pop()?.desc,
    get active() {
      return active;
    },
    get selection() {
      return selection;
    },
  };
  return ps;
}
