import { raceWithAbort } from '@/utils/raceWithAbort';

type Prism = typeof import('prismjs');

// Prism components register on the shared core. Load prerequisites before
// evaluating a component and share in-flight imports across articles.
const grammarImports = {
  markup: () => import('prismjs/components/prism-markup'),
  css: () => import('prismjs/components/prism-css'),
  clike: () => import('prismjs/components/prism-clike'),
  javascript: () => import('prismjs/components/prism-javascript'),
  jsx: () => import('prismjs/components/prism-jsx'),
  typescript: () => import('prismjs/components/prism-typescript'),
  tsx: () => import('prismjs/components/prism-tsx'),
  json: () => import('prismjs/components/prism-json'),
  bash: () => import('prismjs/components/prism-bash'),
  python: () => import('prismjs/components/prism-python'),
  sql: () => import('prismjs/components/prism-sql'),
  yaml: () => import('prismjs/components/prism-yaml'),
  markdown: () => import('prismjs/components/prism-markdown'),
  swift: () => import('prismjs/components/prism-swift'),
  go: () => import('prismjs/components/prism-go'),
  rust: () => import('prismjs/components/prism-rust'),
  c: () => import('prismjs/components/prism-c'),
  cpp: () => import('prismjs/components/prism-cpp'),
  java: () => import('prismjs/components/prism-java'),
  ruby: () => import('prismjs/components/prism-ruby'),
  'markup-templating': () => import('prismjs/components/prism-markup-templating'),
  php: () => import('prismjs/components/prism-php'),
  kotlin: () => import('prismjs/components/prism-kotlin'),
};

type Language = keyof typeof grammarImports;

const prerequisites: Partial<Record<Language, Language[]>> = {
  // CSS and JavaScript extend markup to highlight inline styles and scripts.
  css: ['markup'],
  javascript: ['markup', 'clike'],
  jsx: ['javascript'],
  typescript: ['javascript'],
  tsx: ['jsx', 'typescript'],
  markdown: ['markup'],
  go: ['clike'],
  c: ['clike'],
  cpp: ['c'],
  java: ['clike'],
  ruby: ['clike'],
  'markup-templating': ['markup'],
  php: ['markup-templating'],
  kotlin: ['clike'],
};

const aliases = new Map<string, Language>([
  ['shell', 'bash'], ['terminal', 'bash'], ['sh', 'bash'],
  ['py', 'python'], ['ts', 'typescript'], ['js', 'javascript'],
  ['webmanifest', 'json'], ['yml', 'yaml'], ['md', 'markdown'],
  ['html', 'markup'], ['xml', 'markup'], ['svg', 'markup'], ['mathml', 'markup'],
  ['ssml', 'markup'], ['atom', 'markup'], ['rss', 'markup'],
  ['c++', 'cpp'], ['rb', 'ruby'], ['kt', 'kotlin'], ['kts', 'kotlin'],
]);

export function detectCodeLanguage(...classes: string[]): Language | null {
  for (const classNames of classes) {
    for (const className of classNames.toLowerCase().split(/\s+/)) {
      const name = /^(?:lang(?:uage)?-|highlight-(?:source|text)-)(.+)$/.exec(className)?.[1];
      if (!name) continue;
      const language = aliases.get(name) ?? name;
      if (Object.prototype.hasOwnProperty.call(grammarImports, language)) return language as Language;
    }
  }
  return null;
}

let core: Promise<Prism> | undefined;
const grammars = new Map<Language, Promise<void>>();

function loadCore(): Promise<Prism> {
  if (!core) {
    // Articles highlight only the nodes in their own renderer.
    const scope = (typeof window === 'undefined' ? globalThis : window) as { Prism?: { manual?: boolean } };
    scope.Prism ??= {};
    scope.Prism.manual = true;
    core = import('prismjs/components/prism-core').then(({ default: prism }) => prism);
  }
  return core;
}

function loadGrammar(language: Language): Promise<void> {
  let pending = grammars.get(language);
  if (!pending) {
    pending = (async () => {
      await loadCore();
      for (const prerequisite of prerequisites[language] ?? []) {
        await loadGrammar(prerequisite);
      }
      await grammarImports[language]();
    })();
    grammars.set(language, pending);
  }
  return pending;
}

export async function highlightCode(
  text: string,
  language: Language,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
  try {
    const required = [loadGrammar(language)];
    if (language === 'markup') {
      if (/<script\b/i.test(text)) required.push(loadGrammar('javascript'));
      if (/<style\b|\sstyle\s*=/i.test(text)) required.push(loadGrammar('css'));
    }
    await raceWithAbort(Promise.all(required), signal);
    const prism = await loadCore();
    if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
    const grammar = prism.languages[language];
    return grammar ? prism.highlight(text, grammar, language) : null;
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Task aborted', 'AbortError');
    console.warn(`Failed to highlight ${language} code`, error);
    return null;
  }
}
