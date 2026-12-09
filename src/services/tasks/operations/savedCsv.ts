import type { SavedArticlesImportTaskResult } from '../helperTaskContracts';

type ImportedSavedArticle = SavedArticlesImportTaskResult['articles'][number];

export const parseGenericCsvForUrls = (csvText: string): string[] => {
  const [headerRow = [], ...rows] = parseCsvRecords(csvText);
  const urlIndex = headerRow.findIndex((header) => header.trim().toLowerCase().includes('url'));

  if (urlIndex === -1) {
    throw new Error("CSV must have a 'url' column");
  }

  const urls: string[] = [];
  for (const record of rows) {
    const url = record[urlIndex]?.trim();
    if (url) {
      urls.push(url);
    }
  }
  return urls;
};

/**
 * RFC 4180 CSV records: quoted fields may contain commas, CR/LF and doubled
 * quotes (`""`). Unquoted fields are taken verbatim; CRLF and LF both end a
 * record. Single pass, no regex backtracking.
 */
export const parseCsvRecords = (csvText: string): string[][] => {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  const text = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;

  const endField = () => {
    record.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };

  while (index < text.length) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
      } else {
        field += char;
      }
      index += 1;
      continue;
    }

    if (char === '"' && field.trim().length === 0) {
      // Tolerate whitespace before an opening quote (`a, "b"`).
      field = '';
      inQuotes = true;
    } else if (char === ',') {
      endField();
    } else if (char === '\n' || char === '\r') {
      endRecord();
      if (char === '\r' && text[index + 1] === '\n') {
        index += 1;
      }
    } else {
      field += char;
    }
    index += 1;
  }

  if (field.length > 0 || record.length > 0) {
    endRecord();
  }
  return records;
};

const isBlankCsvRecord = (record: string[]): boolean => (
  record.every((value) => value.trim().length === 0)
);

export const parsePocketCsv = (csvText: string): ImportedSavedArticle[] => {
  const [header, ...rows] = parseCsvRecords(csvText);
  const results: ImportedSavedArticle[] = [];

  if (!header || header.length < 2) return [];

  for (const record of rows) {
    if (isBlankCsvRecord(record)) continue;

    const values = record.map((value) => value.trim());
    if (values.length < 2) continue;

    results.push({
      title: values[0],
      url: values[1],
      timeAdded: parseInt(values[2] || '0', 10),
      tags: values[3] ? values[3].split('|') : [],
      status: values[4] || 'unread',
    });
  }
  return results;
};
