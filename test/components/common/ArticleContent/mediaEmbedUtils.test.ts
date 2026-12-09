import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  convertYouTubeIframesInContainer,
  repairNonImageMediaImages,
  promoteYouTubeMediaAnchors,
} from '@/components/common/ArticleContent/mediaEmbedUtils';
import { preprocessArticleViewHtml } from '@/services/articles/articleViewPreprocessTask';
import * as cheerio from 'cheerio';

const fixtureDir = dirname(fileURLToPath(import.meta.url));

function loadFixture(name: string): string {
  return readFileSync(join(fixtureDir, '../../../fixtures', name), 'utf8');
}

const CHIPS_BASE_URL = 'https://chipsandcheese.com/p/an-interview-with-intels-kira-boyko';

describe('convertYouTubeIframesInContainer', () => {
  it('converts substack youtube-nocookie iframes to lite-youtube in live DOM', () => {
    document.body.innerHTML = loadFixture('chipsAndCheeseYouTubeEmbed.html');

    const converted = convertYouTubeIframesInContainer(document.body, CHIPS_BASE_URL);

    expect(converted).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('_6wmFnY9NZ4');
  });

  it('converts first-paint deferred youtube iframes via data-pending-src', () => {
    document.body.innerHTML = '<iframe data-pending-src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>';

    const converted = convertYouTubeIframesInContainer(document.body, CHIPS_BASE_URL);

    expect(converted).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('dQw4w9WgXcQ');
  });

  it('replaces non-youtube iframes with a manual fallback link', () => {
    document.body.innerHTML = '<iframe src="https://datawrapper.dwcdn.net/wxXLO/1/"></iframe><iframe src="https://player.vimeo.com/video/12345"></iframe>';

    const converted = convertYouTubeIframesInContainer(document.body, CHIPS_BASE_URL);

    expect(converted).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
    const links = Array.from(document.querySelectorAll('a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://datawrapper.dwcdn.net/wxXLO/1/',
      'https://player.vimeo.com/video/12345',
    ]);
    links.forEach((link) => {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    });
  });

  it('removes srcdoc-only iframes', () => {
    document.body.innerHTML = '<iframe srcdoc="<p>injected</p>"></iframe>';

    const converted = convertYouTubeIframesInContainer(document.body, CHIPS_BASE_URL);

    expect(converted).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
  });
});

describe('promoteYouTubeMediaAnchors', () => {
  it('leaves regular youtube text links alone', () => {
    const $ = cheerio.load('<a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">Watch on YouTube</a>');
    promoteYouTubeMediaAnchors($);

    expect($('a').length).toBe(1);
    expect($('lite-youtube').length).toBe(0);
  });
});

describe('preprocessArticleViewHtml YouTube media anchors', () => {
  const parseHtml = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

  it('converts chipsandcheese substack youtube iframe markup to lite-youtube', async () => {
    const result = await preprocessArticleViewHtml({
      html: loadFixture('chipsAndCheeseYouTubeEmbed.html'),
      baseUrl: CHIPS_BASE_URL,
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('iframe')).toBeNull();
    expect(doc.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('_6wmFnY9NZ4');
  });

  it('converts youtube iframe embeds to lite-youtube', async () => {
    const result = await preprocessArticleViewHtml({
      html: '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>',
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('dQw4w9WgXcQ');
    expect(doc.querySelector('iframe')).toBeNull();
  });

  it('unwraps lite-youtube from surrounding youtube watch links', async () => {
    const result = await preprocessArticleViewHtml({
      html: `
        <a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">
          <lite-youtube videoid="dQw4w9WgXcQ" playlabel="Play YouTube video"></lite-youtube>
        </a>
      `,
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('a')).toBeNull();
    expect(doc.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('dQw4w9WgXcQ');
  });

  it('promotes youtube thumbnail links to lite-youtube', async () => {
    const result = await preprocessArticleViewHtml({
      html: `
        <a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">
          <img src="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" alt="Video">
        </a>
      `,
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('a')).toBeNull();
    expect(doc.querySelector('lite-youtube')?.getAttribute('videoid')).toBe('dQw4w9WgXcQ');
    expect(doc.querySelector('img')).toBeNull();
  });

  it('replaces non-youtube iframes with a manual fallback link', async () => {
    const result = await preprocessArticleViewHtml({
      html: '<iframe src="https://datawrapper.dwcdn.net/wxXLO/1/"></iframe><iframe src="https://player.vimeo.com/video/12345"></iframe>',
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('iframe')).toBeNull();
    const links = Array.from(doc.querySelectorAll('a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://datawrapper.dwcdn.net/wxXLO/1/',
      'https://player.vimeo.com/video/12345',
    ]);
  });

  it('removes srcdoc-only iframes', async () => {
    const result = await preprocessArticleViewHtml({
      html: '<iframe srcdoc="<p>injected</p>"></iframe>',
    });
    const doc = parseHtml(result.html);

    expect(doc.querySelector('iframe')).toBeNull();
  });
});

it('loads the requested Prism grammar and leaves unknown code blocks as text', async () => {
  const { html } = await preprocessArticleViewHtml({
    html: '<pre><code class="language-json">{"active": true}</code></pre>'
      + '<pre><code class="language-unknown">&lt;tag&gt;</code></pre>',
  });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  expect(doc.querySelector('.language-json .token.boolean')?.textContent).toBe('true');
  expect(doc.querySelector('code.language-none')?.textContent).toBe('<tag>');
  expect(doc.querySelector('code.language-none .token')).toBeNull();
});

describe('repairNonImageMediaImages', () => {
  it('drops an audio lead image with its emptied figure', async () => {
    const container = document.createElement('div');
    container.innerHTML = '<figure class="article-lead-image"><img src="https://api.substack.com/feed/podcast/1/ep.mp3" alt=""></figure><p>Body</p>';
    repairNonImageMediaImages(container);
    expect(container.innerHTML).toBe('<p>Body</p>');
  });

  it('turns a video lead image into an inline video player', async () => {
    const container = document.createElement('div');
    container.innerHTML = '<figure class="article-lead-image"><img src="https://media.wired.com/clips/a/Lead.mp4" alt=""></figure>';
    repairNonImageMediaImages(container);
    const video = container.querySelector('figure > video');
    expect(video?.getAttribute('src')).toBe('https://media.wired.com/clips/a/Lead.mp4');
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(container.querySelector('img')).toBeNull();
  });

  it('leaves real images alone', async () => {
    const container = document.createElement('div');
    container.innerHTML = '<p><img src="https://x.com/a.jpg"></p>';
    repairNonImageMediaImages(container);
    expect(container.querySelector('img')).not.toBeNull();
  });
});
