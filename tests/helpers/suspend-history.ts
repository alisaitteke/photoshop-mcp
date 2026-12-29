/**
 * Photoshop evaluates the code given to suspendHistory in the scope of the caller, as eval does.
 * Turns that call into `suspend()`, the code itself and `resume(name)` on the fake document.
 */
export function inlineSuspendHistory(script: string): string {
  return script.replace(
    /__undoDoc\.suspendHistory\(([\s\S]*?)\n\s*\);/,
    '__undoDoc.suspend(); eval([$1][1]); __undoDoc.resume([$1][0]);'
  );
}
