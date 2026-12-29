import type { PathPoint } from '../lib/shape-geometry.js';

export interface Rgb {
  red: number;
  green: number;
  blue: number;
}

/**
 * Vector shapes through Action Manager: the DOM can only fill pixels.
 * Requires RECIPE_ACTION_HELPERS in the enclosing script.
 */
export const SHAPE_HELPERS = `
function __mcp_putPx(desc, key, value) {
  desc.putUnitDouble(sTID(key), sTID('pixelsUnit'), value);
}

function __mcp_solid(rgb) {
  var color = new ActionDescriptor();
  color.putDouble(sTID('red'), rgb[0]);
  color.putDouble(sTID('grain'), rgb[1]);
  color.putDouble(sTID('blue'), rgb[2]);
  var solid = new ActionDescriptor();
  solid.putObject(sTID('color'), sTID('RGBColor'), color);
  return solid;
}

/** box: left, top, right, bottom. radii: top left, top right, bottom right, bottom left. */
function __mcp_boxDesc(box, radii) {
  var desc = new ActionDescriptor();
  desc.putInteger(sTID('unitValueQuadVersion'), 1);
  __mcp_putPx(desc, 'left', box[0]);
  __mcp_putPx(desc, 'top', box[1]);
  __mcp_putPx(desc, 'right', box[2]);
  __mcp_putPx(desc, 'bottom', box[3]);
  if (radii) __mcp_putRadii(desc, radii);
  return desc;
}

function __mcp_putRadii(desc, radii) {
  __mcp_putPx(desc, 'topLeft', radii[0]);
  __mcp_putPx(desc, 'topRight', radii[1]);
  __mcp_putPx(desc, 'bottomRight', radii[2]);
  __mcp_putPx(desc, 'bottomLeft', radii[3]);
}

/** One path from several lines. points: [anchor x, y, incoming handle x, y, outgoing handle x, y] */
function __mcp_pathDesc(lines, closed) {
  function at(x, y) {
    var desc = new ActionDescriptor();
    __mcp_putPx(desc, 'horizontal', x);
    __mcp_putPx(desc, 'vertical', y);
    return desc;
  }
  var subpaths = new ActionList();
  for (var l = 0; l < lines.length; l++) {
    var pointList = new ActionList();
    for (var i = 0; i < lines[l].length; i++) {
      var p = lines[l][i];
      var point = new ActionDescriptor();
      point.putObject(sTID('anchor'), sTID('paint'), at(p[0], p[1]));
      point.putObject(sTID('forward'), sTID('paint'), at(p[4], p[5]));
      point.putObject(sTID('backward'), sTID('paint'), at(p[2], p[3]));
      point.putBoolean(sTID('smooth'), false);
      pointList.putObject(sTID('pathPoint'), point);
    }
    var subpath = new ActionDescriptor();
    subpath.putBoolean(sTID('closedSubpath'), closed);
    subpath.putList(sTID('points'), pointList);
    subpaths.putObject(sTID('subpathsList'), subpath);
  }
  var component = new ActionDescriptor();
  component.putEnumerated(sTID('shapeOperation'), sTID('shapeOperation'), sTID('add'));
  component.putList(sTID('subpathListKey'), subpaths);
  var components = new ActionList();
  components.putObject(sTID('pathComponent'), component);
  var path = new ActionDescriptor();
  path.putList(sTID('pathComponents'), components);
  return path;
}

function __mcp_strokeDesc(stroke) {
  var desc = new ActionDescriptor();
  desc.putInteger(sTID('strokeStyleVersion'), 2);
  desc.putBoolean(sTID('strokeEnabled'), stroke !== null);
  if (stroke) {
    __mcp_putPx(desc, 'strokeStyleLineWidth', stroke.width);
    desc.putEnumerated(sTID('strokeStyleLineAlignment'), sTID('strokeStyleLineAlignment'), sTID(stroke.align));
    desc.putObject(sTID('strokeStyleContent'), sTID('solidColorLayer'), __mcp_solid(stroke.color));
  }
  return desc;
}

/** Without shapeClass, Photoshop builds the shape from the current work path. */
function __mcp_makeShape(shapeClass, shapeDesc, fill, stroke) {
  var style = __mcp_strokeDesc(stroke);
  style.putBoolean(sTID('fillEnabled'), fill !== null);
  var content = new ActionDescriptor();
  content.putObject(sTID('type'), sTID('solidColorLayer'), __mcp_solid(fill || [0, 0, 0]));
  if (shapeClass) content.putObject(sTID('shape'), sTID(shapeClass), shapeDesc);
  content.putObject(sTID('strokeStyle'), sTID('strokeStyle'), style);
  var ref = new ActionReference();
  ref.putClass(sTID('contentLayer'));
  var desc = new ActionDescriptor();
  desc.putReference(sTID('null'), ref);
  desc.putObject(sTID('using'), sTID('contentLayer'), content);
  executeAction(sTID('make'), desc, DialogModes.NO);
  return app.activeDocument.activeLayer;
}

/** A new work path replaces the old one, so the user's gets a name. Returns whether there was one. */
function __mcp_keepWorkPath(doc) {
  for (var i = 0; i < doc.pathItems.length; i++) {
    if (doc.pathItems[i].kind !== PathKind.WORKPATH) continue;
    doc.pathItems[i].name = 'Work Path (kept)';
    return true;
  }
  return false;
}

function __mcp_dropWorkPath(doc) {
  for (var i = doc.pathItems.length - 1; i >= 0; i--) {
    if (doc.pathItems[i].kind === PathKind.WORKPATH) doc.pathItems[i].remove();
  }
}

/** Selection.makeWorkPath() is not available inside suspendHistory. */
function __mcp_traceSelection(tolerance) {
  var path = new ActionReference();
  path.putClass(sTID('path'));
  var selection = new ActionReference();
  selection.putProperty(sTID('selectionClass'), sTID('selection'));
  var desc = new ActionDescriptor();
  desc.putReference(sTID('null'), path);
  desc.putReference(sTID('from'), selection);
  __mcp_putPx(desc, 'tolerance', tolerance);
  executeAction(sTID('make'), desc, DialogModes.NO);
}

function __mcp_setContent(classId, value) {
  var ref = new ActionReference();
  ref.putEnumerated(sTID('contentLayer'), sTID('ordinal'), sTID('targetEnum'));
  var desc = new ActionDescriptor();
  desc.putReference(sTID('null'), ref);
  desc.putObject(sTID('to'), sTID(classId), value);
  executeAction(sTID('set'), desc, DialogModes.NO);
}

function __mcp_setStrokeStyle(style) {
  var wrapper = new ActionDescriptor();
  wrapper.putObject(sTID('strokeStyle'), sTID('strokeStyle'), style);
  __mcp_setContent('shapeStyle', wrapper);
}

function __mcp_activeLayerInfo() {
  var ref = new ActionReference();
  ref.putEnumerated(sTID('layer'), sTID('ordinal'), sTID('targetEnum'));
  return executeActionGet(ref);
}

/** Size and radii of a rectangle that is still live, otherwise null. */
function __mcp_liveRect() {
  var info = __mcp_activeLayerInfo();
  if (!info.hasKey(sTID('keyOriginType'))) return null;
  var origins = info.getList(sTID('keyOriginType'));
  if (origins.count !== 1) return null;
  var origin = origins.getObjectValue(0);
  if (!origin.hasKey(sTID('keyOriginType'))) return null;
  var type = origin.getInteger(sTID('keyOriginType'));
  if (type !== 1 && type !== 2) return null;
  var box = origin.getObjectValue(sTID('keyOriginShapeBBox'));
  return {
    width: box.getUnitDoubleValue(sTID('right')) - box.getUnitDoubleValue(sTID('left')),
    height: box.getUnitDoubleValue(sTID('bottom')) - box.getUnitDoubleValue(sTID('top'))
  };
}

function __mcp_setCornerRadii(radii) {
  var values = new ActionDescriptor();
  values.putInteger(sTID('unitValueQuadVersion'), 1);
  __mcp_putRadii(values, radii);
  var desc = new ActionDescriptor();
  desc.putInteger(sTID('keyOriginType'), 1);
  desc.putObject(sTID('keyOriginRRectRadii'), sTID('radii'), values);
  executeAction(sTID('changePathDetails'), desc, DialogModes.NO);
}

function __mcp_boundsPx(layer) {
  var b = layer.bounds;
  var left = Math.round(b[0].as('px'));
  var top = Math.round(b[1].as('px'));
  return { x: left, y: top, width: Math.round(b[2].as('px')) - left, height: Math.round(b[3].as('px')) - top };
}
`;

const round = (value: number) => Math.round(value * 1000) / 1000;

/** Expects `doc` and `warnings` in the enclosing script. */
export const HIDDEN_PARENT_WARNING = `
    for (var parent = doc.activeLayer.parent; parent && parent.typename === 'LayerSet'; parent = parent.parent) {
      if (!parent.visible) warnings.push('The new layer is inside the hidden group "' + parent.name + '".');
    }
`;

export const KEPT_WORK_PATH_WARNING = 'Your work path was saved as "Work Path (kept)".';

export function pathLiteral(lines: PathPoint[][]): string {
  return JSON.stringify(
    lines.map((points) => points.map((p) => [...p.anchor, ...p.in, ...p.out].map(round)))
  );
}

export function rgbLiteral(color: Rgb | null | undefined): string {
  return color ? JSON.stringify([color.red, color.green, color.blue]) : 'null';
}
