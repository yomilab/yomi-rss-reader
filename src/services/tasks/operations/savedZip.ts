import JSZip from 'jszip';
import TurndownService from 'turndown';
import { filenameService } from '@/services/text/filenameService';
import { recordRobustnessEvent } from '@/services/diagnostics/robustnessMetrics';
import { parsePocketCsv } from './savedCsv';
import type {
  SavedArticlesExportTaskPayload, SavedArticlesExportTaskResult,
  SavedArticlesImportTaskPayload, SavedArticlesImportTaskResult,
} from '../helperTaskContracts';

const formatYamlDoubleQuoted = (value: string): string => {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return `"${escaped}"`;
};

const normalizeHeadingForCompare = (value: string): string => {
  let text = value.trim();
  const linkMatch = /^\[([^\]]+)\]\([^)]+\)$/.exec(text);
  if (linkMatch) {
    text = linkMatch[1];
  }
  return text
    .replace(/^[*_`]+|[*_`]+$/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
};

const stripDuplicateLeadingTitleHeading = (markdownBody: string, title: string): string => {
  const normalizedTitle = normalizeHeadingForCompare(title);
  if (!normalizedTitle) return markdownBody;

  const trimmed = markdownBody.replace(/^[\uFEFF\s]+/, '');
  const lines = trimmed.split('\n');
  if (lines.length === 0) return markdownBody;

  const firstClean = lines[0].replace(/\r$/, '').trim();
  if (firstClean.startsWith('# ')) {
    const headingText = firstClean.slice(2).replace(/#+$/, '').trim();
    if (normalizeHeadingForCompare(headingText) === normalizedTitle) {
      return lines.slice(1).join('\n').replace(/^[\r\n]+/, '');
    }
  }

  if (lines.length >= 2) {
    const secondClean = lines[1].replace(/\r$/, '').trim();
    if (
      secondClean.length >= 3
      && /^=+$/.test(secondClean)
      && normalizeHeadingForCompare(firstClean) === normalizedTitle
    ) {
      return lines.slice(2).join('\n').replace(/^[\r\n]+/, '');
    }
  }

  return markdownBody;
};

/**
 * Extracts the article body from either the current YAML-frontmatter export
 * (`---\ntitle: ...\n---\n\n<body>`) or legacy `# Title\nSource: ...\n\n---\n\n<body>`
 * archives without truncating horizontal rules (`---`) inside the body.
 */
export const extractSavedMarkdownBody = (mdText: string): string | undefined => {
  const normalized = mdText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (normalized.startsWith('---\n')) {
    const closingMatch = /\n(?:---|\.\.\.)(?:\n|$)/.exec(normalized.slice(3));
    if (closingMatch) {
      const bodyStart = 3 + closingMatch.index + closingMatch[0].length;
      return normalized.slice(bodyStart).trim();
    }
  }

  const parts = normalized.split('---\n\n');
  if (parts.length > 1) {
    return parts.slice(1).join('---\n\n').trim();
  }
  return undefined;
};

export const exportSavedArticlesTask = async (
  payload: SavedArticlesExportTaskPayload,
): Promise<SavedArticlesExportTaskResult> => {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  });
  const zip = new JSZip();
  let csvContent = 'title,url,time_added,tags,status\n';
  const articlesFolder = zip.folder('articles');

  for (const article of payload.articles) {
    const timeAdded = Math.floor(
      new Date(article.savedDate || article.fetchedDate || Date.now()).getTime() / 1000,
    );
    const safeTitle = filenameService.normalizeTitle(article.title || 'Untitled');
    const escapedTitle = safeTitle.replace(/"/g, '""');
    csvContent += `"${escapedTitle}","${article.link || ''}",${timeAdded},,"unread"\n`;

    const content = article.content || article.description || '';
    let markdownBody = '';
    try {
      markdownBody = content ? turndown.turndown(content) : '';
    } catch {
      markdownBody = content;
    }
    markdownBody = stripDuplicateLeadingTitleHeading(markdownBody, safeTitle).replace(/^\n+|\n+$/g, '');

    const frontmatterLines = [
      '---',
      `title: ${formatYamlDoubleQuoted(safeTitle)}`,
      `source: ${formatYamlDoubleQuoted((article.link || '').trim() || 'unknown')}`,
    ];
    if (article.author?.trim()) {
      frontmatterLines.push(`author: ${formatYamlDoubleQuoted(article.author.trim())}`);
    }
    if (article.feedTitle?.trim()) {
      frontmatterLines.push(`feed: ${formatYamlDoubleQuoted(article.feedTitle.trim())}`);
    }
    if (article.publishedDate?.trim()) {
      frontmatterLines.push(`published: ${formatYamlDoubleQuoted(article.publishedDate.trim())}`);
    }
    if (article.savedDate?.trim()) {
      frontmatterLines.push(`saved: ${formatYamlDoubleQuoted(article.savedDate.trim())}`);
    }
    frontmatterLines.push('---');

    const frontmatter = frontmatterLines.join('\n');
    const markdown = markdownBody ? `${frontmatter}\n\n${markdownBody}\n` : `${frontmatter}\n`;
    const fileName = `${filenameService.sanitizeFilename(safeTitle)}.md`;
    articlesFolder?.file(fileName, markdown);
  }

  zip.file('pocket.csv', csvContent);
  const zipBuffer = await zip.generateAsync({ type: 'uint8array' });
  return { zipArrayBuffer: zipBuffer };
};

// Mirrors src-tauri/src/saved/export_format.rs (normalize_title, sanitize_filename,
// create_saved_article_markdown_file_name) so the importer resolves the same
// `articles/<name>.md` the desktop exporter wrote. Rust measures `len()` in UTF-8
// bytes but truncates by chars, and `is_control()` covers C0 and C1 controls.
const RUST_EXPORT_DEFAULT_TITLE = 'Untitled';
const RUST_EXPORT_MAX_TITLE_LENGTH = 180;
const RUST_EXPORT_MAX_FILENAME_LENGTH = 180;
const RUST_EXPORT_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).length;
const takeChars = (value: string, count: number): string => Array.from(value).slice(0, count).join('');

const rustNormalizeTitle = (title: string): string => {
  const collapsed = title.trim().split(/\s+/).filter(Boolean).join(' ');
  if (utf8ByteLength(collapsed) <= RUST_EXPORT_MAX_TITLE_LENGTH) {
    return collapsed;
  }

  return `${takeChars(collapsed, RUST_EXPORT_MAX_TITLE_LENGTH - 3).trimEnd()}...`;
};

const rustSanitizeFilename = (name: string): string => {
  let sanitized = rustNormalizeTitle(name).replace(/[<>:"/\\|?*]/g, '_');
  sanitized = sanitized.replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
  sanitized = sanitized.trim().replace(/\.+$/, '');

  if (RUST_EXPORT_RESERVED_NAMES.has(sanitized.toUpperCase())) {
    sanitized = `${sanitized}_file`;
  }

  if (utf8ByteLength(sanitized) > RUST_EXPORT_MAX_FILENAME_LENGTH) {
    sanitized = takeChars(sanitized, RUST_EXPORT_MAX_FILENAME_LENGTH).trimEnd().replace(/\.+$/, '');
  }

  return sanitized.length > 0 ? sanitized : RUST_EXPORT_DEFAULT_TITLE.toLowerCase();
};

/** Exporter: `base.md`, then `base-2.md`, `base-3.md`, … in export (= CSV row) order. */
const nextExportedMarkdownFileName = (title: string, usedNames: Map<string, number>): string => {
  // CSV titles are already `normalize_title` output; the exporter derives the base
  // from that same string.
  const baseName = rustSanitizeFilename(title);
  const count = (usedNames.get(baseName) ?? 0) + 1;
  usedNames.set(baseName, count);
  return count === 1 ? `${baseName}.md` : `${baseName}-${count}.md`;
};

export const importSavedArticlesTask = async (
  payload: SavedArticlesImportTaskPayload,
): Promise<SavedArticlesImportTaskResult> => {
  const zip = await JSZip.loadAsync(payload.zipArrayBuffer);
  const csvFile = zip.file('pocket.csv');

  if (!csvFile) {
    throw new Error('Missing pocket.csv in ZIP');
  }

  const csvText = await csvFile.async('text');
  const articles = parsePocketCsv(csvText);
  const articlesFolder = zip.folder('articles');

  if (articlesFolder) {
    let matched = 0;
    let legacyFallback = 0;
    let missing = 0;
    const usedNames = new Map<string, number>();
    for (const article of articles) {
      // Rows are walked in CSV order, which is the order the exporter wrote the
      // .md files, so duplicate titles resolve to their own `-N` file. Fall back
      // to the legacy renderer-export name for older archives.
      const fileName = nextExportedMarkdownFileName(article.title, usedNames);
      const exporterFile = articlesFolder.file(fileName);
      const mdFile = exporterFile
        ?? articlesFolder.file(`${filenameService.sanitizeFilename(article.title)}.md`);
      if (!mdFile) {
        missing += 1;
        continue;
      }
      if (exporterFile) {
        matched += 1;
      } else {
        legacyFallback += 1;
      }

      const mdText = await mdFile.async('text');
      const extractedBody = extractSavedMarkdownBody(mdText);
      if (extractedBody !== undefined) {
        article.content = extractedBody;
      }
    }

    // Helper tasks run in the renderer (InProcessExecutionBackend), so these
    // land in the same session counters as the rest of the import.
    recordRobustnessEvent('savedZip.markdownMatched', matched);
    recordRobustnessEvent('savedZip.markdownLegacyFallback', legacyFallback);
    recordRobustnessEvent('savedZip.markdownMissing', missing);
  }

  return { articles };
};
