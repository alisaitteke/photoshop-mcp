import { PhotoshopAPIFactory } from '../api/photoshop-api.js';
import { getTargetDocumentId, runWithDocumentId } from '../core/document-target.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { Logger } from '../utils/logger.js';

const logger = new Logger('ActiveDocument');

/** Makes `targetId` active and returns the id of the document that was active before. */
function activateScript(targetId: number): string {
  return `
    var target = null;
    for (var i = 0; i < app.documents.length; i++) {
      if (app.documents[i].id === ${targetId}) { target = app.documents[i]; break; }
    }
    if (!target) throw new Error('document_not_found: no open document with id ${targetId}');
    var previousId = app.activeDocument.id;
    if (previousId !== ${targetId}) app.activeDocument = target;
    return previousId;
  `;
}

/** Leaves the active document alone when it is no longer the target: the user moved on. */
function restoreScript(targetId: number, previousId: number): string {
  return `
    if (app.documents.length === 0 || app.activeDocument.id !== ${targetId}) return 'kept';
    for (var i = 0; i < app.documents.length; i++) {
      if (app.documents[i].id === ${previousId}) {
        app.activeDocument = app.documents[i];
        return 'restored';
      }
    }
    return 'closed';
  `;
}

/**
 * UXP bridge commands act on the active document and never see document_id.
 * Script calls pin and restore their document in one script, but a bridge call
 * happens between scripts, so the target must stay active for its whole run.
 */
export async function withTargetDocumentActive<T>(
  connection: PhotoshopConnection,
  run: () => Promise<T>
): Promise<T> {
  const targetId = getTargetDocumentId();
  if (targetId === undefined) return run();

  const api = await new PhotoshopAPIFactory(connection).createAPI();
  // Without this, the script wrapper would switch back as soon as it returns.
  const runUnpinned = (script: string) =>
    runWithDocumentId(undefined, () => api.executeScript(script));

  const previousId = Number(await runUnpinned(activateScript(targetId)));
  try {
    return await run();
  } finally {
    if (Number.isInteger(previousId) && previousId !== targetId) {
      try {
        await runUnpinned(restoreScript(targetId, previousId));
      } catch (error) {
        logger.warn('Could not return to the previous document:', error);
      }
    }
  }
}
