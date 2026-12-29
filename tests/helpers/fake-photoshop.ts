import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { PhotoshopConnection } from '../../src/platform/connection.js';

/**
 * Small Photoshop DOM that runs the generated ExtendScript for real, so tests
 * assert on files and layer state instead of on script text.
 */

const px = (value: number) => ({ as: () => value });

export interface FakeLayerSpec {
  name: string;
  visible?: boolean;
  kind?: string;
  text?: string;
  background?: boolean;
  empty?: boolean;
  grouped?: boolean;
  layers?: FakeLayerSpec[];
  /** Setting name or contents throws. */
  readOnly?: boolean;
  /** Setting the name is silently ignored. */
  ignoresRename?: boolean;
}

let nextId = 1;

export class FakeLayer {
  id = nextId++;
  typename: string;
  kind: string;
  visible: boolean;
  isBackgroundLayer: boolean;
  grouped: boolean;
  layers?: FakeLayer[];
  textItem?: { contents: string };
  private currentName: string;

  constructor(
    private readonly spec: FakeLayerSpec,
    private readonly doc: FakeDocument
  ) {
    this.typename = spec.layers ? 'LayerSet' : 'ArtLayer';
    this.kind = spec.kind ?? (spec.text === undefined ? 'LayerKind.NORMAL' : 'LayerKind.TEXT');
    this.visible = spec.visible ?? true;
    this.isBackgroundLayer = spec.background ?? false;
    this.grouped = spec.grouped ?? false;
    this.currentName = spec.name;
    this.layers = spec.layers?.map((child) => new FakeLayer(child, doc));
    if (spec.text !== undefined) {
      let contents = spec.text;
      const touch = () => this.touch();
      this.textItem = {
        get contents() {
          return contents;
        },
        set contents(value: string) {
          touch();
          contents = value;
        },
      };
    }
  }

  get name(): string {
    return this.currentName;
  }

  set name(value: string) {
    this.touch();
    if (!this.spec.ignoresRename) this.currentName = value;
  }

  get bounds() {
    return (this.spec.empty ? [0, 0, 0, 0] : [10, 10, 40, 30]).map(px);
  }

  /** Photoshop activates and reveals the layer that a script edits. */
  private touch(): void {
    if (this.spec.readOnly) throw new Error('The layer is locked');
    this.doc.activeLayer = this;
  }

  duplicate(target: FakeDocument): void {
    if (this.doc.app.activeDocument !== this.doc) throw new Error('Source document is not active');
    target.layers.unshift(new FakeLayer({ ...this.spec, visible: this.visible }, target));
  }
}

export class FakeDocument {
  id = nextId++;
  layers: FakeLayer[];
  mode = 'DocumentMode.RGB';
  bitsPerChannel = 'BitsPerChannelType.EIGHT';
  resolution = 72;
  colorProfileName = 'sRGB IEC61966-2.1';
  flattened = false;
  trimmed = false;
  masked = false;
  /** Values of the last Camera Raw run. */
  cameraRaw?: Record<string, unknown>;
  /** Reads that fail before the document accepts edits. */
  busyReads = 0;
  get componentChannels() {
    if (this.busyReads-- > 0) throw new Error('The command is not currently available.');
    return [{ histogram: [1] }];
  }
  private active: FakeLayer | undefined;

  constructor(
    readonly app: FakeApp,
    public name: string,
    public path: string | null,
    private w: number,
    private h: number,
    specs: FakeLayerSpec[] = [{ name: 'Background', background: true }]
  ) {
    this.layers = specs.map((spec) => new FakeLayer(spec, this));
    this.active = this.layers[0];
  }

  get width() {
    return px(this.w);
  }
  get height() {
    return px(this.h);
  }
  get fullName() {
    if (!this.path) throw new Error('The document has not yet been saved');
    return { fsName: this.path };
  }
  get activeLayer(): FakeLayer | undefined {
    return this.active;
  }
  set activeLayer(layer: FakeLayer | undefined) {
    this.active = layer;
    if (layer) layer.visible = true;
  }

  allLayers(from = this.layers): FakeLayer[] {
    return from.flatMap((layer) => [layer, ...this.allLayers(layer.layers ?? [])]);
  }
  layer(name: string): FakeLayer {
    const found = this.allLayers().find((layer) => layer.name === name);
    if (!found) throw new Error(`no fake layer ${name}`);
    return found;
  }

  duplicate(name: string): FakeDocument {
    const copy = new FakeDocument(this.app, name, null, this.w, this.h);
    this.app.add(copy);
    return copy;
  }
  changeMode(mode: string): void {
    this.mode = mode.replace('ChangeMode', 'DocumentMode');
  }
  resizeImage(w: { as(): number }, h: { as(): number }): void {
    this.w = w.as();
    this.h = h.as();
  }
  flatten(): void {
    this.flattened = true;
  }
  revealAll(): void {}
  trim(): void {
    this.trimmed = true;
  }
  saveAs(file: { fsName: string }, options: { format: string }): void {
    if (this.app.failSaveFor && file.fsName.includes(this.app.failSaveFor)) {
      throw new Error('Could not save');
    }
    writeFileSync(
      file.fsName,
      JSON.stringify({
        format: options.format,
        width: this.w,
        height: this.h,
        flattened: this.flattened,
        trimmed: this.trimmed,
        masked: this.masked,
        layer: this.layers[0]?.name,
        layerVisible: this.layers[0]?.visible,
        layerGrouped: this.layers[0]?.grouped,
        cameraRaw: this.cameraRaw,
      })
    );
  }
  close(): void {
    const { app } = this;
    app.closed.push(this);
    app.open_.splice(app.open_.indexOf(this), 1);
    if (app.current === this) app.current = app.open_[app.open_.length - 1] ?? null;
  }
}

export class FakeApp {
  open_: FakeDocument[] = [];
  current: FakeDocument | null = null;
  closed: FakeDocument[] = [];
  displayDialogs = 'ALL';
  preferences = {};
  failSaveFor?: string;
  /** Set to make opened documents refuse edits for a while, as Camera Raw does. */
  busyReads = 0;
  tempDir = tmpdir();
  refresh = () => undefined;
  imageSize = { width: 4000, height: 2000 };

  get documents() {
    const add = (w: number, h: number, _res: number, name: string) => {
      const doc = new FakeDocument(this, name, null, w, h, [{ name: 'Layer 1', empty: true }]);
      this.add(doc);
      return doc;
    };
    return Object.assign([...this.open_], { add });
  }
  get activeDocument(): FakeDocument {
    if (!this.current) throw new Error('No active document');
    return this.current;
  }
  set activeDocument(doc: FakeDocument) {
    this.current = doc;
  }
  add(doc: FakeDocument): FakeDocument {
    this.open_.push(doc);
    this.current = doc;
    return doc;
  }
  open(file: { fsName: string }): FakeDocument {
    const already = this.open_.find((doc) => doc.path === file.fsName);
    if (already) {
      this.current = already;
      return already;
    }
    if (readFileSync(file.fsName, 'utf8') === 'corrupt') {
      throw new Error("Could not open the file because it isn't valid");
    }
    const { width, height } = this.imageSize;
    const doc = this.add(new FakeDocument(this, basename(file.fsName), file.fsName, width, height));
    doc.busyReads = this.busyReads;
    return doc;
  }
  stringIDToTypeID(id: string): string {
    return id;
  }
  charIDToTypeID(id: string): string {
    return id;
  }
}

const enumOf = (name: string) =>
  new Proxy({}, { get: (_target, key) => `${name}.${String(key)}` });

export class FakePhotoshop {
  app = new FakeApp();
  scripts: Array<{ script: string; timeoutMs?: number }> = [];
  /** Return an Error to make the transport fail for this script. */
  intercept?: (script: string) => Error | undefined;
  subjectFound = true;

  readonly connection = {
    getPhotoshopInfo: () => ({ version: '27.0.0', path: '/fake' }),
    ensureDetected: async () => ({ version: '27.0.0', path: '/fake' }),
    ping: async () => true,
    executeScript: async (script: string, timeoutMs?: number) => this.run(script, timeoutMs),
  } as unknown as PhotoshopConnection;

  private run(script: string, timeoutMs?: number): unknown {
    this.scripts.push({ script, timeoutMs });
    const failure = this.intercept?.(script);
    if (failure) throw failure;

    const { app } = this;
    const executeAction = (id: string, desc?: { values: Record<string, unknown> }) => {
      if (id === 'Adobe Camera Raw Filter') {
        app.activeDocument.cameraRaw = desc!.values;
        return;
      }
      if (id !== 'removeBackground') throw new Error(`unexpected action ${id}`);
      if (!this.subjectFound) throw new Error('no subject');
      app.activeDocument.masked = true;
    };
    class FakeFile {
      fsName: string;
      constructor(path: string) {
        this.fsName = decodeURIComponent(path);
      }
      get exists() {
        return existsSync(this.fsName);
      }
      get displayName() {
        return basename(this.fsName);
      }
      copy(target: string) {
        copyFileSync(this.fsName, target);
        return true;
      }
      remove() {
        rmSync(this.fsName);
      }
    }
    // The real suspendHistory evaluates its second argument in the caller's scope.
    const runnable = script.replace(
      /__mcp_recipe_doc\.suspendHistory\(([\s\S]*?)\n\s*\);/,
      'eval([$1][1]);'
    );
    const result = runInNewContext(runnable, {
      app,
      File: FakeFile,
      $: { writeln: () => undefined, sleep: () => undefined },
      UnitValue: function (value: number) {
        return px(value);
      },
      ActionDescriptor: class {
        values: Record<string, unknown> = {};
        putReference() {}
        putString() {}
        putEnumerated() {}
        putDouble(key: string, value: number) {
          this.values[key] = value;
        }
        putInteger(key: string, value: number) {
          this.values[key] = value;
        }
      },
      Folder: { temp: { fsName: app.tempDir } },
      ActionReference: class {
        putEnumerated() {}
      },
      PNGSaveOptions: class {
        format = 'png';
      },
      JPEGSaveOptions: class {
        format = 'jpg';
      },
      stringIDToTypeID: (id: string) => id,
      charIDToTypeID: (id: string) => id,
      executeAction,
      executeActionGet: () => ({ hasKey: () => app.activeDocument.masked }),
      ...Object.fromEntries(
        [
          'BitsPerChannelType',
          'ChangeMode',
          'DialogModes',
          'DocumentFill',
          'DocumentMode',
          'ElementPlacement',
          'Extension',
          'LayerKind',
          'NewDocumentMode',
          'ResampleMethod',
          'SaveOptions',
          'TrimType',
          'TypeUnits',
          'Units',
        ].map((name) => [name, enumOf(name)])
      ),
    }) as string;
    if (typeof result === 'string' && result.startsWith('ERROR:')) throw new Error(result);
    return result;
  }
}

export function parseToolResult(result: { content: unknown }): Record<string, any> {
  const [first] = result.content as Array<{ text: string }>;
  return JSON.parse(first.text);
}
