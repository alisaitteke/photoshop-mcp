import { describe, expect, it } from 'vitest';
import {
  describeDialog,
  findDialog,
  needsDecision,
  onlyButton,
  parseWindows,
} from '../src/platform/windows-dialogs.js';

/** Listings as Photoshop 28.1 gave them, with " | " for the tabs. */
const listing = (text: string) => parseWindows(text.trim().replace(/^ +/gm, '').replace(/ \| ?/g, '\t'));
const LOCKED = 'W | 9 | Photoshop | 0 | 0 | New Document @ 100% (RGB/8)';

const SAVE_PROMPT = `
  W | 1 | PSDialogBox | 0 | 1 | Adobe Photoshop
  C | 2 | Static | 3 | 1 |
  C | 3 | Static | 0 | 1 | Save changes to the Adobe Photoshop document “New Document” before closing?
  C | 4 | Button | 1 | 1 | &Yes
  C | 5 | Button | 0 | 1 | &No
  C | 6 | Button | 0 | 1 | Cancel
  ${LOCKED}`;

const MESSAGE = `
  W | 1 | PSDialogBox | 0 | 1 | Adobe Photoshop
  C | 2 | Static | 3 | 1 |
  C | 3 | Static | 0 | 1 | Compositing preferences auto-set to CPU due to an unexpected error.
  C | 4 | Button | 1 | 1 | OK
  C | 5 | Button | 3 | 1 | Don’t show again
  ${LOCKED}`;

const PROGRESS = `
  W | 1 | PSFloatC | 17 | 1 | Progress
  C | 2 | PSViewC | 0 | 1 |
  C | 3 | Static | 13 | 1 | Filter: Radial Blur
  C | 4 | msctls_progress32 | 0 | 1 |
  C | 5 | Button | 11 | 1 |`;

describe('Photoshop windows', () => {
  it('names a save prompt and leaves it alone', () => {
    const dialog = findDialog(listing(SAVE_PROMPT))!;
    expect(describeDialog(dialog)).toBe(
      '"Save changes to the Adobe Photoshop document “New Document” before closing?" [Yes] [No] [Cancel]'
    );
    expect(needsDecision(dialog)).toBe(true);
    expect(onlyButton(dialog)).toBeNull();
  });

  it('finds the button of a message with nothing to decide', () => {
    const dialog = findDialog(listing(MESSAGE))!;
    expect(onlyButton(dialog)).toMatchObject({ handle: '4', text: 'OK' });
    expect(needsDecision(dialog)).toBe(false);
  });

  it('never offers the cancel button of a progress window', () => {
    const open = listing(`${PROGRESS}\n  W | 9 | Photoshop | 0 | 1 | Untitled-1`);
    expect(findDialog(open)).toBeNull();
    const locked = findDialog(listing(`${PROGRESS}\n  ${LOCKED}`))!;
    expect(onlyButton(locked)).toBeNull();
    expect(needsDecision(locked)).toBe(false);
  });

  it('sees no dialog while Photoshop starts', () => {
    expect(findDialog(listing('W | 1 | PSFloatC | 0 | 1 |\nC | 2 | PSViewC | 0 | 1 |'))).toBeNull();
    expect(findDialog(listing('W | 9 | Photoshop | 0 | 0 | Adobe Photoshop 2027'))).toBeNull();
    expect(findDialog(parseWindows(''))).toBeNull();
  });

  it.each([
    ['has a field to fill in', 'C | 6 | Edit | 0 | 1 | 72'],
    ['has a second button', 'C | 6 | Button | 0 | 1 | Cancel'],
    ['has a radio button', 'C | 6 | Button | 9 | 1 | Always'],
    ['has a control of its own kind', 'C | 6 | PSViewC | 0 | 1 |'],
  ])('leaves a message alone when it %s', (_reason, control) => {
    const dialog = findDialog(listing(MESSAGE.replace(LOCKED, `${control}\n  ${LOCKED}`)))!;
    expect(onlyButton(dialog)).toBeNull();
  });

  it('leaves a message without an icon or a text alone', () => {
    const without = (line: RegExp) => findDialog(listing(MESSAGE.replace(line, '')))!;
    expect(onlyButton(without(/C \| 2 .*\n/))).toBeNull();
    expect(onlyButton(without(/C \| 3 .*\n/))).toBeNull();
  });

  it('describes a window it cannot read by its title', () => {
    const dialog = findDialog(listing(`W | 1 | WebWindow | 0 | 1 | Photoshop\n${LOCKED}`))!;
    expect(describeDialog(dialog)).toBe('"Photoshop"');
    expect(onlyButton(dialog)).toBeNull();
  });
});
