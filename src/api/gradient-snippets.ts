import type { Rgb } from './shape-snippets.js';

export interface GradientStop extends Rgb {
  /** 0 to 100 */
  position: number;
}

/** ExtendScript helper for gradients in fill and adjustment layers. */
export const GRADIENT_HELPERS = `
/** stops: [position 0-4096, red, green, blue] */
function __mcp_gradientDesc(name, stops) {
  var colors = new ActionList();
  for (var i = 0; i < stops.length; i++) {
    var color = new ActionDescriptor();
    color.putDouble(sTID('red'), stops[i][1]);
    color.putDouble(sTID('grain'), stops[i][2]);
    color.putDouble(sTID('blue'), stops[i][3]);
    var stop = new ActionDescriptor();
    stop.putObject(sTID('color'), sTID('RGBColor'), color);
    stop.putEnumerated(sTID('type'), sTID('colorStopType'), sTID('userStop'));
    stop.putInteger(sTID('location'), stops[i][0]);
    stop.putInteger(sTID('midpoint'), 50);
    colors.putObject(sTID('colorStop'), stop);
  }
  var opacities = new ActionList();
  for (var end = 0; end < 2; end++) {
    var opacity = new ActionDescriptor();
    opacity.putUnitDouble(sTID('opacity'), sTID('percentUnit'), 100);
    opacity.putInteger(sTID('location'), end * 4096);
    opacity.putInteger(sTID('midpoint'), 50);
    opacities.putObject(sTID('transferSpec'), opacity);
  }
  var gradient = new ActionDescriptor();
  gradient.putString(sTID('name'), name);
  gradient.putEnumerated(sTID('gradientForm'), sTID('gradientForm'), sTID('customStops'));
  gradient.putDouble(sTID('interfaceIconFrameDimmed'), 4096);
  gradient.putList(sTID('colors'), colors);
  gradient.putList(sTID('transparency'), opacities);
  return gradient;
}

function __mcp_makeContentLayer(layerClass, contentClass, content) {
  // A path that is selected in the Paths panel would become the vector mask of the layer.
  var paths = app.activeDocument.pathItems;
  for (var p = 0; p < paths.length; p++) {
    try { paths[p].deselect(); } catch (ePath) {}
  }
  var ref = new ActionReference();
  ref.putClass(sTID(layerClass));
  var using = new ActionDescriptor();
  using.putObject(sTID('type'), sTID(contentClass), content);
  var desc = new ActionDescriptor();
  desc.putReference(sTID('null'), ref);
  desc.putObject(sTID('using'), sTID(layerClass), using);
  executeAction(sTID('make'), desc, DialogModes.NO);
  return app.activeDocument.activeLayer;
}
`;

export function stopsLiteral(stops: GradientStop[]): string {
  return JSON.stringify(
    stops.map(({ position, red, green, blue }) => [
      Math.round((position / 100) * 4096),
      red,
      green,
      blue,
    ])
  );
}
