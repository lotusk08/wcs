// What Waline's base logic did for every request: read the parameters and the body, find the signed-in user, check
// the captcha, and validate parameters as ThinkJS's validator did.
import { createAvatar } from './avatar.js';
import { verifyToken } from './auth.js';
import { HttpError, fail } from './http.js';

const BODY_LIMIT = 1024 * 1024;
const SKIPPED = new Set(['value', 'default', 'trim', 'method', 'aliasName', 'required']);
const MESSAGES = {
  required: '{name} can not be blank',
  string: '{name} need a string',
  int: '{name} need an integer under your options',
  in: '{name} need in an array of {args}',
  email: '{name} need an email under your options',
  length: '{name} should be length under your options',
  array: '{name} need an array',
};
const AUTH_FIELDS = ['email', 'url', 'display_name', 'type', 'avatar', '2fa', 'label'];

/** think.isEmpty(). */
export function isEmpty(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'number') return value === 0 || Number.isNaN(value);
  if (typeof value === 'boolean') return !value;
  if (Array.isArray(value)) return value.length === 0;
  if (value instanceof Date || value instanceof RegExp || value instanceof Error) return false;
  if (typeof value === 'object') return Object.keys(value).length === 0;

  return false;
}

export const isAdmin = (user) => user?.type === 'administrator';

const trueEmpty = (value) => value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isNaN(value));

/** validator.isInt() with think-validator's options (min, max). */
function isInt(value, options) {
  if (!/^[-+]?[0-9]+$/u.test(value)) return false;

  const number = Number(value);

  if (typeof options !== 'object') return true;

  return (options.min === undefined || number >= options.min) && (options.max === undefined || number <= options.max);
}

/** A close reading of validator.isEmail() with its default options. */
export function isEmail(value) {
  const at = value.lastIndexOf('@');

  if (at < 1 || value.length > 254) return false;

  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();

  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!/^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~.-]+$/u.test(local)) return false;

  const labels = domain.split('.');

  if (labels.length < 2 || !/^(?:[\p{L}]{2,}|xn[a-z0-9-]{2,})$/u.test(labels.at(-1))) return false;

  return labels.every((label) => label.length <= 63 && /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u.test(label));
}

const RULES = {
  string: (value) => typeof value === 'string',
  int: (value, option) => isInt(String(value), option),
  in: (value, option) => option.includes(String(value)),
  email: (value) => isEmail(String(value)),
  length: (value, option) => {
    const { length } = [...String(value)];
    const { min = 0, max = Infinity } = typeof option === 'object' ? { min: option.min | 0, max: option.max } : { min: option, max: option };

    return length >= min && length <= max;
  },
  array: (value) => Array.isArray(value),
};

function message(name, rule, check) {
  const option = rule[check];

  return MESSAGES[check]
    .replace('{name}', name)
    .replace('{args}', typeof option === 'string' ? option : JSON.stringify(option));
}

/**
 * ThinkJS's validation for `rules` over `source` (the query, or the body): defaults filled in, integers converted,
 * the values returned. On a failure it answers {errno: 1001, errmsg: {name: message}} with HTTP 200.
 */
export function checkRules(ctx, rules, source = ctx.query) {
  const values = {};
  const errors = {};

  for (const [name, rule] of Object.entries(rules)) {
    let value = source[name];

    if (value === undefined) value = rule.default;
    if (rule.array && !Array.isArray(value) && value !== undefined) {
      value = typeof value === 'string' && value.includes(',') ? value.split(',') : [value];
    }
    values[name] = value;

    if (trueEmpty(value)) {
      if (rule.required) errors[name] = message(name, rule, 'required');
      continue;
    }

    for (const check of Object.keys(rule)) {
      if (SKIPPED.has(check)) continue;
      if (!RULES[check](value, rule[check])) {
        errors[name] = message(name, rule, check);
        break;
      }
      if (check === 'int') values[name] = Number.parseFloat(value);
    }
  }

  if (Object.keys(errors).length) throw fail(1001, errors);

  return values;
}

/** RECAPTCHA_V3_SECRET / TURNSTILE_SECRET: a guest's post needs a passing token, else HTTP 403. */
export async function captcha(ctx) {
  const { turnstileSecret, recaptchaSecret } = ctx.settings;
  const check = turnstileSecret
    ? { secret: turnstileSecret, token: ctx.body.turnstile, api: 'https://challenges.cloudflare.com/turnstile/v0/siteverify', method: 'POST' }
    : recaptchaSecret
      ? { secret: recaptchaSecret, token: ctx.body.recaptchaV3, api: 'https://recaptcha.net/recaptcha/api/siteverify', method: 'GET' }
      : null;

  if (!check) return;
  if (!check.token) throw new HttpError(403);

  const query = new URLSearchParams({ secret: check.secret, response: String(check.token), remoteip: ctx.ip }).toString();
  let result;

  try {
    const response =
      check.method === 'GET'
        ? await fetch(`${check.api}?${query}`)
        : await fetch(check.api, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: query });

    result = await response.json();
  } catch (err) {
    console.error('[captcha] verification failed:', err);
    throw new HttpError(403);
  }

  if (!result?.success) throw new HttpError(403);
}

/** The request's query as koa read it: a repeated name is a list. */
export function queryOf(params) {
  const query = {};

  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);

    query[key] = all.length > 1 ? all : all[0];
  }

  return query;
}

/** The body as koa-body read it: JSON or a form; anything else is empty. */
export async function bodyOf(request) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return {};

  const type = (request.headers.get('content-type') || '').toLowerCase();
  const raw = await request.text();

  if (raw.length > BODY_LIMIT) throw new HttpError(413);
  if (!raw) return {};

  if (type.includes('json')) {
    try {
      const body = JSON.parse(raw);

      return body && typeof body === 'object' ? body : {};
    } catch {
      throw new HttpError(400);
    }
  }
  if (type.includes('application/x-www-form-urlencoded')) return queryOf(new URLSearchParams(raw));

  return {};
}

const avatars = new Map();

export function avatarOf(ctx) {
  const key = ctx.settings.gravatar;

  if (!avatars.has(key)) avatars.set(key, createAvatar(key || undefined));

  return avatars.get(key);
}

/** A user's avatar as the sign-in answers showed it: their own, or the avatar service's, always behind AVATAR_PROXY. */
export function userAvatar(ctx, user) {
  const url = user.avatar || avatarOf(ctx)({ mail: user.email, nick: user.display_name, link: user.url });
  const proxy = ctx.settings.avatarProxy;

  return proxy ? `${proxy}?url=${encodeURIComponent(url)}` : url;
}

/** The signed-in user (Waline's ctx.state.userInfo), or {} for a guest. */
export async function signedInUser(ctx) {
  const token = ctx.query.state || (ctx.request.headers.get('authorization') || '').replace(/^Bearer /u, '');

  if (!token) return { user: {}, token: '' };

  const id = verifyToken(String(token), ctx.settings.jwtKey);

  if (!id) return { user: {}, token: '' };

  const [user] = await ctx.db.users.select([['"id" = ?', id], ['"type" IS NULL OR "type" != \'banned\'']], { field: AUTH_FIELDS });

  if (!user) return { user: {}, token: '' };

  user.avatar = userAvatar(ctx, user);

  return { user, token };
}
