import { extname } from 'node:path';

/** Camera formats that Photoshop opens through Camera Raw. Not `.raw`: that one asks for its layout. */
export const RAW_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    '3fr arw bay cr2 cr3 crw dcr dng erf fff gpr iiq k25 kdc mef mos mrw nef nrw orf pef ptx ' +
    'raf rw2 rwl sr2 srf srw x3f'
  )
    .split(' ')
    .map((extension) => `.${extension}`)
);

export function isRawFile(path: string): boolean {
  return RAW_EXTENSIONS.has(extname(path).toLowerCase());
}

/** Photoshop reads HEIF images but refuses this extension, which Canon and Fujifilm cameras write. */
export function needsHeicName(path: string): boolean {
  return extname(path).toLowerCase() === '.hif';
}

/**
 * ExtendScript for `__mcp_openFile(path)`, which returns the document without showing a dialog.
 * `__mcp_waitUntilReady` covers Camera Raw, which hands over the document before it accepts edits.
 */
export const OPEN_FILE_HELPERS = `
function __mcp_openFile(path, heicName) {
  var file = new File(path);
  if (!heicName) return app.open(file);
  var copy = new File(Folder.temp.fsName + '/mcp-' + (new Date()).getTime() + '.heic');
  if (!file.copy(copy.fsName)) throw new Error('Could not copy the image to the temp folder: ' + copy.error);
  try {
    var opened = app.open(copy);
    // A duplicate has no file, so a later save cannot land in the temp folder.
    var doc = opened.duplicate(file.displayName.replace(/\\.[^.]*$/, ''));
    opened.close(SaveOptions.DONOTSAVECHANGES);
    app.activeDocument = doc;
    return doc;
  } finally {
    copy.remove();
  }
}

function __mcp_waitUntilReady(doc, maxMs) {
  var start = (new Date()).getTime();
  while (true) {
    try {
      app.activeDocument = doc;
      if (doc.componentChannels[0].histogram.length > 0) return true;
    } catch (eBusy) {}
    if ((new Date()).getTime() - start > maxMs) return false;
    app.refresh();
    $.sleep(250);
  }
}
`;
