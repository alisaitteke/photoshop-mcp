/** Key in the Camera Raw filter descriptor, and its range. */
const SETTINGS = {
  temperature: ['Temp', -100, 100, 'Cooler to warmer'],
  tint: ['Tint', -100, 100, 'Greener to more magenta'],
  exposure: ['Ex12', -5, 5, 'Stops'],
  contrast: ['Cr12', -100, 100, ''],
  highlights: ['Hi12', -100, 100, ''],
  shadows: ['Sh12', -100, 100, ''],
  whites: ['Wh12', -100, 100, ''],
  blacks: ['Bk12', -100, 100, ''],
  texture: ['CrTx', -100, 100, 'Fine detail'],
  clarity: ['Cl12', -100, 100, 'Midtone contrast'],
  dehaze: ['Dhze', -100, 100, 'Positive removes haze'],
  vibrance: ['Vibr', -100, 100, ''],
  saturation: ['Strt', -100, 100, ''],
  sharpening: ['Shrp', 0, 150, ''],
  noise_reduction: ['LNR ', 0, 100, 'Luminance noise'],
  color_noise_reduction: ['CNR ', 0, 100, ''],
  vignette: ['VigA', -100, 100, 'Negative darkens the corners'],
} as const satisfies Record<string, readonly [string, number, number, string]>;

type SettingName = keyof typeof SETTINGS;
export type CameraRawSettings = Partial<Record<SettingName, number>>;

const NAMES = Object.keys(SETTINGS) as SettingName[];

export const CAMERA_RAW_SCHEMA = Object.fromEntries(
  NAMES.map((name) => {
    const [, minimum, maximum, description] = SETTINGS[name];
    return [name, { type: 'number', minimum, maximum, ...(description ? { description } : {}) }];
  })
);

/** Returns a message instead of settings when a value is not usable. */
export function parseCameraRawSettings(value: unknown): CameraRawSettings | string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'the settings must be an object.';
  }
  const args = value as Record<string, unknown>;
  const settings: CameraRawSettings = {};
  for (const name of NAMES) {
    const given = args[name];
    if (given === undefined || given === null) continue;
    const [, min, max] = SETTINGS[name];
    if (typeof given !== 'number' || !(given >= min && given <= max)) {
      return `${name} must be between ${min} and ${max}.`;
    }
    if (given !== 0) settings[name] = given;
  }
  if (Object.keys(settings).length === 0) {
    return `nothing to do. Pass at least one of ${NAMES.join(', ')} other than 0.`;
  }
  return settings;
}

/**
 * Runs the Camera Raw filter on the active layer without its window. Every key is sent:
 * Photoshop can reuse the values of the last run for keys that are missing.
 */
export function cameraRawFilterScript(settings: CameraRawSettings): string {
  const values = NAMES.map((name) => {
    const [key] = SETTINGS[name];
    const value = settings[name] ?? 0;
    return name === 'exposure'
      ? `camera.putDouble(cTID('${key}'), ${value});`
      : `camera.putInteger(cTID('${key}'), ${Math.round(value)});`;
  });
  return `
    var camera = new ActionDescriptor();
    camera.putString(cTID('CMod'), 'Filter');
    camera.putEnumerated(cTID('Sett'), cTID('Sett'), cTID('Cst '));
    ${values.join('\n    ')}
    executeAction(sTID('Adobe Camera Raw Filter'), camera, DialogModes.NO);
  `;
}
