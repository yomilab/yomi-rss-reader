import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@/services/settings/types';
import { FontStack } from '@/services/settings/fontFamilies';

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8');

const baseCss = read('src/styles/base.css');
const cjkFontsCss = read('src/styles/cjk-fonts.css');
const themeCss = read('src/styles/theme.css');
const articleListCss = read('src/components/MainArea/ArticleList.css');
const articleViewCss = read('src/components/MainArea/ArticleView.css');
const sidebarWidgetsCss = read('src/components/Sidebar/SidebarWidgets.css');
const iconsSource = read('src/components/common/Icons.tsx');
const articleContentSource = read('src/components/common/ArticleContent/ArticleContentElement.ts');

describe('reader typography and bilingual CJK grammar', () => {
  it('uses native macOS font smoothing instead of antialiased CJK stroke thinning', () => {
    expect(baseCss).toContain('-webkit-font-smoothing: auto;');
    expect(baseCss).not.toContain('-webkit-font-smoothing: antialiased;');
    expect(articleContentSource).toContain('-webkit-font-smoothing: auto;');
    expect(articleContentSource).not.toContain('-webkit-font-smoothing: antialiased;');
  });

  it('defines dedicated unicode-range CJK faces and wires them into default stacks', () => {
    expect(cjkFontsCss).toContain("font-family: 'Yomi CJK Sans';");
    expect(cjkFontsCss).toContain("local('Hiragino Sans GB W6')");
    expect(cjkFontsCss).toContain("font-family: 'Yomi CJK Serif';");
    expect(FontStack.CJK_SYSTEM_DEFAULT).toContain("'Yomi CJK Sans'");
    expect(FontStack.READER_CHARTER).toContain("'Yomi CJK Serif'");
    expect(themeCss).toContain("--font-family-article-no-ascii: 'Yomi CJK Sans'");
  });

  it('keeps the default reading column at 720px and sets built-in body weight to 400 consistently', () => {
    expect(DEFAULT_SETTINGS.readingLayout.maxWidth).toBe(720);
    expect(DEFAULT_SETTINGS.readingLayout.fontWeight).toBe(400);
    expect(themeCss).toContain('--max-article-content-width: 720px;');
    expect(themeCss).toContain('--article-content-font-weight: 400;');
  });

  it('never squashes stroke-based UI icons with a global 0.5px .icon svg override or h.01 dot hacks', () => {
    expect(sidebarWidgetsCss).not.toMatch(/\.icon\s+svg\s*\{[^}]*stroke-width\s*:\s*0?\.\d+/);
    expect(iconsSource).not.toContain('h.01');
  });

  it('keeps Article View title, prose, links, blockquotes, and code blocks aligned with editorial rules', () => {
    expect(articleViewCss).toMatch(/\.article-view-title \{[^}]*line-height: 1\.25;/);
    expect(articleViewCss).toMatch(/\.article-view-title \{[^}]*text-wrap: pretty;/);
    expect(articleViewCss).toMatch(/\.article-view-title \.article-text-non-ascii \{\s*letter-spacing: 0;/);
    expect(articleViewCss).toMatch(/\.article-view-source-feed-title \{[^}]*letter-spacing: 0\.06em;/);

    expect(articleContentSource).toContain('text-wrap: pretty;');
    expect(articleContentSource).toContain('line-break: strict;');
    expect(articleContentSource).toContain('hanging-punctuation: allow-end;');
    expect(articleContentSource).toContain('text-autospace: normal;');
    expect(articleContentSource).toContain('text-autospace: no-autospace;');
    expect(articleContentSource).toContain('text-decoration-color: color-mix(in srgb, var(--ac-accent-color) 35%, transparent);');
    expect(articleContentSource).toMatch(/\.article-content-container blockquote \.article-text-non-ascii \{\s*font-style: normal;/);
    expect(articleContentSource).toMatch(/\.article-content-container pre \{[^}]*padding: 16px 18px;/);
  });

  it('enforces the 11px micro-type floor, tabular dates, and clear title-vs-excerpt separation in Article List', () => {
    expect(articleListCss).toMatch(/\.article-list-item-source-text \{[^}]*font-size: 11px;/);
    expect(articleListCss).toMatch(/\.article-list-item-date \{[^}]*font-size: 11px;/);
    expect(articleListCss).toMatch(/\.article-list-item-date \{[^}]*font-variant-numeric: tabular-nums;/);
    expect(articleListCss).not.toMatch(/\.article-list-item-(?:source-text|date) \{[^}]*font-size: 10px;/);
    expect(articleListCss).toMatch(/\.article-list-item-title \{[^}]*line-height: 1\.38;/);
    expect(articleListCss).toMatch(/\.article-list-item-description \{[^}]*font-size: 13\.5px;[^}]*font-weight: 400;[^}]*line-height: 1\.52;/);
    // Keep row gap coupled with ARTICLE_LIST_ROW_GAP_PX = 2.
    expect(articleListCss).toMatch(/\.article-list-item \{[^}]*margin-bottom: 2px;/);
  });
});
