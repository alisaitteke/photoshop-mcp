import { clampInt } from './_shared.js';

const METHODS = ['auto', 'uniform_background'] as const;
const ENCLOSED_AREAS = ['auto', 'keep', 'remove'] as const;

export interface CutoutOptions {
  method: (typeof METHODS)[number];
  edgeShiftPx: number;
  featherPx: number;
  enclosedAreas: (typeof ENCLOSED_AREAS)[number];
  defringePx: number;
  keepShadow: boolean;
}

/** JSON schema of the cutout options, shared by the recipe and the image batch. */
export const CUTOUT_OPTION_SCHEMA = {
  method: {
    type: 'string',
    enum: [...METHODS],
    description:
      "auto (default): Photoshop's Remove Background, then Select Subject. uniform_background: select the plain backdrop from the corners instead. Use it for flat graphics and products on an even backdrop when auto cuts into the subject. Not for photos with a floor shadow: the shadow stays in the cutout with a ragged edge.",
    default: 'auto',
  },
  edge_shift_px: {
    type: 'number',
    description:
      'Pixels to move the edge: negative cuts tighter and hides a light halo, positive reveals more (default 0)',
    minimum: -20,
    maximum: 20,
    default: 0,
  },
  feather_px: {
    type: 'number',
    description:
      'Edge feather in pixels (0-20). 0 = hard edge (default for product shots), 1-3 = soft edge for portraits.',
    minimum: 0,
    maximum: 20,
    default: 0,
  },
  enclosed_areas: {
    type: 'string',
    enum: [...ENCLOSED_AREAS],
    description:
      'Areas of the background colour inside the subject. keep: they stay visible, for white parts of a product; this also fills real openings such as a mug handle. remove: with uniform_background they are cut out too. auto (default): keep for uniform_background, otherwise whatever Photoshop decided.',
    default: 'auto',
  },
  defringe_px: {
    type: 'number',
    description:
      'Replace light or dark fringe colours along the edge, 1-3 px is typical (default 0 = off). Works on a rasterized copy named "<layer> (clean edge)"; the masked original stays hidden below it.',
    minimum: 0,
    maximum: 10,
    default: 0,
  },
  keep_shadow: {
    type: 'boolean',
    description:
      'Keep the shadow on a plain light background as a separate "Shadow" layer below the subject (default false). RGB documents only.',
    default: false,
  },
} as const;

/** Returns a message instead of options when a value is not one of the listed ones. */
export function parseCutoutOptions(args: Record<string, unknown>): CutoutOptions | string {
  const method = args.method ?? 'auto';
  if (!METHODS.includes(method as CutoutOptions['method'])) {
    return `method must be one of: ${METHODS.join(', ')}.`;
  }
  const enclosedAreas = args.enclosed_areas ?? 'auto';
  if (!ENCLOSED_AREAS.includes(enclosedAreas as CutoutOptions['enclosedAreas'])) {
    return `enclosed_areas must be one of: ${ENCLOSED_AREAS.join(', ')}.`;
  }
  return {
    method: method as CutoutOptions['method'],
    edgeShiftPx: clampInt(args.edge_shift_px, -20, 20, 0),
    featherPx: clampInt(args.feather_px, 0, 20, 0),
    enclosedAreas: enclosedAreas as CutoutOptions['enclosedAreas'],
    defringePx: clampInt(args.defringe_px, 0, 10, 0),
    keepShadow: args.keep_shadow === true,
  };
}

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

function __mcp_deleteMask(applyFirst) {
  var desc = new ActionDescriptor();
  desc.putReference(cTID('null'), __mcp_maskRef());
  desc.putBoolean(cTID('Aply'), applyFirst);
  executeAction(cTID('Dlt '), desc, DialogModes.NO);
}

/** Defringe needs transparent pixels, so the mask is applied to a copy. */
function __mcp_defringeCopy(doc, layer, widthPx) {
  var copy = layer.duplicate();
  try {
    doc.activeLayer = copy;
    if (copy.kind !== LayerKind.NORMAL) copy.rasterize(RasterizeType.ENTIRELAYER);
    __mcp_deleteMask(true);
    var desc = new ActionDescriptor();
    desc.putUnitDouble(cTID('Wdth'), cTID('#Pxl'), widthPx);
    executeAction(cTID('Dfrg'), desc, DialogModes.NO);
    copy.name = layer.name + ' (clean edge)';
  } catch (eDefringe) {
    copy.remove();
    doc.activeLayer = layer;
    throw eDefringe;
  }
  layer.visible = false;
  return copy;
}

/** Stores how much darker each pixel is than the background. Call before the cutout. */
function __mcp_storeDarkness(doc, backgroundLuminance) {
  var composite = new ActionReference();
  composite.putEnumerated(cTID('Chnl'), cTID('Chnl'), sTID('RGB'));
  var desc = new ActionDescriptor();
  desc.putReference(cTID('null'), __mcp_selectionRef());
  desc.putReference(cTID('T   '), composite);
  executeAction(cTID('setd'), desc, DialogModes.NO);
  doc.selection.invert();
  var darkness = doc.channels.add();
  try {
    darkness.name = 'mcp-shadow';
    doc.selection.store(darkness);
    __mcp_deselect(doc);
    doc.activeChannels = [darkness];
    // A plain background may vary by 18 levels, so darkness below that is not shadow.
    // Set on the channel because adjustLevels fails on a layer mask.
    var floor = Math.min(200, Math.round(255 - backgroundLuminance) + 18);
    doc.activeLayer.adjustLevels(floor, 255, 1, 0, 255);
  } catch (eDarkness) {
    darkness.remove();
    throw eDarkness;
  } finally {
    __mcp_deselect(doc);
    __mcp_targetPixels(doc);
  }
  return darkness;
}

/**
 * Takes the subject out of the stored darkness. Call before the mask is refined.
 * The nearby shadow is then grown into that area, so a tighter or softer edge
 * uncovers shadow and neither a dark outline of the subject nor a gap.
 */
function __mcp_excludeSubject(doc, darkness, reachPx) {
  __mcp_selectMaskShape();
  try {
    doc.selection.expand(UnitValue(1, 'px'));
    doc.activeChannels = [darkness];
    doc.selection.fill(__mcp_black());
    __mcp_radiusFilter('Mxm ', reachPx);
  } finally {
    __mcp_deselect(doc);
    __mcp_targetPixels(doc);
  }
}

function __mcp_black() {
  var black = new SolidColor();
  black.rgb.red = 0;
  black.rgb.green = 0;
  black.rgb.blue = 0;
  return black;
}

/** Black layer below the subject, masked by the stored darkness. */
function __mcp_makeShadowLayer(doc, layer, darkness) {
  var shadow = doc.artLayers.add();
  try {
    shadow.name = 'Shadow';
    shadow.move(layer, ElementPlacement.PLACEAFTER);
    doc.activeLayer = shadow;
    doc.selection.selectAll();
    doc.selection.fill(__mcp_black());
    doc.selection.load(darkness);
    __mcp_makeLayerMaskAtChannel('revealSelection');
  } catch (eShadow) {
    shadow.remove();
    throw eShadow;
  } finally {
    __mcp_deselect(doc);
    doc.activeLayer = layer;
  }
}
`;

export const NO_OUTSIDE_AREA_WARNING =
  'Holes were not filled: the mask hides nothing along the border of the canvas, so the outside of the subject could not be told from a hole.';
