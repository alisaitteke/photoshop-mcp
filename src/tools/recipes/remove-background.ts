import { ToolDefinition, ToolResult } from '../../core/tool-registry.js';
import { PhotoshopConnection } from '../../platform/connection.js';
import { executeRecipe, heavyScriptTimeoutMs, toolFailure } from './_shared.js';
import { CUTOUT_HELPERS, CUTOUT_OPTION_SCHEMA, parseCutoutOptions } from './cutout-helpers.js';

const TOOL_NAME = 'photoshop_recipe_remove_background';

export function bindRemoveBackground(connection: PhotoshopConnection): ToolDefinition {
  return {
    tool: {
      name: TOOL_NAME,
      description:
        'THE tool for "remove background" / "arka planı sil" / cut out / isolate subject. Call this once and stop. Unlocks a locked Background layer, then runs Photoshop native Remove Background (Select Subject, or the plain backdrop around the subject, only if native is unavailable). One undo reverts everything.\n' +
        '\n' +
        'Use when: the user wants the background gone. Hair, busy interiors, product shots — still this tool.\n' +
        'Do NOT rasterize, duplicate, hide layers, select_subject, create_layer_mask, or execute_script instead of this recipe.\n' +
        '\n' +
        'Edge options for the same call: "white halo" → edge_shift_px -1 or defringe_px 2; "the white inside my logo disappeared" → enclosed_areas keep; "keep the shadow" → keep_shadow true; even backdrop without a floor shadow cut badly → method uniform_background. To fix the edge of a cutout that already exists, use photoshop_refine_layer_mask.\n' +
        '\n' +
        'Returns: { ok, summary, undo_history_states_consumed, details: { method = remove_background | remove_layer_background | select_subject | uniform_background | color_range_fallback, layer_name, feather_px, edge_shift_px, defringe_px, shadow?, warnings? } }. warnings names every option that could not be applied; the cutout itself still stands.\n' +
        '\n' +
        'Preconditions: an active document. Native Remove Background needs a current Photoshop; Select Subject fallback needs PS ≥ 23.\n' +
        'Side effects: may unlock/rename the Background layer; attaches a pixel mask and replaces an existing one; no pixels destroyed; one undo reverts everything.',
      inputSchema: {
        type: 'object',
        properties: { ...CUTOUT_OPTION_SCHEMA },
      },
    },
    handler: async (args) => runRemoveBackground(connection, args),
  };
}

async function runRemoveBackground(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const options = parseCutoutOptions(args);
  if (typeof options === 'string') {
    return toolFailure({ ok: false, code: 'invalid_arguments', message: options });
  }
  const { method, edgeShiftPx, featherPx, enclosedAreas, defringePx, keepShadow } = options;

  await connection.ping().catch(() => undefined);

  const body = `
    ${CUTOUT_HELPERS}
    app.displayDialogs = DialogModes.NO;
    var doc = app.activeDocument;
    var layer = doc.activeLayer;
    var convertedBackground = false;
    var warnings = [];

    function __mcp_sampleRgb(x, y) {
      var sampler = doc.colorSamplers.add([UnitValue(x, 'px'), UnitValue(y, 'px')]);
      try {
        var c = sampler.color.rgb;
        return { r: c.red, g: c.green, b: c.blue };
      } finally {
        sampler.remove();
      }
    }

    /** Samples the corners of the layer, which can be smaller than the canvas. */
    function __mcp_detectStudio() {
      var inset = 5;
      var bounds = layer.bounds;
      var left = Math.max(0, bounds[0].as('px')) + inset;
      var top = Math.max(0, bounds[1].as('px')) + inset;
      var right = Math.min(doc.width.as('px'), bounds[2].as('px')) - inset;
      var bottom = Math.min(doc.height.as('px'), bounds[3].as('px')) - inset;
      if (right <= left || bottom <= top) {
        return { plain: false, uniform: false, highKey: false, luminance: 0, samples: [], corners: [] };
      }
      var pts = [[left, top], [right, top], [left, bottom], [right, bottom]];
      var samples = [];
      try {
        for (var i = 0; i < pts.length; i++) {
          samples.push(__mcp_sampleRgb(pts[i][0], pts[i][1]));
        }
      } catch (eSample) {
        return { plain: false, uniform: false, highKey: false, luminance: 0, samples: samples, corners: pts };
      }
      var maxDelta = 0;
      var avgL = 0;
      var chroma = 0;
      for (var s = 0; s < samples.length; s++) {
        var lum = 0.2126 * samples[s].r + 0.7152 * samples[s].g + 0.0722 * samples[s].b;
        avgL += lum;
        var mean = (samples[s].r + samples[s].g + samples[s].b) / 3;
        chroma = Math.max(chroma, Math.abs(samples[s].r - mean), Math.abs(samples[s].g - mean), Math.abs(samples[s].b - mean));
        for (var t = s + 1; t < samples.length; t++) {
          maxDelta = Math.max(maxDelta, Math.abs(samples[s].r - samples[t].r), Math.abs(samples[s].g - samples[t].g), Math.abs(samples[s].b - samples[t].b));
        }
      }
      avgL = avgL / samples.length;
      return {
        plain: maxDelta <= 18,
        uniform: maxDelta <= 18 && chroma <= 12,
        highKey: avgL >= 230,
        luminance: avgL,
        samples: samples,
        corners: pts
      };
    }

    function __mcp_selectionLooksLoose() {
      try {
        var b = doc.selection.bounds;
        var left = b[0].as('px');
        var top = b[1].as('px');
        var right = b[2].as('px');
        var bottom = b[3].as('px');
        var w = doc.width.as('px');
        var h = doc.height.as('px');
        var coverage = ((right - left) * (bottom - top)) / (w * h);
        var touchesEdge = left <= 8 || top <= 8 || right >= w - 8 || bottom >= h - 8;
        return coverage >= 0.55 || touchesEdge;
      } catch (eLoose) {
        return true;
      }
    }

    function __mcp_labColorDesc(sc) {
      var cDesc = new ActionDescriptor();
      cDesc.putDouble(charIDToTypeID('Lmnc'), sc.lab.l);
      cDesc.putDouble(charIDToTypeID('A   '), sc.lab.a);
      cDesc.putDouble(charIDToTypeID('B   '), sc.lab.b);
      return cDesc;
    }

    function __mcp_colorRangeFromRgb(r, g, b, fuzziness) {
      var sc = new SolidColor();
      sc.rgb.red = r;
      sc.rgb.green = g;
      sc.rgb.blue = b;
      var desc = new ActionDescriptor();
      desc.putInteger(charIDToTypeID('Fzns'), fuzziness);
      var lab = __mcp_labColorDesc(sc);
      desc.putObject(charIDToTypeID('Mnm '), charIDToTypeID('LbCl'), lab);
      desc.putObject(charIDToTypeID('Mxm '), charIDToTypeID('LbCl'), __mcp_labColorDesc(sc));
      desc.putInteger(stringIDToTypeID('colorModel'), 0);
      executeAction(charIDToTypeID('ClrR'), desc, DialogModes.NO);
    }

    function __mcp_tryColorRange(samples) {
      if (!samples || samples.length === 0) return false;
      var r = 0, g = 0, b = 0;
      for (var i = 0; i < samples.length; i++) {
        r += samples[i].r; g += samples[i].g; b += samples[i].b;
      }
      r = r / samples.length; g = g / samples.length; b = b / samples.length;
      __mcp_deselect(doc);
      __mcp_colorRangeFromRgb(r, g, b, 48);
      doc.selection.invert();
      return __mcp_hasSel(doc);
    }

    /** Selects the subject by the backdrop around it. Returns the method used, or null. */
    function __mcp_selectAgainstPlainBackground(studio) {
      try {
        if ('${enclosedAreas}' === 'remove') {
          return __mcp_tryColorRange(studio.samples) ? 'color_range_fallback' : null;
        }
        __mcp_deselect(doc);
        for (var c = 0; c < studio.corners.length; c++) {
          __mcp_wand(c === 0 ? 'setd' : 'AddT', studio.corners[c][0], studio.corners[c][1], 24, true, true);
        }
        doc.selection.invert();
        return __mcp_hasSel(doc) ? 'uniform_background' : null;
      } catch (ePlain) {
        return null;
      }
    }

    function __mcp_trySelectSubject() {
      try {
        doc.selection.selectSubject();
        return true;
      } catch (eDomSubject) {}
      try {
        var cutoutDesc = new ActionDescriptor();
        cutoutDesc.putBoolean(stringIDToTypeID('sampleAllLayers'), false);
        executeAction(stringIDToTypeID('autoCutout'), cutoutDesc, DialogModes.NO);
        return true;
      } catch (eSelectSubject) {
        return false;
      }
    }

    function __mcp_hasMask() {
      try {
        var maskRef = new ActionReference();
        maskRef.putEnumerated(stringIDToTypeID('layer'), stringIDToTypeID('ordinal'), stringIDToTypeID('targetEnum'));
        var maskDesc = executeActionGet(maskRef);
        return maskDesc.hasKey(stringIDToTypeID('userMaskEnabled'));
      } catch (eMask) {
        return false;
      }
    }

    function __mcp_tryNativeRemoveBackground() {
      try {
        executeAction(stringIDToTypeID('removeBackground'), new ActionDescriptor(), DialogModes.NO);
        return __mcp_hasMask();
      } catch (eNative) {
        return false;
      }
    }

    function __mcp_tryRemoveLayerBackground() {
      try {
        var rlDesc = new ActionDescriptor();
        var rlRef = new ActionReference();
        rlRef.putEnumerated(stringIDToTypeID('layer'), stringIDToTypeID('ordinal'), stringIDToTypeID('targetEnum'));
        rlDesc.putReference(stringIDToTypeID('null'), rlRef);
        executeAction(stringIDToTypeID('removeLayerBackground'), rlDesc, DialogModes.NO);
        return __mcp_hasMask();
      } catch (eLayerBg) {
        return false;
      }
    }

    function __mcp_selectSubject() {
      return __mcp_trySelectSubject() && __mcp_hasSel(doc) ? 'select_subject' : null;
    }

    /** Selects the subject without Photoshop's own command and turns that into the mask. */
    function __mcp_cutBySelection() {
      var used;
      if ('${method}' === 'uniform_background') {
        used = __mcp_selectAgainstPlainBackground(studio);
      } else {
        if (!studio) studio = __mcp_detectStudio();
        used = __mcp_selectSubject();
        if (studio.uniform && (studio.highKey || !used || __mcp_selectionLooksLoose())) {
          used = __mcp_selectAgainstPlainBackground(studio) || __mcp_selectSubject();
        }
      }
      if (!used) return null;
      // A layer holds one pixel mask, so making a new one fails while the old one is there.
      if (hadMask) {
        __mcp_deleteMask(false);
        oldMaskDeleted = true;
      }
      __mcp_makeLayerMaskAtChannel('revealSelection');
      return used;
    }

    /** Returns the method that produced the mask, or null when nothing could be isolated. */
    function __mcp_cut() {
      if ('${method}' === 'auto') {
        if (__mcp_tryNativeRemoveBackground()) return 'remove_background';
        if (__mcp_tryRemoveLayerBackground()) return 'remove_layer_background';
      }
      return __mcp_withLayerAlone(layer, __mcp_cutBySelection);
    }

    function __mcp_reason(e) {
      return String((e && e.message) || e).replace(/\\s+/g, ' ');
    }

    var studio = null;
    var hadMask = false;
    var oldMaskDeleted = false;

    function __mcp_run() {
      if ('${method}' === 'uniform_background') {
        studio = __mcp_withLayerAlone(layer, __mcp_detectStudio);
        if (!studio.plain) {
          return { ok: false, code: 'background_not_uniform', message: 'The four corners of the layer do not share one background colour. Nothing was changed. Call again with method "auto".', suggested_next_tool: '${TOOL_NAME}' };
        }
      }

      if (layer.isBackgroundLayer) {
        try {
          var previousName = String(layer.name);
          layer.isBackgroundLayer = false;
          convertedBackground = true;
          layer = doc.activeLayer;
          if (previousName === 'Background' || layer.name === 'Background' || layer.name === 'Layer 0') {
            layer.name = 'Subject';
          }
        } catch (eBg) {
          return { ok: false, code: 'no_active_layer', message: 'Could not unlock the Background layer.', suggested_next_tool: 'photoshop_get_state' };
        }
      }

      hadMask = __mcp_hasMask();
      var darkness = null;
      if (${keepShadow}) {
        if ('${method}' === 'uniform_background') {
          warnings.push('No shadow layer was made: with method uniform_background the shadow is still part of the cutout.');
        } else if (doc.mode !== DocumentMode.RGB) {
          warnings.push('The shadow was not kept: this works in RGB documents only.');
        } else {
          try {
            __mcp_withLayerAlone(layer, function () {
              studio = __mcp_detectStudio();
              if (studio.uniform && studio.luminance >= 128) {
                darkness = __mcp_storeDarkness(doc, studio.luminance);
              } else {
                warnings.push('The shadow was not kept: this needs a plain, light, neutral background.');
              }
            });
          } catch (eDarkness) {
            warnings.push('The shadow was not kept: ' + __mcp_reason(eDarkness));
          }
        }
      }

      var used = null;
      var cutError = null;
      try {
        used = __mcp_cut();
      } catch (eCut) {
        cutError = eCut;
      }
      if (!used) {
        if (darkness) __mcp_dropChannel(doc, darkness);
        if (cutError) {
          throw new Error(__mcp_reason(cutError) + (oldMaskDeleted ? ' The previous layer mask is gone. One undo brings it back.' : ''));
        }
        return { ok: false, code: 'selection_required', message: 'Could not isolate the subject (Select Subject empty; the plain background fallback did not produce a selection).', suggested_next_tool: 'photoshop_get_preview' };
      }
      if (hadMask) {
        warnings.push('The layer already had a mask and it was replaced. One undo brings it back.');
      }

      var details = {
        feather_px: 0,
        edge_shift_px: 0,
        defringe_px: 0,
        keep_shadow: ${keepShadow},
        layer_name: layer.name,
        method: used,
        converted_background: convertedBackground
      };

      if (darkness && used !== 'remove_background' && used !== 'remove_layer_background' && used !== 'select_subject') {
        warnings.push('No shadow layer was made: Photoshop could not find the subject, so the plain background was selected and the shadow is still part of the cutout.');
        __mcp_dropChannel(doc, darkness);
        darkness = null;
      }
      if (darkness) {
        try {
          __mcp_excludeSubject(doc, darkness, ${2 + Math.max(0, -edgeShiftPx) + featherPx});
        } catch (eExclude) {
          warnings.push('The shadow was not kept: ' + __mcp_reason(eExclude));
          __mcp_dropChannel(doc, darkness);
          darkness = null;
        }
      }

      if ('${enclosedAreas}' === 'remove' && used !== 'color_range_fallback') {
        warnings.push('enclosed_areas remove had no effect: Photoshop decided about those areas. Use it with method uniform_background.');
      }
      var fillHoles = '${enclosedAreas}' === 'keep' && used !== 'uniform_background';
      if (fillHoles || ${edgeShiftPx !== 0} || ${featherPx > 0}) {
        try {
          var refined = __mcp_refineMask(doc, ${edgeShiftPx}, ${featherPx}, fillHoles);
          details.edge_shift_px = ${edgeShiftPx};
          details.feather_px = ${featherPx};
          if (fillHoles) details.holes_filled = refined.holes_filled;
        } catch (eRefine) {
          warnings.push('The edge options were not fully applied: ' + __mcp_reason(eRefine));
        }
      }

      if (${keepShadow}) {
        details.shadow = 'skipped';
        if (darkness) {
          try {
            __mcp_makeShadowLayer(doc, layer, darkness);
            details.shadow = 'created';
          } catch (eShadow) {
            warnings.push('The shadow was not kept: ' + __mcp_reason(eShadow));
          }
          __mcp_dropChannel(doc, darkness);
        }
      }

      if (${defringePx} > 0) {
        try {
          details.layer_name = __mcp_defringeCopy(doc, layer, ${defringePx}).name;
          details.defringe_px = ${defringePx};
        } catch (eDefringe) {
          warnings.push('The fringe cleanup was not applied: ' + __mcp_reason(eDefringe));
        }
      }

      if (warnings.length > 0) details.warnings = warnings;
      var labels = {
        remove_background: 'native Remove Background',
        remove_layer_background: 'Remove Layer Background',
        select_subject: 'Select Subject',
        uniform_background: 'the plain background around the subject',
        color_range_fallback: 'Color Range on the plain background'
      };
      return {
        ok: true,
        summary: 'Background removed via ' + labels[used] + ' + layer mask' + (details.feather_px > 0 ? ' (feather ' + details.feather_px + 'px)' : ''),
        undo_history_states_consumed: 1,
        next_suggested_tool: 'photoshop_get_preview',
        details: details
      };
    }

    // The mask, the copy and the shadow are all rejected on a locked layer.
    var locks = __mcp_unlock(layer);
    try {
      return __mcp_run();
    } finally {
      __mcp_relock(locks);
    }
  `;

  return executeRecipe(connection, 'Remove Background', body, heavyScriptTimeoutMs());
}
