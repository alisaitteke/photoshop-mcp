import { jsStringLiteral } from '../utils/js-string.js';

export interface TextListingOptions {
  layerName?: string;
  limit: number;
  offset: number;
}

/**
 * Reads the type settings of text layers by layer index, so no layer is activated or shown.
 * TextItem reports only the first style and needs an active layer.
 */
export function textListingScript({ layerName, limit, offset }: TextListingOptions): string {
  return `
    if (app.documents.length === 0) {
      throw new Error('No active document');
    }
    var layerName = ${layerName === undefined ? 'null' : jsStringLiteral(layerName)};
    var doc = app.activeDocument;
    var id = stringIDToTypeID;

    function read(index, property) {
      var ref = new ActionReference();
      ref.putProperty(id('property'), id(property));
      ref.putIndex(id('layer'), index);
      return executeActionGet(ref);
    }
    /** The style that sets a property. ExtendScript reads \`a ? b : c ? d : e\` as \`(a ? b : c) ? d : e\`. */
    function holder(style, parent, name) {
      if (style.hasKey(id(name))) return style;
      return parent.hasKey(id(name)) ? parent : null;
    }
    function round(value) { return Math.round(value * 100) / 100; }
    function hex(value) {
      var text = Math.round(value).toString(16);
      return text.length < 2 ? '0' + text : text;
    }

    function describe(index) {
      var entry = {
        id: read(index, 'layerID').getInteger(id('layerID')),
        name: read(index, 'name').getString(id('name')),
        visible: read(index, 'visible').getBoolean(id('visible'))
      };
      var key = read(index, 'textKey').getObjectValue(id('textKey'));
      var text = key.getString(id('textKey'));
      // Photoshop ends paragraphs with \\r and marks soft line breaks with \\x03.
      entry.text = text.replace(/[\\r\\x03]/g, '\\n');

      // Free transform scales the glyphs without changing the font size.
      var scale = 1;
      if (key.hasKey(id('transform'))) {
        var transform = key.getObjectValue(id('transform'));
        var yx = transform.getDouble(id('yx'));
        var yy = transform.getDouble(id('yy'));
        scale = Math.sqrt(yx * yx + yy * yy);
      }
      function points(style, property) {
        var value = style.getUnitDoubleValue(id(property));
        if (style.getUnitDoubleType(id(property)) === id('pixelsUnit')) value = value * 72 / doc.resolution;
        return value * scale;
      }

      var shape = key.getList(id('textShape')).getObjectValue(0);
      entry.kind = shape.getEnumerationValue(id('char')) === id('box') ? 'paragraph' : 'point';

      var autoLeading = 1.2;
      var paragraphs = key.getList(id('paragraphStyleRange'));
      if (paragraphs.count > 0) {
        var paragraph = paragraphs.getObjectValue(0).getObjectValue(id('paragraphStyle'));
        var base = paragraph.hasKey(id('baseParentStyle')) ? paragraph.getObjectValue(id('baseParentStyle')) : paragraph;
        function setting(name) { return holder(paragraph, base, name); }
        var align = setting('align');
        entry.alignment = align ? typeIDToStringID(align.getEnumerationValue(id('align'))) : 'left';
        var direction = setting('directionType');
        entry.direction = direction && direction.getEnumerationValue(id('directionType')) === id('dirRightToLeft') ? 'rtl' : 'ltr';
        var auto = setting('autoLeadingPercentage');
        if (auto) autoLeading = auto.getDouble(id('autoLeadingPercentage'));
      }

      entry.styles = [];
      var ranges = key.getList(id('textStyleRange'));
      var last = '';
      for (var r = 0; r < ranges.count; r++) {
        var range = ranges.getObjectValue(r);
        var from = range.getInteger(id('from'));
        var to = Math.min(range.getInteger(id('to')), text.length);
        if (to <= from && text.length > 0) continue;
        var style = describeStyle(range.getObjectValue(id('textStyle')), points, autoLeading);
        // Photoshop splits equal styles, for example at line ends.
        var signature = style.toSource();
        if (signature === last) {
          entry.styles[entry.styles.length - 1].to = to;
          continue;
        }
        last = signature;
        style.from = from;
        style.to = to;
        entry.styles.push(style);
      }
      return entry;
    }

    function describeStyle(style, points, autoLeading) {
      var parent = style.hasKey(id('baseParentStyle')) ? style.getObjectValue(id('baseParentStyle')) : style;
      function source(name) { return holder(style, parent, name); }
      function flag(name) { var s = source(name); return s !== null && s.getBoolean(id(name)); }
      function string(name) { var s = source(name); return s === null ? null : s.getString(id(name)); }

      // size is missing when the layer uses the default; impliedFontSize never is.
      var sized = source('size') || source('impliedFontSize');
      var size = points(sized, sized.hasKey(id('size')) ? 'size' : 'impliedFontSize');
      var auto = flag('autoLeading');
      var leadingSource = auto ? null : source('leading');
      var lineHeight = leadingSource ? points(leadingSource, 'leading') : size * autoLeading;
      var tracking = source('tracking');
      var toPx = doc.resolution / 72;
      var out = {
        font: string('fontPostScriptName'),
        family: string('fontName'),
        style: string('fontStyleName'),
        size_pt: round(size),
        size_px: round(size * toPx),
        line_height_px: round(lineHeight * toPx),
        auto_leading: auto || !leadingSource,
        tracking: tracking ? tracking.getInteger(id('tracking')) : 0
      };
      if (flag('syntheticBold')) out.faux_bold = true;
      if (flag('syntheticItalic')) out.faux_italic = true;
      var colored = source('color');
      if (colored && colored.getObjectType(id('color')) === id('RGBColor')) {
        var color = colored.getObjectValue(id('color'));
        out.color = '#' + hex(color.getDouble(id('red'))) + hex(color.getDouble(id('grain'))) + hex(color.getDouble(id('blue')));
      }
      return out;
    }

    var hasBackground = false;
    try { hasBackground = !!doc.backgroundLayer; } catch (eBackground) {}
    var countRef = new ActionReference();
    countRef.putProperty(id('property'), id('numberOfLayers'));
    countRef.putEnumerated(id('document'), id('ordinal'), id('targetEnum'));
    var count = executeActionGet(countRef).getInteger(id('numberOfLayers'));

    var total = 0;
    var layers = [];
    for (var i = count; i >= (hasBackground ? 0 : 1); i--) {
      if (i === 0 || read(i, 'layerKind').getInteger(id('layerKind')) !== 3) continue;
      if (layerName !== null && read(i, 'name').getString(id('name')) !== layerName) continue;
      if (total >= ${offset} && layers.length < ${limit}) {
        try {
          layers.push(describe(i));
        } catch (eLayer) {
          layers.push({ name: read(i, 'name').getString(id('name')), error: eLayer.message || String(eLayer) });
        }
      }
      total++;
    }
    return { total: total, resolution: doc.resolution, layers: layers };
  `;
}
