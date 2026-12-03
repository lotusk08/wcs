// A Nunjucks subset for the mail, notification and avatar templates. Nunjucks compiles templates with
// `new Function`, which Workers refuse, so this interprets them instead. Supported: {{ expr | filter(args) }}
// (autoescaped unless `safe`), {% if %}/{% elif %}/{% else %}/{% endif %}, {% set name = expr %}, {# comments #},
// `-` whitespace control, literals (strings, numbers, true/false/none, lists, r/regex/flags), member access,
// string and RegExp methods (`r/^\d+$/.test(nick)`), comparisons, `in`, `not`, `and`, `or`, `~`, arithmetic and
// `a if b else c`. Anything else throws a TemplateError when the template is compiled.
import crypto from 'node:crypto';

class TemplateError extends Error {}

const ESCAPE = { '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' };

class Safe {
  constructor(value) {
    this.value = value;
  }

  toString() {
    return this.value;
  }
}

const raw = (value) => (value instanceof Safe ? value.value : value);
const str = (value) => (value === undefined || value === null ? '' : String(raw(value)));
const escape = (value) => (value instanceof Safe ? value.value : str(value).replace(/[&"'<>]/gu, (c) => ESCAPE[c]));
const hash = (algorithm) => (value) => crypto.createHash(algorithm).update(str(value)).digest('hex');
const keep = (value, fn) => (value instanceof Safe ? new Safe(fn(value.value)) : fn(str(value)));
const truthy = (value) => {
  const v = raw(value);

  return Array.isArray(v) ? v.length > 0 : Boolean(v);
};

const FILTERS = {
  safe: (value) => (value instanceof Safe ? value : new Safe(str(value))),
  escape: (value) => new Safe(escape(value)),
  trim: (value) => keep(value, (s) => s.trim()),
  lower: (value) => keep(value, (s) => s.toLowerCase()),
  upper: (value) => keep(value, (s) => s.toUpperCase()),
  capitalize: (value) => keep(value, (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()),
  replace: (value, from, to = '') =>
    keep(value, (s) => (from instanceof RegExp ? s.replace(from, str(to)) : s.split(str(from)).join(str(to)))),
  default: (value, fallback = '', boolean = false) => ((boolean ? !truthy(value) : value === undefined) ? fallback : value),
  striptags: (value) => str(value).replace(/<[^>]*>/gu, '').replace(/\s+/gu, ' ').trim(),
  truncate: (value, length = 255, killwords = false, end = '...') => {
    const s = str(value);

    if (s.length <= length) return s;
    if (killwords) return s.slice(0, length) + end;

    const cut = s.slice(0, length);
    const space = cut.lastIndexOf(' ');

    return (space > 0 ? cut.slice(0, space) : cut) + end;
  },
  length: (value) => {
    const v = raw(value);

    return v && typeof v === 'object' ? (v.length ?? Object.keys(v).length) : str(v).length;
  },
  join: (value, sep = '') => (Array.isArray(value) ? value.map(str).join(str(sep)) : str(value)),
  urlencode: (value) => encodeURIComponent(str(value)),
  int: (value, fallback = 0) => {
    const n = Number.parseInt(str(value), 10);

    return Number.isNaN(n) ? fallback : n;
  },
  string: (value) => str(value),
  nl2br: (value) => new Safe(escape(value).replace(/\r\n|\n/gu, '<br />\n')),
  md5: hash('md5'),
  sha256: hash('sha256'),
};

FILTERS.e = FILTERS.escape;
FILTERS.d = FILTERS.default;

// Splits the source into text, {{ output }}, {% tag %}; {# comments #} are dropped. `{{-`/`{%-` trim the whitespace
// before, `-}}`/`-%}` the whitespace after.
function chunks(source) {
  const out = [];
  const open = /\{([{%#])(-?)/gu;
  let index = 0;
  let trimNext = false;

  for (;;) {
    open.lastIndex = index;

    const match = open.exec(source);
    let text = source.slice(index, match ? match.index : source.length);

    if (trimNext) text = text.replace(/^\s+/u, '');
    if (match?.[2] === '-') text = text.replace(/\s+$/u, '');
    if (text) out.push({ type: 'text', value: text });
    if (!match) return out;

    const kind = match[1];
    const close = kind === '{' ? '}}' : `${kind}}`;
    const start = match.index + match[0].length;
    const end = findClose(source, start, close, kind !== '#');

    if (end === -1) throw new TemplateError(`Unclosed {${kind}`);

    let inner = source.slice(start, end);

    trimNext = inner.endsWith('-');
    if (trimNext) inner = inner.slice(0, -1);
    if (kind !== '#') out.push({ type: kind === '{' ? 'output' : 'tag', value: inner.trim() });
    index = end + close.length;
  }
}

function findClose(source, start, close, quotes) {
  let quote = '';

  for (let i = start; i < source.length; i++) {
    const c = source[i];

    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (quotes && (c === '"' || c === "'")) quote = c;
    else if (source.startsWith(close, i)) return i;
  }

  return -1;
}

const TOKEN =
  /\s*(?:(?<num>\d+(?:\.\d+)?)|(?<str>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(?<regex>r\/(?:[^/\\\n]|\\.)+\/[gimsuy]*)|(?<name>[A-Za-z_$][\w$]*)|(?<op>==|!=|<=|>=|\*\*|\/\/|[-+*/%<>~()[\].,|=]))/uy;

const unquote = (s) =>
  s
    .slice(1, -1)
    .replace(/\\(.)/gu, (_, c) => ({ n: '\n', t: '\t', r: '\r' })[c] ?? c);

function tokenize(text) {
  const tokens = [];
  let at = 0;

  while (at < text.length && !/^\s*$/u.test(text.slice(at))) {
    TOKEN.lastIndex = at;

    const match = TOKEN.exec(text);

    if (!match) throw new TemplateError(`Unexpected "${text.slice(at).trim().slice(0, 10)}" in "${text}"`);
    at = TOKEN.lastIndex;

    const { num, str: s, regex, name, op } = match.groups;

    if (num !== undefined) tokens.push({ type: 'value', value: Number(num) });
    else if (s !== undefined) tokens.push({ type: 'value', value: unquote(s) });
    else if (regex !== undefined) {
      const end = regex.lastIndexOf('/');

      tokens.push({ type: 'regex', source: regex.slice(2, end), flags: regex.slice(end + 1) });
    } else tokens.push({ type: name === undefined ? 'op' : 'name', value: name ?? op });
  }

  return tokens;
}

const KEYWORDS = { true: true, false: false, True: true, False: false, none: null, None: null, null: null };
const BLOCKED = new Set(['constructor', '__proto__', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
const STRING_METHODS = new Set(['test', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim', 'startsWith', 'endsWith', 'includes', 'split', 'slice', 'indexOf']);

const BINARY = {
  '+': (a, b) => raw(a) + raw(b),
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '//': (a, b) => Math.floor(a / b),
  '%': (a, b) => a % b,
  '**': (a, b) => a ** b,
  '~': (a, b) => str(a) + str(b),
  '==': (a, b) => raw(a) === raw(b),
  '!=': (a, b) => raw(a) !== raw(b),
  '<': (a, b) => raw(a) < raw(b),
  '>': (a, b) => raw(a) > raw(b),
  '<=': (a, b) => raw(a) <= raw(b),
  '>=': (a, b) => raw(a) >= raw(b),
  in: (a, b) => {
    const list = raw(b);

    if (typeof list === 'string') return list.includes(str(a));
    if (Array.isArray(list)) return list.map(raw).includes(raw(a));

    return Boolean(list && typeof list === 'object' && Object.hasOwn(list, str(a)));
  },
};

BINARY['not in'] = (a, b) => !BINARY.in(a, b);

function lookup(scope, name) {
  return Object.hasOwn(scope, name) ? scope[name] : undefined;
}

function member(base, key) {
  const value = raw(base);

  if (value === undefined || value === null || BLOCKED.has(String(key))) return undefined;
  if (typeof value === 'string') return key === 'length' || /^\d+$/u.test(String(key)) ? value[key] : undefined;
  if (typeof value !== 'object' || value instanceof RegExp) return undefined;

  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function method(target, name, values) {
  const value = raw(target);

  if (value === undefined || value === null) return undefined;
  if (value instanceof RegExp && name === 'test') {
    value.lastIndex = 0;

    return value.test(str(values[0]));
  }
  if (typeof value === 'string' && STRING_METHODS.has(name) && name !== 'test') return value[name](...values.map(raw));

  throw new TemplateError(`"${name}" cannot be called here`);
}

function parseExpression(text) {
  const tokens = tokenize(text);
  let pos = 0;

  const is = (value, offset = 0) => {
    const token = tokens[pos + offset];

    return Boolean(token) && (token.type === 'op' || token.type === 'name') && token.value === value;
  };
  const take = (value) => {
    if (!is(value)) throw new TemplateError(`Expected "${value}" in "${text}"`);
    pos++;
  };

  const list = (closing) => {
    const items = [];

    while (!is(closing)) {
      if (tokens[pos]?.type === 'name' && is('=', 1)) pos += 2;
      items.push(ternary());
      if (!is(closing)) take(',');
    }
    take(closing);

    return items;
  };

  const primary = () => {
    const token = tokens[pos++];

    if (!token) throw new TemplateError(`Unexpected end of "${text}"`);
    if (token.type === 'value') return () => token.value;
    if (token.type === 'regex') return () => new RegExp(token.source, token.flags);
    if (token.type === 'name') {
      if (Object.hasOwn(KEYWORDS, token.value)) return () => KEYWORDS[token.value];

      return (scope) => lookup(scope, token.value);
    }
    if (token.value === '(') {
      const inner = ternary();

      take(')');

      return inner;
    }
    if (token.value === '[') {
      const items = list(']');

      return (scope) => items.map((item) => item(scope));
    }

    throw new TemplateError(`Unexpected "${token.value}" in "${text}"`);
  };

  const postfix = () => {
    let node = primary();

    for (;;) {
      const base = node;

      if (is('.')) {
        pos++;

        const name = tokens[pos++];

        if (name?.type !== 'name') throw new TemplateError(`Expected a name after "." in "${text}"`);
        if (is('(')) {
          pos++;

          const args = list(')');

          node = (scope) => method(base(scope), name.value, args.map((arg) => arg(scope)));
        } else node = (scope) => member(base(scope), name.value);
      } else if (is('[')) {
        pos++;

        const key = ternary();

        take(']');
        node = (scope) => member(base(scope), raw(key(scope)));
      } else if (is('(')) throw new TemplateError(`Only string and RegExp methods can be called in "${text}"`);
      else return node;
    }
  };

  const filtered = () => {
    let node = postfix();

    while (is('|')) {
      pos++;

      const name = tokens[pos++];
      const fn = name?.type === 'name' && Object.hasOwn(FILTERS, name.value) ? FILTERS[name.value] : null;

      if (!fn) throw new TemplateError(`Unknown filter "${name?.value}"`);

      let args = [];

      if (is('(')) {
        pos++;
        args = list(')');
      }

      const base = node;

      node = (scope) => fn(base(scope), ...args.map((arg) => arg(scope)));
    }

    return node;
  };

  const unary = () => {
    if (is('not')) {
      pos++;

      const inner = unary();

      return (scope) => !truthy(inner(scope));
    }
    if (is('-')) {
      pos++;

      const inner = unary();

      return (scope) => -raw(inner(scope));
    }

    return filtered();
  };

  const binary = (next, ops) => () => {
    let left = next();

    while (ops.some((op) => is(op))) {
      const fn = BINARY[tokens[pos++].value];
      const right = next();
      const l = left;

      left = (scope) => fn(l(scope), right(scope));
    }

    return left;
  };

  const concat = binary(binary(binary(binary(unary, ['**']), ['*', '/', '//', '%']), ['+', '-']), ['~']);

  const compare = () => {
    let left = concat();

    for (;;) {
      let op;

      if (is('not') && is('in', 1)) {
        pos += 2;
        op = 'not in';
      } else if (['==', '!=', '<', '>', '<=', '>=', 'in'].some((o) => is(o))) op = tokens[pos++].value;
      else return left;

      const right = concat();
      const l = left;
      const fn = BINARY[op];

      left = (scope) => fn(l(scope), right(scope));
    }
  };

  const logical = (next, word, pick) => () => {
    let left = next();

    while (is(word)) {
      pos++;

      const right = next();
      const l = left;

      left = (scope) => pick(l(scope), () => right(scope));
    }

    return left;
  };

  const or = logical(
    logical(compare, 'and', (a, b) => (truthy(a) ? b() : a)),
    'or',
    (a, b) => (truthy(a) ? a : b()),
  );

  function ternary() {
    const body = or();

    if (!is('if')) return body;
    pos++;

    const test = or();
    let otherwise = () => undefined;

    if (is('else')) {
      pos++;
      otherwise = or();
    }

    return (scope) => (truthy(test(scope)) ? body(scope) : otherwise(scope));
  }

  const node = ternary();

  if (pos < tokens.length) throw new TemplateError(`Unexpected "${tokens[pos].value ?? 'regex'}" in "${text}"`);

  return node;
}

function compile(source) {
  const items = chunks(source);
  let pos = 0;

  const block = (ends) => {
    const nodes = [];

    while (pos < items.length) {
      const item = items[pos];

      if (item.type === 'text') {
        nodes.push(() => item.value);
        pos++;
        continue;
      }
      if (item.type === 'output') {
        const expr = parseExpression(item.value);

        nodes.push((scope) => escape(expr(scope)));
        pos++;
        continue;
      }

      const word = item.value.split(/\s/u, 1)[0];

      if (ends.includes(word)) return { nodes, end: word, rest: item.value.slice(word.length) };
      pos++;
      if (word === 'if') nodes.push(ifNode(item.value.slice(2)));
      else if (word === 'set') nodes.push(setNode(item.value.slice(3)));
      else throw new TemplateError(`Unsupported tag "{% ${item.value} %}"`);
    }

    if (ends.length) throw new TemplateError(`Missing {% ${ends.at(-1)} %}`);

    return { nodes };
  };

  function ifNode(test) {
    const branches = [];
    let condition = parseExpression(test);

    for (;;) {
      const { nodes, end, rest } = block(['elif', 'elseif', 'else', 'endif']);

      branches.push({ condition, nodes });
      pos++;
      if (end === 'endif') break;
      condition = end === 'else' ? () => true : parseExpression(rest);
    }

    return (scope) => {
      const branch = branches.find((item) => truthy(item.condition(scope)));

      return branch ? run(branch.nodes, scope) : '';
    };
  }

  function setNode(text) {
    const match = /^\s*([A-Za-z_$][\w$]*)\s*=(?!=)([\s\S]+)$/u.exec(text);

    if (!match || BLOCKED.has(match[1])) throw new TemplateError(`Unsupported "{% set${text} %}"`);

    const expr = parseExpression(match[2]);

    return (scope) => {
      scope[match[1]] = expr(scope);

      return '';
    };
  }

  return block([]).nodes;
}

function run(nodes, scope) {
  let out = '';

  for (const node of nodes) out += node(scope);

  return out;
}

const compiled = new Map();

/** Renders `source` with `vars`; throws TemplateError for syntax this subset does not support. */
export function render(source, vars = {}) {
  const text = String(source ?? '');
  let nodes = compiled.get(text);

  if (!nodes) {
    nodes = compile(text);
    if (compiled.size >= 100) compiled.delete(compiled.keys().next().value);
    compiled.set(text, nodes);
  }

  return run(nodes, Object.assign(Object.create(null), vars));
}
