// Comment rendering as Waline did it: markdown-it (HTML on, breaks, linkify, typographer, MARKDOWN_CONFIG) with Prism
// highlighting, then sanitising. TeX, emoji, sub and sup stay off. DOMPurify needs a DOM (jsdom), which Workers cannot
// run, so sanitize-html takes its place with DOMPurify's HTML allowlist and Waline's rules: no form, input or style
// tags, no style or autoplay attributes, links open in a new tab with rel="ugc nofollow noreferrer noopener", media
// does not preload.
import MarkdownIt from 'markdown-it';
import Prism from 'prismjs';
import sanitizeHtml from 'sanitize-html';

import { ALIASES, LOADERS, REQUIRES } from './prism-languages.js';

globalThis.Prism = Prism;

const TAGS = [
  'a', 'abbr', 'acronym', 'address', 'article', 'aside', 'audio', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br',
  'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'data', 'dd', 'del', 'details', 'dfn', 'dir', 'div', 'dl',
  'dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr',
  'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'menu', 'nav', 'nobr', 'ol', 'p', 'picture', 'pre', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'section', 'small', 'source', 'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'track', 'tt', 'u', 'ul', 'var', 'video', 'wbr',
];
const COMMON = ['class', 'title', 'lang', 'dir', 'align', 'width', 'height', 'role', 'translate', 'hidden'];
const MEDIA = ['src', 'controls', 'loop', 'muted', 'poster', 'preload', 'playsinline', 'crossorigin'];
const SCHEMES = ['http', 'https', 'ftp', 'ftps', 'mailto', 'tel', 'callto', 'sms', 'cid', 'xmpp', 'matrix'];
const LINK_REL = 'ugc nofollow noreferrer noopener';

const SANITIZE = {
  allowedTags: TAGS,
  allowedAttributes: {
    '*': COMMON,
    a: ['href', 'target', 'rel', 'hreflang', 'type', 'download'],
    img: ['src', 'srcset', 'sizes', 'alt', 'loading', 'decoding', 'usemap'],
    audio: MEDIA,
    video: MEDIA,
    source: ['src', 'srcset', 'sizes', 'type', 'media'],
    track: ['src', 'kind', 'label', 'srclang', 'default'],
    td: ['colspan', 'rowspan', 'headers', 'valign'],
    th: ['colspan', 'rowspan', 'headers', 'scope', 'abbr', 'valign'],
    col: ['span'],
    colgroup: ['span'],
    ol: ['start', 'reversed', 'type'],
    ul: ['type'],
    li: ['value'],
    details: ['open'],
    time: ['datetime'],
    data: ['value'],
    del: ['cite', 'datetime'],
    ins: ['cite', 'datetime'],
    q: ['cite'],
    blockquote: ['cite'],
    font: ['color', 'face', 'size'],
    code: ['data-lang'],
  },
  allowedSchemes: SCHEMES,
  allowedSchemesByTag: { img: [...SCHEMES, 'data'], audio: [...SCHEMES, 'data'], video: [...SCHEMES, 'data'], source: [...SCHEMES, 'data'], track: [...SCHEMES, 'data'] },
  allowProtocolRelative: true,
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => {
      const href = attribs.href?.trim();

      if (href && !href.startsWith('#')) return { tagName, attribs: { ...attribs, target: '_blank', rel: LINK_REL } };

      return { tagName, attribs };
    },
    audio: (tagName, attribs) => ({ tagName, attribs: { ...attribs, preload: 'none' } }),
    video: (tagName, attribs) => ({ tagName, attribs: { ...attribs, preload: 'none' } }),
  },
};

const loading = new Map();

function resolve(language) {
  const id = String(language || '').trim().toLowerCase();

  return Object.hasOwn(LOADERS, id) ? id : Object.hasOwn(ALIASES, id) ? ALIASES[id] : '';
}

async function load(id, seen = new Set()) {
  if (!id || seen.has(id) || Prism.languages[id]) return;
  seen.add(id);
  for (const dep of REQUIRES[id] ?? []) await load(resolve(dep) || dep, seen);
  if (!Object.hasOwn(LOADERS, id)) return;
  if (!loading.has(id)) loading.set(id, LOADERS[id]());
  await loading.get(id);
}

const FENCE = /^ {0,3}(?:`{3,}|~{3,})[ \t]*([^\s`{]+)/gmu;

/** Loads the Prism languages the fences in `texts` name, so the synchronous highlighter finds them. */
export async function prepare(texts) {
  const wanted = new Set();

  for (const text of texts) {
    for (const [, lang] of String(text ?? '').matchAll(FENCE)) {
      const id = resolve(lang);

      if (id && !Prism.languages[lang]) wanted.add(id);
    }
  }

  await Promise.all([...wanted].map((id) => load(id).catch((err) => console.error(`[markdown] Prism ${id}:`, err))));
}

function highlight(code, lang) {
  const grammar = lang ? Prism.languages[lang] : undefined;

  return grammar ? Prism.highlight(code, grammar, lang) : '';
}

const parsers = new Map();

function parser(config = '{}') {
  let md = parsers.get(config);

  if (!md) {
    let options = {};

    try {
      options = JSON.parse(config || '{}');
    } catch (err) {
      console.error('[markdown] MARKDOWN_CONFIG is not JSON, ignored:', err.message);
    }

    md = new MarkdownIt({ breaks: true, linkify: true, typographer: true, highlight, ...options, html: true });
    parsers.set(config, md);
  }

  return md;
}

const sanitize = (html) => sanitizeHtml(html, SANITIZE);

/** Renders one comment's Markdown to safe HTML. Call prepare() first for its code fences to be highlighted. */
export function render(content, config) {
  return sanitize(parser(config).render(String(content ?? '')));
}
