export interface WindowControl {
  handle: string;
  className: string;
  /** Low bits of the window style: the kind of button or static control. */
  kind: number;
  enabled: boolean;
  text: string;
}

export interface PhotoshopWindow extends WindowControl {
  /** Set when the window comes from another program that Photoshop opened. */
  program?: string;
  controls: WindowControl[];
}

const MAIN_WINDOW_CLASS = 'Photoshop';
const MESSAGE_BOX_CLASS = 'PSDialogBox';
const ACCOUNT_PROGRAM = /^adobe_licensing/i;
/** Photoshop puts "name @ 66.7% (mode)" in the title while a document is open. */
const DOCUMENT_TITLE = / @ [\d.,]+ ?%/;
const STATIC_ICON = 3;
const PUSH_BUTTONS = new Set([0, 1]);
const CHECK_BOXES = new Set([2, 3]);

/**
 * Reads the listing of the host: a `W` line per window, followed by a `P` line with the
 * program when that is not Photoshop, and a `C` line per control.
 */
export function parseWindows(listing: string): PhotoshopWindow[] {
  const windows: PhotoshopWindow[] = [];
  for (const line of listing.split('\n')) {
    const [type, handle, className, kind, enabled, ...text] = line.split('\t');
    if (!handle) continue;
    if (type === 'P') {
      const window = windows[windows.length - 1];
      if (window) window.program = handle;
      continue;
    }
    const control = {
      handle,
      className,
      kind: Number(kind),
      enabled: enabled === '1',
      text: text.join(' ').replace(/\s+/g, ' ').trim(),
    };
    if (type === 'W') windows.push({ ...control, controls: [] });
    else windows[windows.length - 1]?.controls.push(control);
  }
  return windows;
}

/** A modal window disables the main one. Windows lists the topmost first. */
export function findDialog(windows: PhotoshopWindow[]): PhotoshopWindow | null {
  const main = windows.filter(({ className }) => className === MAIN_WINDOW_CLASS);
  if (main.length === 0 || main.some(({ enabled }) => enabled)) return null;
  const others = windows.filter((window) => window.className !== MAIN_WINDOW_CLASS && window.enabled);
  return (
    others.find(({ className }) => className === MESSAGE_BOX_CLASS) ??
    others.find(({ text, controls }) => text !== '' || controls.length > 0) ??
    null
  );
}

function pushButtons(dialog: PhotoshopWindow): WindowControl[] {
  return dialog.controls.filter(
    ({ className, kind }) => className === 'Button' && PUSH_BUTTONS.has(kind)
  );
}

/** More than one way to answer. A progress window has at most a button to cancel. */
export function needsDecision(dialog: PhotoshopWindow): boolean {
  return pushButtons(dialog).length > 1;
}

/**
 * The button of a message that leaves nothing to decide: an icon, a text and one
 * button. Progress windows also have one button, but it cancels, and they have no icon.
 */
export function onlyButton(dialog: PhotoshopWindow): WindowControl | null {
  if (dialog.className !== MESSAGE_BOX_CLASS) return null;
  const known = dialog.controls.every(
    ({ className, kind }) =>
      className === 'Static' ||
      (className === 'Button' && (PUSH_BUTTONS.has(kind) || CHECK_BOXES.has(kind)))
  );
  const statics = dialog.controls.filter(({ className }) => className === 'Static');
  const buttons = pushButtons(dialog);
  const isMessage =
    known &&
    buttons.length === 1 &&
    buttons[0].enabled &&
    statics.some(({ kind }) => kind === STATIC_ICON) &&
    statics.some(({ text }) => text !== '');
  return isMessage ? buttons[0] : null;
}

/**
 * Sign-in, billing and licence windows are web pages of an Adobe helper program, and which
 * one is open cannot be told from outside. Photoshop may quit when some of them are closed,
 * so that is only safe while no document is open.
 */
export function isAccountWindow(dialog: PhotoshopWindow): boolean {
  return ACCOUNT_PROGRAM.test(dialog.program ?? '');
}

export function hasOpenDocument(windows: PhotoshopWindow[]): boolean {
  return windows.some(
    ({ className, text }) => className === MAIN_WINDOW_CLASS && DOCUMENT_TITLE.test(text)
  );
}

export function dialogText(dialog: PhotoshopWindow): string {
  if (isAccountWindow(dialog)) return 'Adobe account window (sign-in, billing or licence)';
  const text = dialog.controls
    .filter(({ className, text: value }) => className === 'Static' && value !== '')
    .map(({ text: value }) => value)
    .join(' ');
  return (text || dialog.text).slice(0, 400);
}

/** What the user sees, for an error message: the text and the buttons. */
export function describeDialog(dialog: PhotoshopWindow): string {
  const buttons = pushButtons(dialog)
    .map(({ text }) => text.replace(/&/g, ''))
    .filter(Boolean);
  const text = dialogText(dialog);
  return `"${text || 'untitled window'}"${buttons.length > 0 ? ` [${buttons.join('] [')}]` : ''}`;
}
