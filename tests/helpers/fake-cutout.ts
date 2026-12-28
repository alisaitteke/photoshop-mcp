import { runInNewContext } from 'node:vm';
import type { PhotoshopConnection } from '../../src/platform/connection.js';

type Rgb = [number, number, number];

interface Mask {
  enabled?: boolean;
  /** The selection or command that created the mask. */
  from: string;
  /** Edits in order, for example `Mnm 2` or `GsnB 3`. */
  ops: string[];
}

export interface CutoutFakeOptions {
  layer?: {
    kind?: string;
    typename?: string;
    background?: boolean;
    visible?: boolean;
    mask?: Mask;
    locked?: boolean;
    /** left, top, right, bottom of the pixels; the canvas is 400 x 400. */
    bounds?: [number, number, number, number];
  };
  /** Visible layers above and below the edited one. */
  above?: string[];
  below?: string[];
  /** Puts the edited layer into a group that is hidden. */
  hiddenGroup?: boolean;
  /** Colours at top left, top right, bottom left, bottom right. */
  corners?: [Rgb, Rgb, Rgb, Rgb];
  mode?: string;
  /** Photoshop's own Remove Background is missing or finds nothing. */
  noNative?: boolean;
  /** The mask hides nothing inside the subject. */
  noHoles?: boolean;
  /** Action ids that throw. */
  failing?: string[];
  activeSelection?: boolean;
}

const px = (value: number) => ({ as: () => value });
const WHITE: Rgb = [255, 255, 255];

/**
 * Models which channel Photoshop edits, the active selection and the layer mask.
 * Those three decide whether a cutout edit reaches the mask, the pixels or nothing.
 */
export function fakeCutout(options: CutoutFakeOptions = {}) {
  const corners = options.corners ?? [WHITE, WHITE, WHITE, WHITE];
  const failing = new Set(options.failing ?? []);
  const log: string[] = [];
  const pixelEdits: string[] = [];
  let selection: string | null = options.activeSelection ? 'user' : null;
  // Photoshop leaves the mask targeted after creating it, and when a masked layer was clicked last.
  let target: 'pixels' | 'mask' | Channel = options.layer?.mask ? 'mask' : 'pixels';

  class Layer {
    name: string;
    kind: string;
    typename: string;
    isBackgroundLayer: boolean;
    private shown: boolean;
    mask: Mask | null;
    private locked = false;
    get allLocked(): boolean {
      return this.locked;
    }
    set allLocked(value: boolean) {
      if (value === this.locked) return;
      this.locked = value;
      // Photoshop shows a hidden layer when a script changes its lock.
      if (!this.isBackgroundLayer) this.shown = true;
    }
    pixelsLocked = false;
    positionLocked = false;
    transparentPixelsLocked = false;
    parent: Parent;
    fill: string | null = null;
    defringed: number | null = null;

    constructor(name: string, from?: Partial<Layer>) {
      this.name = name;
      this.kind = from?.kind ?? 'LayerKind.NORMAL';
      this.typename = from?.typename ?? 'ArtLayer';
      this.isBackgroundLayer = from?.isBackgroundLayer ?? false;
      this.shown = from?.visible ?? true;
      this.mask = from?.mask ? { from: from.mask.from, ops: [...from.mask.ops] } : null;
      this.parent = from?.parent ?? root;
    }
    get bounds() {
      return (first.bounds ?? [0, 0, 400, 400]).map(px);
    }
    get visible(): boolean {
      return this.shown;
    }
    set visible(value: boolean) {
      if (this.isBackgroundLayer) throw new Error('The command "Show" is not currently available.');
      this.shown = value;
    }
    duplicate(): Layer {
      const copy = new Layer(`${this.name} copy`, this);
      copy.allLocked = this.allLocked;
      layers.splice(layers.indexOf(this), 0, copy);
      return copy;
    }
    rasterize(): void {
      this.kind = 'LayerKind.NORMAL';
    }
    remove(): void {
      if (this.allLocked) throw new Error('The command "Delete" is not currently available.');
      layers.splice(layers.indexOf(this), 1);
    }
    move(other: Layer): void {
      layers.splice(layers.indexOf(this), 1);
      layers.splice(layers.indexOf(other) + 1, 0, this);
    }
    adjustLevels(start: number, end: number): void {
      if (!(target instanceof Channel)) throw new Error('The command "Get" is not currently available.');
      target.content += `|levels ${start}-${end}`;
    }
  }

  class Channel {
    name = 'Alpha 1';
    content = '';
    remove(): void {
      channels.splice(channels.indexOf(this), 1);
      target = 'pixels';
    }
  }

  interface Parent {
    typename: string;
    visible?: boolean;
    layers: unknown[];
    parent?: Parent;
  }
  const first = options.layer ?? { background: true };
  const root: Parent = { typename: 'Document', layers: [] };
  const group: Parent = { typename: 'LayerSet', visible: false, layers: [], parent: root };
  const layers: Layer[] = [
    ...(options.above ?? []).map((name) => new Layer(name)),
    new Layer(first.background ? 'Background' : 'photo', {
      kind: first.kind,
      typename: first.typename,
      isBackgroundLayer: first.background ?? false,
      visible: first.visible ?? true,
      mask: first.mask,
      parent: options.hiddenGroup ? group : root,
    }),
    ...(options.below ?? []).map((name) => new Layer(name)),
  ];
  (options.hiddenGroup ? group : root).layers = layers;
  if (options.hiddenGroup) root.layers = [group];
  const channels: Channel[] = [];
  let activeLayer = layers[options.above?.length ?? 0];
  activeLayer.allLocked = first.locked ?? false;
  /** What the composite shows, so a test can tell what a measurement included. */
  const composite = () =>
    layers
      .filter((layer) => layer.visible)
      .map((layer) => layer.name + (layer.mask && layer.mask.enabled !== false ? ' masked' : ''))
      .join('+');
  const components = ['Red', 'Green', 'Blue'];

  const need = () => {
    if (selection === null) throw new Error('No selection');
    return selection;
  };
  const doc = {
    typename: 'Document',
    mode: options.mode ?? 'DocumentMode.RGB',
    width: px(400),
    height: px(400),
    layers,
    layerSets: [],
    componentChannels: components,
    artLayers: {
      add: () => {
        const layer = new Layer('Layer 1');
        layers.splice(layers.indexOf(activeLayer), 0, layer);
        activeLayer = layer;
        return layer;
      },
    },
    channels: {
      add: () => {
        const channel = new Channel();
        channels.push(channel);
        target = channel;
        return channel;
      },
    },
    get activeLayer() {
      return activeLayer;
    },
    set activeLayer(layer: Layer) {
      activeLayer = layer;
      if (!layer.visible) layer.visible = true;
      target = 'pixels';
    },
    set activeChannels(next: unknown[]) {
      target = next === components ? 'pixels' : (next[0] as Channel);
    },
    colorSamplers: {
      add: ([x, y]: Array<{ as(): number }>) => ({
        color: {
          get rgb() {
            if (target !== 'pixels') return { red: 0, green: 0, blue: 0 };
            if (composite() !== activeLayer.name) throw new Error(`sampled ${composite()}`);
            const [red, green, blue] = corners[(x.as() > 200 ? 1 : 0) + (y.as() > 200 ? 2 : 0)];
            return { red, green, blue };
          },
        },
        remove() {},
      }),
    },
    selection: {
      get bounds() {
        if (need() === 'none') throw new Error('No selection');
        return [10, 10, 390, 390].map(px);
      },
      select: () => {
        selection = 'rect';
      },
      selectAll: () => {
        selection = 'all';
      },
      deselect: () => {
        selection = null;
      },
      invert: () => {
        selection = `not(${need()})`;
      },
      contract: (n: { as(): number }) => {
        selection = `${need()} contract ${n.as()}`;
      },
      expand: (n: { as(): number }) => {
        selection = `${need()} expand ${n.as()}`;
      },
      store: (channel: Channel, how?: string) => {
        channel.content = how ? `${channel.content} ${how} ${need()}` : need();
      },
      load: (channel: Channel) => {
        selection = channel.content;
      },
      selectSubject: () => {
        selection = 'subject';
      },
      fill: () => {
        const what = need();
        if (activeLayer.typename === 'LayerSet') {
          throw new Error('The command "Fill" is not currently available.');
        }
        if (target === 'mask') activeLayer.mask?.ops.push(`fill ${what}`);
        else if (target instanceof Channel) target.content += `|fill ${what}`;
        else activeLayer.fill = what;
      },
    },
  };

  class Reference {
    parts: string[] = [];
    putEnumerated(a: string, _b: string, c: string) {
      this.parts.push(a, c);
    }
    putProperty(a: string, b: string) {
      this.parts.push(a, b);
    }
    putClass(a: string) {
      this.parts.push(a);
    }
  }
  class Descriptor {
    values: Record<string, any> = {};
    hasKey(key: string) {
      return key in this.values;
    }
  }
  for (const name of ['Boolean', 'Class', 'Double', 'Integer', 'List', 'Reference', 'String']) {
    (Descriptor.prototype as any)[`put${name}`] = function (key: string, value: unknown) {
      this.values[key] = value;
    };
  }
  for (const name of ['Enumerated', 'Object', 'UnitDouble']) {
    (Descriptor.prototype as any)[`put${name}`] = function (key: string, _type: string, value: unknown) {
      this.values[key] = value;
    };
  }

  const wand = (point: Descriptor, contiguous: boolean) =>
    `${contiguous ? 'connected' : 'all'} ${point.values['Hrzn']},${point.values['Vrtc']}`;

  const executeAction = (id: string, desc?: Descriptor) => {
    if (id === 'getd') return { hasKey: () => activeLayer.mask !== null };
    if (failing.has(id)) throw new Error(`The command "${id}" is not currently available.`);
    log.push(id);
    const values = desc?.values ?? {};
    const isMask = (ref: unknown) => ref instanceof Reference && ref.parts.includes('Msk ');
    switch (id) {
      case 'removeBackground':
        if (options.noNative) throw new Error('not available');
        activeLayer.mask = { from: 'native', ops: [] };
        target = 'mask';
        selection = null;
        return;
      case 'removeLayerBackground':
        throw new Error('not available');
      case 'autoCutout':
        selection = 'subject';
        return;
      case 'ClrR':
        selection = 'color range';
        return;
      case 'setd': {
        const to = values['T   '];
        if (to instanceof Reference) {
          if (isMask(to) && !activeLayer.mask) throw new Error('no mask');
          selection = isMask(to)
            ? ['mask', ...activeLayer.mask!.ops].join(' ')
            : `luminance of ${composite()}`;
        } else if (to.hasKey('userMaskEnabled')) {
          activeLayer.mask!.enabled = to.values.userMaskEnabled;
        } else selection = wand(to, values['Cntg']);
        return;
      }
      case 'SbtF':
        selection = options.noHoles ? 'none' : values['Tlrn'] > 10 ? 'half-hidden holes' : 'holes';
        return;
      case 'AddT':
        selection = `${need()}+${wand(values['T   '], values['Cntg'])}`;
        return;
      case 'slct':
        if (!activeLayer.mask) throw new Error('no mask');
        if (activeLayer.allLocked) throw new Error('The mask is locked');
        target = 'mask';
        return;
      case 'Mnm ':
      case 'Mxm ':
      case 'GsnB': {
        if (!(target instanceof Channel) && (!activeLayer.visible || activeLayer.parent.visible === false)) {
          throw new Error(`The command "${id}" is not currently available.`);
        }
        const op = `${id.trim()} ${values['Rds ']}`;
        if (target instanceof Channel) target.content += `|${op} in ${selection}`;
        else if (target !== 'mask') pixelEdits.push(op);
        else if (selection === null) activeLayer.mask!.ops.push(op);
        else activeLayer.mask!.ops.push(`${op} only inside ${selection}`);
        return;
      }
      case 'Fl  ':
        if (target !== 'mask') pixelEdits.push('fill');
        else activeLayer.mask!.ops.push(`fill ${need()}`);
        return;
      case 'Dlt ':
        activeLayer.mask = null;
        return;
      case 'make':
        // Aimed at the layer instead of its mask channel, Photoshop saves an alpha channel.
        if (!(values.at instanceof Reference && values.at.parts.includes('mask'))) {
          channels.push(new Channel());
          return;
        }
        if (activeLayer.mask) throw new Error('The command "Make" is not currently available.');
        activeLayer.mask = { from: need(), ops: [] };
        target = 'mask';
        selection = null;
        return;
      case 'Dfrg':
        activeLayer.defringed = values['Wdth'];
        return;
      default:
        throw new Error(`unexpected action ${id}`);
    }
  };

  const enumOf = (name: string) =>
    new Proxy({}, { get: (_target, key) => `${name}.${String(key)}` });
  const run = (script: string): unknown => {
    // The real suspendHistory evaluates its second argument in the caller's scope.
    const runnable = script.replace(
      /__mcp_recipe_doc\.suspendHistory\(([\s\S]*?)\n\s*\);/,
      'eval([$1][1]);'
    );
    const result = runInNewContext(runnable, {
      app: {
        documents: [doc],
        activeDocument: doc,
        displayDialogs: 'ALL',
        stringIDToTypeID: (id: string) => id,
        charIDToTypeID: (id: string) => id,
      },
      stringIDToTypeID: (id: string) => id,
      charIDToTypeID: (id: string) => id,
      executeAction,
      executeActionGet: () => ({
        hasKey: () => activeLayer.mask !== null,
        getBoolean: () => activeLayer.mask?.enabled !== false,
      }),
      ActionDescriptor: Descriptor,
      ActionReference: Reference,
      ActionList: class {},
      SolidColor: class {
        rgb = {};
        gray = {};
        lab = { l: 0, a: 0, b: 0 };
      },
      UnitValue: (value: number) => px(value),
      ...Object.fromEntries(
        ['DialogModes', 'DocumentMode', 'ElementPlacement', 'LayerKind', 'RasterizeType', 'SelectionType'].map(
          (name) => [name, enumOf(name)]
        )
      ),
    });
    if (typeof result === 'string' && result.startsWith('ERROR:')) throw new Error(result);
    return result;
  };

  return {
    connection: {
      ping: async () => true,
      getVersion: async () => '27.0.0',
      getPhotoshopInfo: () => ({ version: '27.0.0', path: '/fake', isRunning: true }),
      ensureDetected: async () => ({ version: '27.0.0', path: '/fake', isRunning: true }),
      executeScript: async (script: string) => run(script),
    } as unknown as PhotoshopConnection,
    layers,
    channels,
    group,
    log,
    pixelEdits,
    get active() {
      return activeLayer;
    },
    get selection() {
      return selection;
    },
    get target() {
      return target;
    },
  };
}
