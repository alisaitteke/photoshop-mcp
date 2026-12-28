/**
 * Layer mask edits shared by background removal and photoshop_refine_layer_mask.
 *
 * Filters go through Action Manager because groups have no DOM filter methods, and
 * each one is preceded by a retarget: a filter edits whichever channel is targeted.
 * Requires RECIPE_ACTION_HELPERS in the enclosing script.
 */
export const CUTOUT_HELPERS = `
function __mcp_targetPixels(doc) {
  doc.activeChannels = doc.componentChannels;
}

function __mcp_maskRef() {
  var ref = new ActionReference();
  ref.putEnumerated(cTID('Chnl'), cTID('Chnl'), cTID('Msk '));
  return ref;
}

function __mcp_selectionRef() {
  var ref = new ActionReference();
  ref.putProperty(cTID('Chnl'), cTID('fsel'));
  return ref;
}

function __mcp_targetMask() {
  var desc = new ActionDescriptor();
  desc.putReference(cTID('null'), __mcp_maskRef());
  desc.putBoolean(cTID('MkVs'), false);
  executeAction(cTID('slct'), desc, DialogModes.NO);
}

function __mcp_deselect(doc) {
  try { doc.selection.deselect(); } catch (eNone) {}
}

function __mcp_hasSel(doc) {
  try { return doc.selection.bounds != null; } catch (eNone) { return false; }
}

function __mcp_selectMaskShape() {
  var desc = new ActionDescriptor();
  desc.putReference(cTID('null'), __mcp_selectionRef());
  desc.putReference(cTID('T   '), __mcp_maskRef());
  executeAction(cTID('setd'), desc, DialogModes.NO);
}

function __mcp_selectConnected(x, y, tolerance, antiAlias, add) {
  var point = new ActionDescriptor();
  point.putUnitDouble(cTID('Hrzn'), cTID('#Pxl'), x);
  point.putUnitDouble(cTID('Vrtc'), cTID('#Pxl'), y);
  var desc = new ActionDescriptor();
  desc.putReference(cTID('null'), __mcp_selectionRef());
  desc.putObject(cTID('T   '), cTID('Pnt '), point);
  desc.putInteger(cTID('Tlrn'), tolerance);
  desc.putBoolean(cTID('AntA'), antiAlias);
  desc.putBoolean(cTID('Cntg'), true);
  executeAction(cTID(add ? 'AddT' : 'setd'), desc, DialogModes.NO);
}

function __mcp_radiusFilter(charId, radiusPx) {
  var desc = new ActionDescriptor();
  desc.putUnitDouble(cTID('Rds '), cTID('#Pxl'), radiusPx);
  executeAction(cTID(charId), desc, DialogModes.NO);
}

function __mcp_fillWhite() {
  var desc = new ActionDescriptor();
  desc.putEnumerated(cTID('Usng'), cTID('FlCn'), cTID('Wht '));
  desc.putUnitDouble(cTID('Opct'), cTID('#Prc'), 100);
  desc.putEnumerated(cTID('Md  '), cTID('BlnM'), cTID('Nrml'));
  executeAction(cTID('Fl  '), desc, DialogModes.NO);
}

function __mcp_borderPoints(doc) {
  var right = doc.width.as('px') - 2;
  var bottom = doc.height.as('px') - 2;
  var midX = Math.round(right / 2);
  var midY = Math.round(bottom / 2);
  return [[1, 1], [right, 1], [1, bottom], [right, bottom], [midX, 1], [midX, bottom], [1, midY], [right, midY]];
}

/**
 * Reveals areas that the mask hides inside the subject. Only hidden areas connected
 * to the border of the canvas stay hidden. Returns false when there is no such area.
 */
function __mcp_fillMaskHoles(doc) {
  __mcp_selectMaskShape();
  var scratch = doc.channels.add();
  try {
    scratch.name = 'mcp-mask';
    doc.selection.store(scratch);
    doc.activeChannels = [scratch];
    var points = __mcp_borderPoints(doc);
    var outside = [];
    for (var i = 0; i < points.length; i++) {
      var x = points[i][0];
      var y = points[i][1];
      doc.selection.select([[x - 1, y - 1], [x + 2, y - 1], [x + 2, y + 2], [x - 1, y + 2]]);
      // The histogram covers the selection only.
      var bins = scratch.histogram;
      var other = 0;
      for (var b = 1; b < 256; b++) other += bins[b];
      if (bins[0] > 0 && other === 0) outside.push(points[i]);
    }
    __mcp_deselect(doc);
    if (outside.length === 0) return false;
    for (var s = 0; s < outside.length; s++) {
      __mcp_selectConnected(outside[s][0], outside[s][1], 10, false, s > 0);
    }
    doc.selection.invert();
    // Keeps the soft outer edge of the mask out of the fill.
    doc.selection.contract(UnitValue(2, 'px'));
    if (!__mcp_hasSel(doc)) return false;
    __mcp_targetMask();
    __mcp_fillWhite();
    return true;
  } finally {
    __mcp_deselect(doc);
    scratch.remove();
    __mcp_targetPixels(doc);
  }
}

/** Edits the whole mask of the active layer: an active selection would limit the filters. */
function __mcp_refineMask(doc, shiftPx, featherPx, fillHoles) {
  var result = { holes_filled: false };
  __mcp_deselect(doc);
  try {
    if (fillHoles) result.holes_filled = __mcp_fillMaskHoles(doc);
    if (shiftPx !== 0) {
      __mcp_targetMask();
      __mcp_radiusFilter(shiftPx < 0 ? 'Mnm ' : 'Mxm ', Math.abs(shiftPx));
    }
    if (featherPx > 0) {
      __mcp_targetMask();
      __mcp_radiusFilter('GsnB', featherPx);
    }
  } finally {
    __mcp_targetPixels(doc);
  }
  return result;
}
`;

export const NO_OUTSIDE_AREA_WARNING =
  'Holes were not filled: the mask hides nothing along the border of the canvas, so the outside of the subject could not be told from a hole.';
