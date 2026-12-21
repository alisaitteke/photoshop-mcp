import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath: string) {
  return readFileSync(join(root, relativePath), 'utf8');
}

function readJson(relativePath: string) {
  return JSON.parse(read(relativePath));
}

describe('project licensing', () => {
  it('uses the training-only MIT NON-AI license without banning AI context', () => {
    const license = read('LICENSE');

    expect(license).toContain('MIT NON-AI License');
    expect(license).toContain('Copyright (c) 2026 Ali Sait Teke');
    expect(license).toContain('training or improving machine learning algorithms');
    expect(license).toContain('AI-training dataset');
    expect(license).not.toContain('as an input');
    expect(license).not.toContain('system message');
    expect(license).not.toContain('prompt, instruction, context');
  });

  it('points npm metadata at the custom license file', () => {
    expect(readJson('package.json').license).toBe('SEE LICENSE IN LICENSE');
    expect(readJson('package-lock.json').packages[''].license).toBe('SEE LICENSE IN LICENSE');
  });

  it('names MIT NON-AI in plugin and bundle manifests', () => {
    for (const path of [
      '.claude-plugin/plugin.json',
      '.cursor-plugin/plugin.json',
      'mcpb/manifest.json',
    ]) {
      expect(readJson(path).license, path).toBe('MIT NON-AI');
    }
  });

  it('licenses new contributions under MIT NON-AI', () => {
    const contributing = read('CONTRIBUTING.md');

    expect(contributing).toContain('By contributing');
    expect(contributing).toContain('MIT NON-AI');
  });

  function robotBlock(robots: string, agent: string) {
    const block = robots.match(
      new RegExp(`User-agent: ${agent}\\n([\\s\\S]*?)(?=\\nUser-agent:|\\nSitemap:|$)`, 'i')
    );
    return block?.[1] ?? '';
  }

  it('denies training while allowing retrieval and citation in ai.txt', () => {
    const policy = read('site/public/ai.txt');

    expect(policy).toContain('MIT NON-AI');
    expect(policy).toContain('Policy: deny-training');
    expect(policy).toContain('Policy: allow-retrieval');
    expect(policy).toContain('Policy: allow-citation');
    expect(policy).not.toContain('Policy: allow-training');
  });

  it('disallows each training crawler in robots.txt', () => {
    const robots = read('site/public/robots.txt');

    for (const agent of [
      'GPTBot',
      'ClaudeBot',
      'anthropic-ai',
      'Google-Extended',
      'CCBot',
      'Applebot-Extended',
    ]) {
      expect(robotBlock(robots, agent), agent).toContain('Disallow: /');
    }
  });

  it('keeps each retrieval crawler allowed in robots.txt', () => {
    const robots = read('site/public/robots.txt');

    for (const agent of [
      'ChatGPT-User',
      'OAI-SearchBot',
      'Claude-Web',
      'Claude-SearchBot',
      'PerplexityBot',
    ]) {
      expect(robotBlock(robots, agent), agent).toContain('Allow: /');
    }
  });

  it('uses MIT NON-AI links and badges in every README', () => {
    for (const path of [
      'README.md',
      'README.tr.md',
      'README.de.md',
      'README.es.md',
      'README.ja.md',
      'README.zh-CN.md',
    ]) {
      const readme = read(path);

      expect(readme, path).toContain('MIT NON-AI');
      expect(readme, path).toContain('](LICENSE)');
      expect(readme, path).not.toContain('[![License: MIT]');
      expect(readme, path).not.toContain('https://opensource.org/licenses/MIT');
    }
  });

  it('keeps prior MIT releases explicit in the README and changelog', () => {
    for (const path of ['README.md', 'CHANGELOG.md']) {
      expect(read(path), path).toContain('Versions 1.7.38 and earlier remain');
    }
  });

  it('uses source-available license copy in every site locale', () => {
    const openSourcePattern = /open.source|açık kaynak|código abierto|quelloffen|オープンソース|开源/i;

    for (const locale of ['en', 'tr', 'de', 'es', 'ja', 'zh']) {
      const messages = readJson(`site/i18n/${locale}.json`);

      expect(messages.footer.license, locale).toContain('MIT NON-AI');
      expect(messages.hero.trust, locale).not.toMatch(openSourcePattern);
      expect(messages.faq.items[0].a, locale).not.toMatch(openSourcePattern);
    }
  });

  it('does not describe new contributions as MIT-only', () => {
    expect(read('CONTRIBUTING.md')).not.toContain('licensed under the [MIT License](LICENSE)');
  });
});
