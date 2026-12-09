import * as cheerio from 'cheerio';
import { detectCodeLanguage, highlightCode } from '@/services/articles/prismHighlight';
import type {
  ArticleViewPreprocessTaskPayload,
  ArticleViewPreprocessTaskResult,
} from '@/services/tasks/helperTaskContracts';
import {
  getYouTubeEmbedInfo,
  normalizeIframeEmbedSrc,
  promoteYouTubeMediaAnchors,
} from '@/components/common/ArticleContent/mediaEmbedUtils';
import { staticResourceService } from '@/services/system/staticResourceService';
import { sanitizeArticleStylesWithCheerio } from '@/services/articles/articleStyleSanitizer';
import { resolveYouTubeWatchUrl } from '@/utils/youtubeEmbed';

const normalizeWorkerUrl = (value: string | null | undefined, baseUrl?: string): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;

  if (!baseUrl) {
    return candidate;
  }

  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return candidate;
  }
};

const normalizeSrcset = (srcset: string, baseUrl?: string): string => srcset
  .split(',')
  .map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return '';

    const parts = trimmed.split(/\s+/);
    const resolvedUrl = normalizeWorkerUrl(parts[0], baseUrl);
    const descriptor = parts.slice(1).join(' ');
    return descriptor ? `${resolvedUrl} ${descriptor}` : (resolvedUrl || '');
  })
  .filter(Boolean)
  .join(', ');

export const preprocessArticleViewHtml = async (
  payload: ArticleViewPreprocessTaskPayload,
  signal?: AbortSignal,
): Promise<ArticleViewPreprocessTaskResult> => {
  if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
  const $ = cheerio.load(payload.html);
  const baseUrl = payload.baseUrl;

  // Phase 2: re-apply style sanitization in preprocess output so the async
  // enhancement pass cannot reintroduce theme-breaking feed styles.
  sanitizeArticleStylesWithCheerio($);

  $('meta[http-equiv]').each((_, element) => {
    const node = $(element);
    if ((node.attr('http-equiv') || '').trim().toLowerCase() === 'refresh') {
      node.remove();
    }
  });

  $('img[src]').each((_, element) => {
    const image = $(element);
    const src = image.attr('src');
    const originalSrc = image.attr('original-src');

    if (src) {
      if (originalSrc && src.includes('x-oss-process')) {
        image.attr('data-processed-src', src);
        image.attr('src', originalSrc);
      } else {
        image.attr('src', staticResourceService.cleanImageUrl(src));
      }
    }

    const normalizedSrc = normalizeWorkerUrl(image.attr('src'), baseUrl);
    if (normalizedSrc) {
      image.attr('src', normalizedSrc);
    }
  });

  $('img[srcset], source[srcset]').each((_, element) => {
    const current = $(element).attr('srcset');
    if (!current) return;
    $(element).attr('srcset', normalizeSrcset(current, baseUrl));
  });

  $('a[href], source[src], video[src], audio[src], iframe[src], embed[src], object[data], form[action]').each((_, element) => {
    const node = $(element);
    const attributeName = node.is('object') ? 'data' : (node.is('form') ? 'action' : 'src');
    const fallbackAttributeName = node.is('a') ? 'href' : attributeName;
    const current = node.attr(fallbackAttributeName);
    const normalized = normalizeWorkerUrl(current, baseUrl);
    if (normalized) {
      node.attr(fallbackAttributeName, normalized);
    }
  });

  $('video[poster]').each((_, element) => {
    const poster = $(element).attr('poster');
    const normalized = normalizeWorkerUrl(poster, baseUrl);
    if (normalized) {
      $(element).attr('poster', normalized);
    }
  });

  const highlights: Promise<void>[] = [];
  $('pre').each((_, element) => {
    const pre = $(element);
    let code = pre.children('code').first();

    if (code.length === 0) {
      const createdCode = $('<code></code>');
      createdCode.text(pre.text());
      pre.empty().append(createdCode);
      code = pre.children('code').first();
    } else {
      code.text(code.text());
    }

    const language = detectCodeLanguage(
      code.attr('class') || '',
      pre.attr('class') || '',
      code.closest('[class*="highlight-source-"], [class*="highlight-text-"]').attr('class') || '',
    );
    code.addClass('language-' + (language ?? 'none'));
    pre.addClass('language-' + (language ?? 'none'));
    if (language) {
      highlights.push(highlightCode(code.text(), language, signal).then((html) => {
        if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
        if (html !== null) code.html(html);
      }));
    }
  });

  $('ul > li, ol > li').each((_, element) => {
    const item = $(element);
    const firstTag = item.children().first().prop('tagName');
    const startsWithImage = firstTag === 'IMG' || firstTag === 'PICTURE' || firstTag === 'FIGURE';
    const includesImage = item.find('img, picture, figure').length > 0;

    if (startsWithImage || includesImage) {
      item.addClass('no-list-marker');
    } else {
      item.removeClass('no-list-marker');
    }
  });

  $('video, audio').each((_, element) => {
    $(element).removeAttr('autoplay');
  });

  $('audio').each((_, element) => {
    const audio = $(element);
    const source = audio.attr('src') || audio.find('source').first().attr('src');
    if (!source) return;

    const player = $('<feed-audio-player></feed-audio-player>');
    player.attr('src', source);

    const title = audio.attr('title') || audio.attr('aria-label');
    if (title) {
      player.attr('episode-title', title);
    }

    audio.replaceWith(player);
  });

  $('iframe').each((_, element) => {
    const iframe = $(element);
    const currentSrc = iframe.attr('src');
    if (!currentSrc) {
      if (iframe.attr('srcdoc') !== undefined) {
        iframe.remove();
      }
      return;
    }

    const normalized = normalizeIframeEmbedSrc(currentSrc, baseUrl || 'https://localhost');
    const ytEmbedInfo = normalized.normalizedSrc
      ? getYouTubeEmbedInfo(normalized.normalizedSrc, baseUrl || 'https://localhost')
      : null;

    if (ytEmbedInfo) {
      const liteYoutube = $('<lite-youtube playlabel="Play YouTube video"></lite-youtube>');
      liteYoutube.attr('videoid', ytEmbedInfo.videoId);

      const title = iframe.attr('title');
      if (title) {
        liteYoutube.attr('title', title);
        liteYoutube.attr('aria-label', title);
      } else {
        liteYoutube.attr('aria-label', 'YouTube video');
      }

      if (ytEmbedInfo.params) {
        liteYoutube.attr('params', ytEmbedInfo.params);
      }

      iframe.replaceWith(liteYoutube);
      return;
    }

    const fallbackLink = $('<p><a target="_blank" rel="noopener noreferrer">Open embedded content in browser</a></p>');
    fallbackLink.find('a').attr('href', resolveYouTubeWatchUrl(normalized.fallbackUrl || currentSrc) || normalized.fallbackUrl || currentSrc);
    iframe.replaceWith(fallbackLink);
  });

  $('figure').each((_, element) => {
    const figure = $(element);
    if (figure.find('iframe, video, lite-youtube').length === 0) {
      return;
    }

    const style = [
      figure.attr('style'),
      'margin-left:0',
      'margin-right:0',
      'width:100%',
      'max-width:none',
      'box-sizing:border-box',
    ].filter(Boolean).join(';');

    figure.attr('style', style);
  });

  promoteYouTubeMediaAnchors($);

  await Promise.all(highlights);
  if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
  return {
    html: $('body').html() || $.root().html() || payload.html,
  };
};
