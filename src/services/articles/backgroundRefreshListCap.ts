import type { Article } from '@/types/article';
import { mergeUniqueArticlesByHash } from './mergeUniqueArticlesByHash';

/**
 * Background refresh while the window is hidden (Yomi Reader kept running after its
 * window closed) must not grow the visible list for days:
 * - hidden and scrolled to the top → keep just the first page;
 * - hidden and scrolled down → keep the current length (newest win, the
 *   oldest tail drops) so the reading position mostly survives;
 * - visible → keep the contiguous loaded tail after a verified top-page merge.
 */
export interface BackgroundRefreshCapInput {
  hidden: boolean;
  atTop: boolean;
  previousLength: number;
  pageSize: number;
}

/** Rows to ask the database for. */
export function backgroundRefreshQueryCount(input: BackgroundRefreshCapInput): number {
  if (input.hidden && input.atTop) {
    return input.pageSize;
  }
  return Math.min(fullBackgroundRefreshQueryCount(input), input.pageSize * 2);
}

export function fullBackgroundRefreshQueryCount(input: BackgroundRefreshCapInput): number {
  return Math.max(input.pageSize, input.previousLength);
}

/** The shared rows must still form the same prefix before reusing the tail. */
export function canMergeBackgroundRefreshPage(
  fresh: Article[],
  loaded: Article[],
  loadedHashes: ReadonlySet<string>,
  total: number,
  previousTotal?: number,
): boolean {
  let overlap = 0;
  for (const row of fresh) {
    if (!loadedHashes.has(row.hash)) {
      continue;
    }
    const previous = loaded[overlap];
    if (previous?.hash !== row.hash || previous.listSortDate !== row.listSortDate) {
      return false;
    }
    overlap += 1;
  }
  return overlap > 0 && (previousTotal === undefined || total === previousTotal + fresh.length - overlap);
}

export interface CappedBackgroundList {
  list: Article[];
  pageWasFull: boolean;
}

export function capBackgroundRefreshList(
  fresh: Article[],
  loaded: Article[],
  input: BackgroundRefreshCapInput,
): CappedBackgroundList {
  const merged = mergeUniqueArticlesByHash(fresh, loaded);
  if (!input.hidden) {
    return {
      list: merged,
      pageWasFull: merged.length >= Math.max(input.pageSize, input.previousLength),
    };
  }
  const maxLength = input.atTop
    ? input.pageSize
    : Math.max(input.pageSize, input.previousLength);
  const list = merged.length > maxLength ? merged.slice(0, maxLength) : merged;
  return { list, pageWasFull: list.length >= maxLength };
}

export const isDocumentHidden = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';
