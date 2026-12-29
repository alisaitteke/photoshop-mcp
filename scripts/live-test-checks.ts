import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANIMATED_WEBP, TRANSPARENT_WEBP, jpegSize, writePng } from './live-test-files.js';

export interface ToolReply {
  isError: boolean;
  text: string;
  image?: Buffer;
}

export interface LiveTest {
  run(
    name: string,
    args?: Record<string, unknown>,
    opts?: { required?: boolean; skip?: string; expectError?: boolean }
  ): Promise<boolean>;
  call(name: string, args?: Record<string, unknown>): Promise<ToolReply>;
  /** Records a pass with the returned text, or a failure when the function throws. */
  check(label: string, test: () => Promise<string>): Promise<void>;
  assetsDir: string;
  exportDir: string;
}

const RED = { red: 230, green: 40, blue: 40 };

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function ok(test: LiveTest, name: string, args?: Record<string, unknown>): Promise<ToolReply> {
  const reply = await test.call(name, args);
  expect(!reply.isError, `${name}: ${reply.text}`);
  return reply;
}

async function script<T>(test: LiveTest, code: string): Promise<T> {
  const { text } = await ok(test, 'photoshop_execute_script', { code });
  return JSON.parse(text.slice(text.indexOf('{'))) as T;
}

async function activeDocument(test: LiveTest): Promise<{ id: number; name: string }> {
  return script(test, 'return { id: app.activeDocument.id, name: app.activeDocument.name };');
}

/** The visible color at one point, read from the open document. */
async function colorAt(test: LiveTest, x: number, y: number): Promise<number[]> {
  const { rgb } = await script<{ rgb: number[] }>(
    test,
    `app.activeDocument.activeChannels = app.activeDocument.componentChannels;
     var s = app.activeDocument.colorSamplers.add([UnitValue(${x}, 'px'), UnitValue(${y}, 'px')]);
     var c = s.color.rgb;
     var rgb = [Math.round(c.red), Math.round(c.green), Math.round(c.blue)];
     s.remove();
     return { rgb: rgb };`
  );
  return rgb;
}

const isRed = ([red, green, blue]: number[]): boolean => red > 180 && green < 90 && blue < 90;

function writeCopy(path: string, name: string): string {
  const copy = path.replace(/\.png$/, `-${name}.png`);
  copyFileSync(path, copy);
  return copy;
}

/** Tools added after the first version of this test. */
export async function runNewerTools(test: LiveTest): Promise<void> {
  const { assetsDir, exportDir } = test;
  const line = { layer_name: 'MCP_Line' };

  console.log('\n=== Phase 18: Shapes, text lists and brush strokes ===');
  await test.run('photoshop_create_document', { width: 800, height: 600 }, { required: true });
  await test.run('photoshop_create_shape', {
    shape: 'rectangle',
    x: 60,
    y: 60,
    width: 200,
    height: 140,
    corner_radius: 20,
    fill: RED,
    layer_name: 'MCP_Shape',
  });
  await test.run('photoshop_set_shape_style', { layer_name: 'MCP_Shape', corner_radius: 50 });
  await test.run('photoshop_create_text_layer', { text: 'Şığ Öğün\n2026', x: 60, y: 300, fontSize: 40 });
  await test.run('photoshop_get_text_layers');
  await test.run('photoshop_batch_edit_layers', { find: '2026', replace: '2027' });
  await test.run('photoshop_draw_strokes', {
    strokes: [{ points: [{ x: 400, y: 300 }, { x: 500, y: 400 }, { x: 600, y: 300 }] }],
    size: 30,
    color: RED,
    ...line,
  });

  console.log('\n=== Phase 19: Edits on a layer ===');
  await test.run('photoshop_liquify', { ...line, edits: [{ type: 'push', x: 500, y: 390, radius: 90, dx: 0, dy: 40 }] });
  await test.run('photoshop_warp_layer', { ...line, style: 'arc', bend: 30 });
  await test.run('photoshop_flip_layer', { ...line, axis: 'horizontal' });
  await test.run('photoshop_camera_raw', { ...line, exposure: 1, contrast: 20 });
  await test.run('photoshop_reduce_noise', { ...line, strength: 6 });
  await test.run('photoshop_add_reflection', line);
  await test.run('photoshop_recipe_sticker_outline', { stroke_width: 6 });
  await test.run('photoshop_create_layer', { name: 'MCP_Gradient' });
  await test.run('photoshop_fill_gradient', {
    fromRed: 20, fromGreen: 60, fromBlue: 200, toRed: 240, toGreen: 200, toBlue: 60,
  });
  await test.run('photoshop_select_rectangle', { left: 100, top: 100, right: 500, bottom: 400 });
  await test.run('photoshop_create_layer_mask');
  await test.run('photoshop_refine_layer_mask', { edge_shift_px: -4, feather_px: 2 });
  await test.run('photoshop_deselect');

  console.log('\n=== Phase 20: Adjustment layers ===');
  await test.run('photoshop_adjust_exposure', { exposure: 0.3 });
  await test.run('photoshop_adjust_vibrance', { vibrance: 20 });
  await test.run('photoshop_apply_photo_filter', { density: 20 });
  await test.run('photoshop_apply_gradient_map');
  await test.run('photoshop_apply_lut', { lut: 'Crisp_Warm.3dl' });

  console.log('\n=== Phase 21: Many files ===');
  const files = join(exportDir, `run-${Date.now()}`);
  await test.run('photoshop_list_datasets');
  await test.run('photoshop_export_layers', { output_dir: join(files, 'layers'), include: 'layers' });
  await test.run('photoshop_recipe_split_carousel', { slides: 2 });
  await test.run('photoshop_batch_process_images', {
    input_dir: assetsDir,
    output_dir: join(files, 'small'),
    width_px: 32,
    format: 'jpg',
  });
  await test.run('photoshop_recipe_batch_watermark', { assets_dir: assetsDir, text: 'MCP' });

  console.log('\n=== Phase 22: Script jobs and settings ===');
  await test.check('photoshop_get_script_job', async () => {
    const started = await ok(test, 'photoshop_execute_script', {
      background: true,
      code: 'mcpProgress(1, 2); $.sleep(1500); return { answer: 42 };',
    });
    const id = started.text.match(/job_id\W+([\w-]+)/)?.[1];
    const job = await ok(test, 'photoshop_get_script_job', { job_id: id, wait_ms: 20_000 });
    expect(/42/.test(job.text), `no result in: ${job.text}`);
    return 'result of a background script received';
  });
  await test.check('photoshop_set_home_screen', async () => {
    const previous = async (show: boolean): Promise<boolean> =>
      /"previous":\s*true/.test((await ok(test, 'photoshop_set_home_screen', { show })).text);
    const before = await previous(true);
    await previous(before);
    return `left at ${before}`;
  });

  const needsTemplate = 'needs a template with variables defined by hand';
  await test.run('photoshop_import_datasets', {}, { skip: needsTemplate });
  await test.run('photoshop_generate_from_datasets', {}, { skip: needsTemplate });
  await test.run('photoshop_recipe_csv_to_cards', {}, { skip: needsTemplate });
  await test.run('photoshop_recipe_passport_photo', {}, { skip: 'needs a portrait' });
  await test.run('photoshop_install_font', {}, { skip: 'would leave a font on this computer' });
  await test.run('photoshop_submit_feedback', {}, { skip: 'would send real feedback' });
}

/** Problems people reported although the tool answered that it had worked. */
export async function runImageChecks(test: LiveTest): Promise<void> {
  console.log('\n=== Phase 23: Edits really change the picture ===');
  const spot = join(test.assetsDir, '..', 'photoshop-mcp-test-spot.png');
  writePng(spot, 400, 300, (x, y) =>
    Math.abs(x - 200) < 30 && Math.abs(y - 150) < 30 ? [230, 40, 40] : [60 + (x >> 3), 140, 90 + (y >> 3)]
  );
  const around = { left: 160, top: 110, right: 240, bottom: 190 };
  const targets: Array<[string, string]> = [
    ['Background layer', ''],
    ['normal layer', 'app.activeDocument.activeLayer.isBackgroundLayer = false;'],
    [
      'layer with its mask selected',
      `app.activeDocument.activeLayer.isBackgroundLayer = false;
       var s = function (t) { return stringIDToTypeID(t); };
       var d = new ActionDescriptor(), r = new ActionReference();
       d.putClass(s('new'), s('channel'));
       r.putEnumerated(s('channel'), s('channel'), s('mask'));
       d.putReference(s('at'), r);
       d.putEnumerated(s('using'), s('userMaskEnabled'), s('revealAll'));
       executeAction(s('make'), d, DialogModes.NO);`,
    ],
    [
      'Smart Object',
      "executeAction(stringIDToTypeID('newPlacedLayer'), undefined, DialogModes.NO);",
    ],
  ];
  for (const [label, prepare] of targets) {
    for (const [tool, args] of [
      ['photoshop_content_aware_fill', {}],
      ['photoshop_adjust_hue_saturation', { hue: 120, saturation: 0, lightness: 0 }],
    ] as const) {
      await test.check(`${tool} on a ${label}`, async () => {
        await ok(test, 'photoshop_open_image', { filePath: spot });
        try {
          expect(isRed(await colorAt(test, 200, 150)), 'the test picture has no red spot');
          if (prepare) await script(test, `${prepare} return { ready: true };`);
          await ok(test, 'photoshop_select_rectangle', around);
          const reply = await test.call(tool, args);
          const after = await colorAt(test, 200, 150);
          if (reply.isError) return `refused: ${reply.text.slice(0, 160)}`;
          expect(!isRed(after), `answered "${reply.text.slice(0, 120)}" but the spot is still red`);
          return `spot is now ${after.join(',')}`;
        } finally {
          await test.call('photoshop_close_document', { save: false });
        }
      });
    }
  }

  const empty = join(test.assetsDir, '..', 'photoshop-mcp-test-empty.png');
  writePng(empty, 400, 300, (x, y) => [60 + (x >> 3), 140, 90 + (y >> 3)]);
  await test.check('photoshop_image_stack', async () => {
    await ok(test, 'photoshop_open_image', { filePath: empty });
    const own = await activeDocument(test);
    const seen: string[] = [];
    for (const [mode, isExpected] of [
      ['median', (color: number[]) => !isRed(color)],
      ['maximum', (color: number[]) => color[0] > 200],
      ['mean', (color: number[]) => color[0] > 120 && color[0] < 170],
    ] as const) {
      const files = mode === 'mean' ? [spot, empty] : [spot, empty, writeCopy(empty, mode)];
      await ok(test, 'photoshop_image_stack', { files, mode });
      const color = await colorAt(test, 200, 150);
      expect(isExpected(color), `${mode} gives ${color.join(',')}`);
      seen.push(`${mode} ${color.join(',')}`);
      await ok(test, 'photoshop_close_document', { save: false });
    }
    await ok(test, 'photoshop_set_active_document', { document_id: own.id });
    await ok(test, 'photoshop_close_document', { save: false });
    return seen.join(' · ');
  });

  console.log('\n=== Phase 24: WebP files ===');
  const webp = join(test.exportDir, 'webp');
  mkdirSync(webp, { recursive: true });
  writeFileSync(join(webp, 'transparent.webp'), TRANSPARENT_WEBP);
  writeFileSync(join(webp, 'animated.webp'), ANIMATED_WEBP);
  await test.check('make a large WebP', async () => {
    await ok(test, 'photoshop_create_document', { width: 6000, height: 4000 });
    await script(
      test,
      `app.activeDocument.activeLayer.applyAddNoise(40, NoiseDistribution.UNIFORM, false); return { ready: true };`
    );
    const path = join(webp, 'large.webp');
    await ok(test, 'photoshop_export_as', { path, format: 'WEBP' });
    await ok(test, 'photoshop_close_document', { save: false });
    return `${Math.round(statSync(path).size / 1024)} KB`;
  });
  for (const name of ['transparent.webp', 'animated.webp', 'large.webp']) {
    await test.check(`open and place ${name}`, async () => {
      const started = Date.now();
      await ok(test, 'photoshop_open_image', { filePath: join(webp, name) });
      const opened = Date.now() - started;
      await ok(test, 'photoshop_place_image', { filePath: join(webp, name), x: 0, y: 0 });
      await ok(test, 'photoshop_close_document', { save: false });
      return `opened in ${opened} ms`;
    });
  }

  await test.check('export AVIF', async () => {
    await ok(test, 'photoshop_open_image', { filePath: spot });
    const path = join(webp, 'spot.avif');
    await ok(test, 'photoshop_export_as', { path, format: 'AVIF' });
    await ok(test, 'photoshop_close_document', { save: false });
    return `${statSync(path).size} bytes`;
  });

  console.log('\n=== Phase 25: One undo per tool ===');
  await test.check('one undo takes back one tool call', async () => {
    const box = { left: 100, top: 80, right: 300, bottom: 220 };
    const layer = 'app.activeDocument.activeLayer.isBackgroundLayer = false;';
    const edits: Array<[string, Record<string, unknown>?, string?]> = [
      ['fill_layer', RED],
      ['fill_gradient', { fromRed: 0, fromGreen: 0, fromBlue: 0, toRed: 255, toGreen: 255, toBlue: 255 }],
      ['content_aware_fill', {}, 'select'],
      ['adjust_hue_saturation', { hue: 60, saturation: 0, lightness: 0 }],
      ['adjust_brightness_contrast', { brightness: 20, contrast: 0 }],
      ['adjust_curves', { preset: 'auto_tone' }],
      ['adjust_exposure', { exposure: 0.5 }],
      ['apply_gradient_map'],
      ['auto_levels'],
      ['auto_contrast'],
      ['desaturate'],
      ['invert'],
      ['apply_gaussian_blur', { radius: 3 }],
      ['apply_sharpen', { amount: 80, radius: 1, threshold: 0 }],
      ['apply_noise', { amount: 5 }],
      ['apply_motion_blur', { angle: 0, radius: 5 }],
      ['apply_high_pass', { radius: 5 }],
      ['apply_smart_blur', { radius: 5, threshold: 20 }],
      ['camera_raw', { exposure: 0.5 }],
      ['reduce_noise', { strength: 5 }],
      ['liquify', { edits: [{ type: 'push', x: 200, y: 150, radius: 60, dx: 20, dy: 0 }] }],
      ['warp_layer', { style: 'arc', bend: 20 }],
      ['flip_layer', { axis: 'horizontal' }],
      ['move_layer', { deltaX: 20, deltaY: 10 }],
      ['scale_layer', { scalePercent: 80 }],
      ['rotate_layer', { degrees: 10 }],
      ['add_reflection'],
      ['duplicate_layer'],
      ['rename_layer', { name: 'Renamed' }],
      ['set_layer_opacity', { opacity: 50 }],
      ['set_layer_blend_mode', { blendMode: 'MULTIPLY' }],
      ['apply_layer_style', { style: 'drop_shadow' }],
      ['convert_to_smart_object'],
      ['create_layer_mask', {}, 'select'],
      ['create_shape', { shape: 'ellipse', x: 50, y: 50, width: 80, height: 60, fill: RED }],
      ['draw_strokes', { strokes: [{ points: [{ x: 20, y: 20 }, { x: 90, y: 90 }] }], color: RED }],
      ['create_text_layer', { text: 'Undo', x: 40, y: 80, fontSize: 30 }],
      ['place_image', { filePath: empty, x: 0, y: 0 }],
      ['resize_image', { width: 200, height: 150 }],
      ['crop_document', box],
    ];
    const wrong: string[] = [];
    // With another document open Photoshop does not go to the Home screen after each close.
    await ok(test, 'photoshop_open_image', { filePath: empty });
    for (const [name, args = {}, prepare] of edits) {
      await ok(test, 'photoshop_open_image', { filePath: spot });
      const count = async (code: string): Promise<number> =>
        (await script<{ steps: number }>(test, `${code} return { steps: app.activeDocument.historyStates.length };`)).steps;
      const select = `app.activeDocument.selection.select([[160,110],[240,110],[240,190],[160,190]]);`;
      const before = await count(layer + (prepare ? select : ''));
      const reply = await test.call(`photoshop_${name}`, args);
      const steps = (await count('')) - before;
      if (reply.isError) wrong.push(`${name} failed: ${reply.text.slice(0, 80)}`);
      else if (steps !== 1) wrong.push(`${name} ${steps}`);
      await ok(test, 'photoshop_close_document', { save: false });
    }
    expect(wrong.length === 0, `undo steps per call: ${wrong.join(', ')}`);
    return `${edits.length} tools`;
  });

  console.log('\n=== Phase 26: Previews ===');
  const preview = async (args: Record<string, unknown>) => {
    const { text, image } = await ok(test, 'photoshop_get_preview', args);
    if (!image) throw new Error('no picture in the answer');
    return { info: JSON.parse(text.slice(text.indexOf('{'))) as Record<string, number>, image };
  };
  /** The files differ even for the same picture, so the color is read from an opened copy. */
  const previewColor = async (): Promise<number[]> => {
    const { image } = await preview({ max_dimension_px: 128 });
    const path = join(test.exportDir, 'preview.jpg');
    writeFileSync(path, image);
    const before = await activeDocument(test);
    await ok(test, 'photoshop_open_image', { filePath: path });
    const color = await colorAt(test, 10, 10);
    await ok(test, 'photoshop_close_document', { save: false });
    await ok(test, 'photoshop_set_active_document', { document_id: before.id });
    return color;
  };
  await test.check('preview shows the requested document and leaves the active one alone', async () => {
    await ok(test, 'photoshop_create_document', { width: 900, height: 300 });
    const wide = await activeDocument(test);
    await ok(test, 'photoshop_create_document', { width: 200, height: 500 });
    const tall = await activeDocument(test);
    for (const document of [wide, tall, wide]) {
      const { info, image } = await preview({ document_id: document.id, max_dimension_px: 450 });
      const size = jpegSize(image);
      const expected = document === wide ? { width: 450, height: 150 } : { width: 180, height: 450 };
      expect(info.documentId === document.id, `asked for ${document.id}, got ${info.documentId}`);
      expect(
        size.width === expected.width && size.height === expected.height,
        `picture is ${size.width} x ${size.height}, expected ${expected.width} x ${expected.height}`
      );
      const active = await activeDocument(test);
      expect(active.id === tall.id, `document ${active.id} is active, it was ${tall.id}`);
    }
    return 'three previews of two documents';
  });
  await test.check('preview follows every edit', async () => {
    const shows = async (red: number, label: string): Promise<void> => {
      const color = await previewColor();
      expect(Math.abs(color[0] - red) < 12, `${label}: red should be ${red}, the preview has ${color.join(',')}`);
    };
    await ok(test, 'photoshop_create_layer', { name: 'MCP_Fill' });
    for (const red of [20, 120, 220]) {
      await ok(test, 'photoshop_fill_layer', { red, green: 60, blue: 90 });
      await shows(red, 'after an edit');
    }
    await ok(test, 'photoshop_undo', { steps: 1 });
    await shows(120, 'after undo');
    return 'three edits and one undo';
  });
}

export interface FocusWatch {
  /** Tools that ran while Photoshop came in front of another program. */
  stolenBy: string[];
  /** The Photoshop processes seen during the run. */
  processes: Set<string>;
  during(tool: string): void;
  stop(): void;
}

/** Windows only: notes when Photoshop takes the focus, and whether it was restarted. */
export function watchFocus(): FocusWatch | undefined {
  if (process.platform !== 'win32') return undefined;
  const watch: FocusWatch = {
    stolenBy: [],
    processes: new Set(),
    during: (tool) => (current = tool),
    stop: () => child.kill(),
  };
  let current = 'before the first tool';
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -Namespace L -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int p);'
       $ids = ''; $last = $null
       while ($true) {
         $now = (Get-Process Photoshop -ErrorAction SilentlyContinue | ForEach-Object Id) -join '+'
         if ($now -and $now -ne $ids) { $ids = $now; [Console]::WriteLine("process $now") }
         $owner = 0; [void][L.W]::GetWindowThreadProcessId([L.W]::GetForegroundWindow(), [ref]$owner)
         $front = ('+' + $now + '+').Contains("+$owner+")
         if ($null -ne $last -and $front -and -not $last) { [Console]::WriteLine('front') }
         $last = $front
         Start-Sleep -Milliseconds 200
       }`,
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  );
  child.stdout.on('data', (data: Buffer) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line === 'front') watch.stolenBy.push(current);
      else if (line.startsWith('process ')) watch.processes.add(line.slice(8));
    }
  });
  return watch;
}
