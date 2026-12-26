import { describe, expect, it } from 'vitest';
import { getPhotoshopCapabilities, parsePhotoshopVersion } from '../src/platform/capabilities.js';

describe('parsePhotoshopVersion', () => {
  it.each([
    ['2020', 21],
    ['2024', 25],
    ['2025', 26],
    ['2026', 27],
    ['CC 2019', 20],
  ])('maps release year %s to major %i', (version, major) => {
    expect(parsePhotoshopVersion(version).major).toBe(major);
  });

  it('reads dotted versions as they are', () => {
    expect(parsePhotoshopVersion('27.9.1')).toMatchObject({ major: 27, minor: 9 });
    expect(parsePhotoshopVersion('26.0.2024')).toMatchObject({ major: 26, minor: 0 });
  });

  it('reports major 0 when there is no version', () => {
    expect(parsePhotoshopVersion('Unknown').major).toBe(0);
  });
});

describe('getPhotoshopCapabilities', () => {
  it('does not enable newer features for year-only "2020"', () => {
    const { features } = getPhotoshopCapabilities('2020');
    expect(features.select_subject_v2).toBe(false);
    expect(features.generative_fill).toBe(false);
    expect(features.generative_upscale).toBe(false);
    expect(features.uxp_plugin_api).toBe(false);
  });

  it('answers the same for a release year and its version number', () => {
    for (const [year, version] of [
      ['2020', '21.2'],
      ['2023', '24.7'],
      ['2024', '25.0'],
      ['2025', '26.0'],
      ['2026', '27.0'],
    ]) {
      expect(getPhotoshopCapabilities(year).features).toEqual(
        getPhotoshopCapabilities(version).features
      );
    }
  });

  it('gates UXP on 23.5, and accepts year-only 2022', () => {
    expect(getPhotoshopCapabilities('23.4').features.uxp_plugin_api).toBe(false);
    expect(getPhotoshopCapabilities('23.5').features.uxp_plugin_api).toBe(true);
    expect(getPhotoshopCapabilities('2022').features.uxp_plugin_api).toBe(true);
  });

  it('does not block features when the version is unknown', () => {
    const caps = getPhotoshopCapabilities('Unknown');
    expect(caps.version_known).toBe(false);
    expect(caps.features.generative_fill).toBe(true);
    expect(caps.features.generative_upscale).toBe(true);
    expect(caps.features.uxp_plugin_api).toBe(true);
    // Reported from the bridge itself, never assumed.
    expect(caps.features.neural_filters).toBe(false);
    expect(getPhotoshopCapabilities('27.0').version_known).toBe(true);
  });
});
