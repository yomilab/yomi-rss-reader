import { XMLParser } from 'fast-xml-parser';
import {
  LEGACY_OPML_STATION_NAME_ATTRIBUTE,
  OPML_STATION_NAME_ATTRIBUTE,
  readOpmlOutlineEmoji,
} from '@/services/feeds/opmlAttributes';
import {
  deriveOpmlDefaultStationName,
  isFlatOpmlRoot,
  normalizeStationName,
  resolveOutlineStationName,
} from '@/services/feeds/opmlStationResolution';
import type { OpmlParseTaskPayload, OpmlParseTaskResult, ParsedOpmlEntry } from '../helperTaskContracts';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  trimValues: true,
});

const toArray = <T>(value: T | T[] | undefined): T[] => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

interface OpmlOutlineNode {
  text?: string;
  title?: string;
  xmlUrl?: string;
  outline?: OpmlOutlineNode | OpmlOutlineNode[];
}

const getOutlineLabel = (outline: OpmlOutlineNode): string => {
  return (outline.title || outline.text || '').trim();
};

const getOutlineStationName = (outline: OpmlOutlineNode): string | undefined => {
  const attributes = outline as Record<string, string | undefined>;
  return attributes[OPML_STATION_NAME_ATTRIBUTE] || attributes[LEGACY_OPML_STATION_NAME_ATTRIBUTE];
};

export const parseOpmlTask = (payload: OpmlParseTaskPayload): OpmlParseTaskResult => {
  const opmlText = payload.opmlText.trim();
  if (!opmlText) {
    throw new Error('OPML file is empty.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parser.parse(opmlText) as Record<string, unknown>;
  } catch {
    throw new Error('Invalid OPML file.');
  }

  const opmlRoot = (parsed.opml || parsed) as Record<string, unknown>;
  const body = opmlRoot.body as Record<string, unknown> | undefined;

  if (!body) {
    throw new Error('Invalid OPML file: missing body section.');
  }

  const rootOutlines = toArray(body.outline as OpmlOutlineNode | OpmlOutlineNode[] | undefined);
  const rootOutlineHasXmlUrl = rootOutlines.map((outline) => Boolean(outline.xmlUrl?.trim()));
  const head = opmlRoot.head as Record<string, unknown> | undefined;
  const opmlHeadTitle = typeof head?.title === 'string' ? head.title : undefined;
  const flatImportStation = isFlatOpmlRoot(rootOutlineHasXmlUrl)
    ? (
      normalizeStationName(payload.defaultStationName)
      ?? deriveOpmlDefaultStationName({
        fileName: payload.fileName,
        url: payload.url,
        opmlHeadTitle,
      })
    )
    : undefined;
  const entries: ParsedOpmlEntry[] = [];

  const walkOutline = (
    outline: OpmlOutlineNode,
    topStation: string | undefined,
    topStationEmoji: string | undefined,
    depth: number,
    rootOutlineIndex: number,
  ) => {
    const label = getOutlineLabel(outline);
    const xmlUrl = outline.xmlUrl?.trim();
    const stationName = resolveOutlineStationName({
      depth,
      hasXmlUrl: Boolean(xmlUrl),
      label,
      explicitStationName: getOutlineStationName(outline),
      inheritedStation: topStation,
      flatImportStation,
    });
    const stationEmoji = depth === 0
      ? readOpmlOutlineEmoji(outline as Record<string, string | undefined>)
      : topStationEmoji;

    if (xmlUrl) {
      entries.push({
        url: xmlUrl,
        title: label || undefined,
        station: stationName,
        emoji: readOpmlOutlineEmoji(outline as Record<string, string | undefined>),
        stationEmoji,
        rootOutlineIndex,
      });
    }

    const childOutlines = toArray(outline.outline);
    for (const child of childOutlines) {
      walkOutline(child, stationName, stationEmoji, depth + 1, rootOutlineIndex);
    }
  };

  rootOutlines.forEach((outline, rootOutlineIndex) => {
    walkOutline(outline, undefined, undefined, 0, rootOutlineIndex);
  });

  return { entries };
};
