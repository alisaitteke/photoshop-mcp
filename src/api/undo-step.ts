/**
 * Runs a snippet body as one history step, so a single undo takes all of it back.
 * When the body throws, the document goes back to where it was. Not for bodies that
 * compare history states to see whether an edit took effect.
 */
export function asOneUndoStep(name: string, body: string): string {
  return `
    var __undoWork = function () {
      ${body}
    };
    if (app.documents.length === 0) return __undoWork();
    var __undoDoc = app.activeDocument;
    var __undoStart = __undoDoc.activeHistoryState;
    var __undoResult;
    var __undoError = null;
    __undoDoc.suspendHistory(
      '${name}',
      'try { __undoResult = __undoWork(); } catch (eWork) { __undoError = eWork; }'
    );
    if (__undoError) {
      try { __undoDoc.activeHistoryState = __undoStart; } catch (eRevert) {}
      throw __undoError;
    }
    return __undoResult;
  `;
}
