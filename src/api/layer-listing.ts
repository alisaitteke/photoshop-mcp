import { jsStringLiteral } from '../utils/js-string.js';

/** Filter name → Action Manager `layerKind` values. Empty kinds are decided from the layer structure. */
const LAYER_KIND_FILTERS = {
  pixel: [1],
  text: [3],
  shape: [4],
  smart_object: [5],
  adjustment: [2],
  fill: [9, 10, 11],
  video: [6],
  '3d': [8],
  group: [],
  artboard: [],
  background: [],
} as const;

export type LayerKindFilter = keyof typeof LAYER_KIND_FILTERS;
export const LAYER_KIND_FILTER_NAMES = Object.keys(LAYER_KIND_FILTERS) as LayerKindFilter[];

export interface LayerListingOptions {
  limit: number;
  offset: number;
  nameContains?: string;
  kind?: LayerKindFilter;
  groupId?: number;
  groupName?: string;
  maxDepth?: number;
}

/** Action Manager blend mode stringID → DOM BlendMode member. */
const BLEND_MODES: Record<string, string> = {
  normal: 'NORMAL',
  passThrough: 'PASSTHROUGH',
  dissolve: 'DISSOLVE',
  darken: 'DARKEN',
  multiply: 'MULTIPLY',
  colorBurn: 'COLORBURN',
  linearBurn: 'LINEARBURN',
  darkerColor: 'DARKERCOLOR',
  lighten: 'LIGHTEN',
  screen: 'SCREEN',
  colorDodge: 'COLORDODGE',
  linearDodge: 'LINEARDODGE',
  lighterColor: 'LIGHTERCOLOR',
  overlay: 'OVERLAY',
  softLight: 'SOFTLIGHT',
  hardLight: 'HARDLIGHT',
  vividLight: 'VIVIDLIGHT',
  linearLight: 'LINEARLIGHT',
  pinLight: 'PINLIGHT',
  hardMix: 'HARDMIX',
  difference: 'DIFFERENCE',
  exclusion: 'EXCLUSION',
  blendSubtraction: 'SUBTRACT',
  blendDivide: 'DIVIDE',
  hue: 'HUE',
  saturation: 'SATURATION',
  color: 'COLORBLEND',
  luminosity: 'LUMINOSITY',
};

/** Class stringID in a layer's `adjustment` list → DOM LayerKind member. */
const ADJUSTMENT_KINDS: Record<string, string> = {
  solidColorLayer: 'SOLIDFILL',
  gradientLayer: 'GRADIENTFILL',
  patternLayer: 'PATTERNFILL',
  levels: 'LEVELS',
  curves: 'CURVES',
  colorBalance: 'COLORBALANCE',
  brightnessEvent: 'BRIGHTNESSCONTRAST',
  hueSaturation: 'HUESATURATION',
  selectiveColor: 'SELECTIVECOLOR',
  channelMixer: 'CHANNELMIXER',
  gradientMapClass: 'GRADIENTMAP',
  invert: 'INVERSION',
  thresholdClassEvent: 'THRESHOLD',
  posterization: 'POSTERIZE',
  photoFilter: 'PHOTOFILTER',
  exposure: 'EXPOSURE',
  blackAndWhite: 'BLACKANDWHITE',
  vibrance: 'VIBRANCE',
  colorLookup: 'COLORLOOKUP',
};

/**
 * Lists layers through single-property Action Manager reads by layer index.
 *
 * Walking `container.layers` resolves a DOM object per layer and per property,
 * which takes minutes on documents with hundreds of groups. Here every layer
 * costs one read (`layerSection`), and the other properties are read only for
 * filters that need them and for the layers on the requested page.
 */
export function layerListingScript(options: LayerListingOptions): string {
  const optional = (value: number | undefined) => (value === undefined ? 'null' : String(value));
  const optionalText = (value: string | undefined) =>
    value === undefined ? 'null' : jsStringLiteral(value);

  return `
    if (app.documents.length === 0) {
      throw new Error('No active document');
    }
    var limit = ${options.limit};
    var offset = ${options.offset};
    var nameContains = ${optionalText(options.nameContains?.toLowerCase())};
    var kindFilter = ${optionalText(options.kind)};
    var kindValues = ${JSON.stringify(options.kind ? LAYER_KIND_FILTERS[options.kind] : [])};
    var groupId = ${optional(options.groupId)};
    var groupName = ${optionalText(options.groupName)};
    var maxDepth = ${optional(options.maxDepth)};
    var blendModes = ${JSON.stringify(BLEND_MODES)};
    var adjustmentKinds = ${JSON.stringify(ADJUSTMENT_KINDS)};

    var doc = app.activeDocument;
    var s2t = stringIDToTypeID;
    var T_PROPERTY = s2t('property');
    var T_LAYER = s2t('layer');
    var ACTIVE = -1;

    function byTypeId(names) {
      var map = {};
      for (var key in names) {
        if (names.hasOwnProperty(key)) map[s2t(key)] = names[key];
      }
      return map;
    }
    var blendModeById = byTypeId(blendModes);
    var adjustmentKindById = byTypeId(adjustmentKinds);

    /** Descriptor holding one property, or null when the layer does not have it. */
    function read(index, property) {
      var key = s2t(property);
      var ref = new ActionReference();
      ref.putProperty(T_PROPERTY, key);
      if (index === ACTIVE) {
        ref.putEnumerated(T_LAYER, s2t('ordinal'), s2t('targetEnum'));
      } else {
        ref.putIndex(T_LAYER, index);
      }
      var desc = executeActionGet(ref);
      return desc.hasKey(key) ? desc : null;
    }
    function tryRead(index, property) {
      try { return read(index, property); } catch (e) { return null; }
    }
    function readFlag(index, property) {
      var desc = tryRead(index, property);
      return desc !== null && desc.getBoolean(s2t(property));
    }
    function readRequired(index, property) {
      var desc = read(index, property);
      if (desc === null) throw new Error('Layer has no ' + property);
      return desc;
    }

    function nodeName(node) {
      if (node.name === undefined) node.name = readRequired(node.index, 'name').getString(s2t('name'));
      return node.name;
    }
    function nodeId(node) {
      if (node.id === undefined) node.id = readRequired(node.index, 'layerID').getInteger(s2t('layerID'));
      return node.id;
    }
    function nodeIsArtboard(node) {
      if (!node.isGroup) return false;
      if (node.isArtboard === undefined) node.isArtboard = readFlag(node.index, 'artboardEnabled');
      return node.isArtboard;
    }
    function parentPath(node) {
      if (node.parent === null) return '';
      if (node.parent.path === undefined) {
        var above = parentPath(node.parent);
        node.parent.path = (above ? above + '/' : '') + nodeName(node.parent);
      }
      return node.parent.path;
    }

    function domKind(node) {
      if (node.isGroup) return 'LayerSet';
      if (node.isBackground) return 'LayerKind.NORMAL';
      var layerKind = readRequired(node.index, 'layerKind').getInteger(s2t('layerKind'));
      if (layerKind === 7) return 'LayerSet';
      if (layerKind === 3) return 'LayerKind.TEXT';
      if (layerKind === 5) return 'LayerKind.SMARTOBJECT';
      if (layerKind === 6) return 'LayerKind.VIDEO';
      if (layerKind === 8) return 'LayerKind.LAYER3D';
      if (layerKind === 9) return 'LayerKind.GRADIENTFILL';
      if (layerKind === 10) return 'LayerKind.PATTERNFILL';
      if (layerKind === 11) return 'LayerKind.SOLIDFILL';
      if (layerKind === 2 || layerKind === 4) {
        var desc = tryRead(node.index, 'adjustment');
        var list = desc === null ? null : desc.getList(s2t('adjustment'));
        var member = list !== null && list.count > 0 ? adjustmentKindById[list.getObjectType(0)] : undefined;
        if (member) return 'LayerKind.' + member;
        return layerKind === 4 ? 'LayerKind.SOLIDFILL' : 'adjustment';
      }
      return 'LayerKind.NORMAL';
    }

    function addAppearance(entry, node) {
      entry.kind = domKind(node);
      entry.visible = readRequired(node.index, 'visible').getBoolean(s2t('visible'));
      // The Background layer carries neither property.
      var opacity = tryRead(node.index, 'opacity');
      entry.opacity = opacity === null ? 100 : Math.round(opacity.getInteger(s2t('opacity')) / 2.55 * 100) / 100;
      var mode = tryRead(node.index, 'mode');
      var modeId = mode === null ? s2t('normal') : mode.getEnumerationValue(s2t('mode'));
      entry.blendMode = blendModeById[modeId] ? 'BlendMode.' + blendModeById[modeId] : 'unknown';
    }
    function isLocked(index) {
      var desc = tryRead(index, 'layerLocking');
      if (desc === null) return false;
      var locking = desc.getObjectValue(s2t('layerLocking'));
      return locking.hasKey(s2t('protectAll')) && locking.getBoolean(s2t('protectAll'));
    }

    function describe(node) {
      var entry = {};
      try {
        entry.id = nodeId(node);
        entry.name = nodeName(node);
        entry.parent_id = node.parent === null ? null : nodeId(node.parent);
        entry.depth = node.depth;
        if (node.parent !== null) entry.parent_path = parentPath(node);
        addAppearance(entry, node);
        entry.is_artboard = nodeIsArtboard(node);
        if (node.isGroup) entry.child_count = node.childCount;
        if (node.isBackground) entry.is_background = true;
        if (readFlag(node.index, 'group')) entry.clipped = true;
        if (isLocked(node.index)) entry.locked = true;
      } catch (e) {
        if (entry.name === undefined) entry.name = 'layer_' + node.index;
        entry.error = e.message || String(e);
      }
      return entry;
    }

    var hasBackground = false;
    try { hasBackground = !!doc.backgroundLayer; } catch (eBackground) {}

    // Counts group end markers but not the Background layer, which sits at index 0.
    var countRef = new ActionReference();
    countRef.putProperty(T_PROPERTY, s2t('numberOfLayers'));
    countRef.putEnumerated(s2t('document'), s2t('ordinal'), s2t('targetEnum'));
    var indexCount = executeActionGet(countRef).getInteger(s2t('numberOfLayers'));

    // Highest index first gives panel order, with a group before its contents.
    var nodes = [];
    var topLevelCount = 0;
    var parent = null;
    var T_SECTION = s2t('layerSection');
    var T_START = s2t('layerSectionStart');
    var T_END = s2t('layerSectionEnd');
    for (var i = indexCount; i >= (hasBackground ? 0 : 1); i--) {
      var isBackground = i === 0;
      var section = isBackground ? 0 : readRequired(i, 'layerSection').getEnumerationValue(T_SECTION);
      if (section === T_END) {
        if (parent !== null) {
          parent.end = nodes.length;
          parent = parent.parent;
        }
        continue;
      }
      var node = {
        index: i,
        isGroup: section === T_START,
        isBackground: isBackground,
        depth: parent === null ? 1 : parent.depth + 1,
        parent: parent,
        childCount: 0
      };
      if (parent === null) topLevelCount++; else parent.childCount++;
      nodes.push(node);
      if (node.isGroup) {
        node.first = nodes.length;
        node.end = nodes.length;
        parent = node;
      }
    }

    var first = 0;
    var end = nodes.length;
    var baseDepth = 0;
    if (groupId !== null || groupName !== null) {
      var groups = [];
      for (var g = 0; g < nodes.length; g++) {
        if (!nodes[g].isGroup) continue;
        if (groupId !== null ? nodeId(nodes[g]) === groupId : nodeName(nodes[g]) === groupName) {
          groups.push(nodes[g]);
          if (groupId !== null) break;
        }
      }
      if (groups.length === 0) {
        return {
          ok: false,
          code: 'layer_not_found',
          message: 'No group or artboard with ' + (groupId !== null ? 'id ' + groupId : 'the name "' + groupName + '"') + '. List them with kind "group" or "artboard".'
        };
      }
      if (groups.length > 1) {
        var groupIds = [];
        for (var d = 0; d < groups.length; d++) groupIds.push(nodeId(groups[d]));
        return {
          ok: false,
          code: 'ambiguous_name',
          message: groups.length + ' groups are named "' + groupName + '". Pass group_id instead: ' + groupIds.join(', ') + '.'
        };
      }
      first = groups[0].first;
      end = groups[0].end;
      baseDepth = groups[0].depth;
    }

    function matchesKind(node) {
      if (kindFilter === null) return true;
      if (kindFilter === 'background') return node.isBackground;
      if (kindFilter === 'artboard') return nodeIsArtboard(node);
      if (kindFilter === 'group') return node.isGroup && !nodeIsArtboard(node);
      if (node.isGroup || node.isBackground) return false;
      var layerKind = readRequired(node.index, 'layerKind').getInteger(s2t('layerKind'));
      for (var k = 0; k < kindValues.length; k++) {
        if (kindValues[k] === layerKind) return true;
      }
      return false;
    }
    function matches(node) {
      if (maxDepth !== null && node.depth - baseDepth > maxDepth) return false;
      try {
        return matchesKind(node) &&
          (nameContains === null || nodeName(node).toLowerCase().indexOf(nameContains) !== -1);
      } catch (e) {
        // Keep a layer the filter cannot judge, so its read error shows up in the result.
        return true;
      }
    }

    var total = 0;
    var layers = [];
    for (var n = first; n < end; n++) {
      if (!matches(nodes[n])) continue;
      if (total >= offset && layers.length < limit) layers.push(describe(nodes[n]));
      total++;
    }
    var hasMore = offset + layers.length < total;

    var context = {
      hasDocument: true,
      openDocumentCount: app.documents.length,
      document: { layerCount: topLevelCount, hasSelection: false }
    };
    try { context.document.id = doc.id; } catch (e1) {}
    try { context.document.name = doc.name; } catch (e2) {}
    try { context.document.width = doc.width.as('px'); } catch (e3) {}
    try { context.document.height = doc.height.as('px'); } catch (e4) {}
    try { context.document.resolution = doc.resolution; } catch (e5) {}
    try { context.document.colorMode = String(doc.mode); } catch (e6) {}
    try { context.document.hasSelection = !!doc.selection.bounds; } catch (e7) {}
    try {
      var activeSection = tryRead(ACTIVE, 'layerSection');
      var activeBackground = readFlag(ACTIVE, 'background');
      var activeNode = {
        index: ACTIVE,
        isGroup: activeSection !== null && activeSection.getEnumerationValue(T_SECTION) === T_START,
        isBackground: activeBackground
      };
      var active = { id: nodeId(activeNode), name: nodeName(activeNode) };
      addAppearance(active, activeNode);
      active.locked = isLocked(ACTIVE);
      active.isBackground = activeBackground;
      var boundsDesc = tryRead(ACTIVE, 'bounds');
      if (boundsDesc !== null) {
        var box = boundsDesc.getObjectValue(s2t('bounds'));
        active.bounds = {
          left: box.getUnitDoubleValue(s2t('left')),
          top: box.getUnitDoubleValue(s2t('top')),
          right: box.getUnitDoubleValue(s2t('right')),
          bottom: box.getUnitDoubleValue(s2t('bottom'))
        };
      }
      context.activeLayer = active;
    } catch (eActive) {
      context.activeLayer = null;
    }

    return {
      layerCount: nodes.length,
      total: total,
      returned: layers.length,
      offset: offset,
      limit: limit,
      has_more: hasMore,
      next_offset: hasMore ? offset + layers.length : null,
      layers: layers,
      context: context
    };
  `;
}
