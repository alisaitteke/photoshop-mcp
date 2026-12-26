import { isUxpBridgeReachable } from './uxp-bridge-client.js';

export interface ParsedPhotoshopVersion {
  major: number;
  minor: number;
  year?: number;
  raw: string;
}

export interface PhotoshopCapabilities {
  version: string;
  /** False when the version could not be read; features are then left enabled. */
  version_known: boolean;
  features: {
    select_subject_v2: boolean;
    generative_fill: boolean;
    generative_remove: boolean;
    generative_expand: boolean;
    generative_upscale: boolean;
    sky_replacement_native: boolean;
    neural_filters: boolean;
    uxp_bridge_reachable: boolean;
    execute_as_modal_timeout: boolean;
    uxp_plugin_api: boolean;
  };
}

/** Photoshop 2026 is version 27, 2025 is 26, and so on. */
const RELEASE_YEAR_OFFSET = 1999;

export function parsePhotoshopVersion(version: string): ParsedPhotoshopVersion {
  // Before the numeric branch, which would read "2020" as major 2020.
  const yearMatch = version.match(/(?<![\d.])20\d{2}(?!\d)/);
  if (yearMatch) {
    const year = parseInt(yearMatch[0], 10);
    return { major: year - RELEASE_YEAR_OFFSET, minor: 0, year, raw: version };
  }

  const numeric = version.match(/(\d+)\.?(\d*)/);
  if (numeric) {
    return {
      major: parseInt(numeric[1], 10),
      minor: numeric[2] ? parseInt(numeric[2], 10) : 0,
      raw: version,
    };
  }

  return { major: 0, minor: 0, raw: version };
}

/**
 * Version-derived feature flags. An unknown version enables them all: the
 * scripts report a missing feature themselves, while a wrong "unsupported"
 * would block a Photoshop that has it.
 */
export function getPhotoshopCapabilities(version: string): PhotoshopCapabilities {
  const { major, minor, year } = parsePhotoshopVersion(version);
  const versionKnown = major > 0;
  const since = (required: number) => !versionKnown || major >= required;

  const generativeFill = since(25);
  // UXP needs 23.5; a bare "2022" does not say which 23.x it is.
  const uxpPluginApi = since(24) || (major === 23 && (year !== undefined || minor >= 5));

  return {
    version,
    version_known: versionKnown,
    features: {
      select_subject_v2: since(23),
      generative_fill: generativeFill,
      generative_remove: generativeFill,
      generative_expand: generativeFill,
      generative_upscale: since(27),
      sky_replacement_native: generativeFill,
      neural_filters: false,
      uxp_bridge_reachable: false,
      execute_as_modal_timeout: generativeFill,
      uxp_plugin_api: uxpPluginApi,
    },
  };
}

/**
 * Merge runtime UXP bridge reachability into version-derived capabilities.
 * `uxp_bridge_reachable` is true only when the companion plugin is actively
 * polling the bridge (not merely that the bridge HTTP server is listening),
 * so `neural_filters` reflects a plugin that can actually pick up commands.
 */
export async function resolvePhotoshopCapabilities(
  version: string
): Promise<PhotoshopCapabilities> {
  const base = getPhotoshopCapabilities(version);
  const bridgeUp = await isUxpBridgeReachable();
  return {
    ...base,
    features: {
      ...base.features,
      uxp_bridge_reachable: bridgeUp,
      neural_filters: bridgeUp && base.features.uxp_plugin_api,
    },
  };
}
