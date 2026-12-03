// /api/token, /api/token/2fa, /api/user, /api/user/password, /api/verification and /api/db, as Waline answered them.
import { checkPassword, hashPassword, newTotpSecret, signToken, verifyTotp } from './auth.js';
import { equals } from './db.js';
import { fail, success } from './http.js';
import { locale } from './locales.js';
import { hasMail, sendMail } from './notify.js';
import { captcha, checkRules, isAdmin, isEmpty, userAvatar } from './request.js';

const blocked = (user) => user?.type === 'banned' || /^verify:/iu.test(user?.type ?? '');

export const getToken = (ctx) => success(ctx.user);

export async function postToken(ctx) {
  await captcha(ctx);
  checkRules(ctx, { email: { required: true, email: true }, password: { required: true, string: true } }, ctx.body);

  const { email, password, code } = ctx.body;
  const [user] = await ctx.db.users.select([equals('email', email)], { limit: 1 });

  if (!user || blocked(user)) return fail();
  if (!checkPassword(password, user.password)) return fail();
  if (user['2fa'] && !verifyTotp(user['2fa'], code)) return fail();

  return success({ ...user, avatar: userAvatar(ctx, user), password: null, token: signToken(user.objectId, ctx.settings.jwtKey) });
}

export async function get2fa(ctx) {
  const { user } = ctx;
  const { email } = ctx.query;

  if (isEmpty(user)) {
    if (!email) return fail(401);

    const [found] = await ctx.db.users.select([equals('email', String(email))], { field: ['2fa'], limit: 1 });

    return success({ enable: Boolean(found?.['2fa']) });
  }

  const name = `waline_${user.objectId}`;
  const secret = user['2fa'];

  if (secret && secret.length === 32) return success({ otpauth_url: `otpauth://totp/${name}?secret=${secret}`, secret });

  return success(newTotpSecret(name));
}

export async function post2fa(ctx) {
  if (isEmpty(ctx.user)) return fail(401);

  checkRules(ctx, { code: { required: true, string: true, length: 6 } }, ctx.body);

  const { secret, code } = ctx.body;

  if (!verifyTotp(secret, code)) return fail(locale(ctx.lang, 'TWO_FACTOR_AUTH_ERROR_DETAIL'));

  await ctx.db.users.update({ '2fa': typeof secret === 'string' ? secret : String(secret ?? '') }, [equals('id', ctx.user.objectId)]);

  return success();
}

/** PUT /api/user: the signed-in user's own profile (the guard refuses another account). */
export async function putUser(ctx, id) {
  const { user, body } = ctx;

  if (isEmpty(user)) return fail();
  if (id && !isAdmin(user)) return fail();

  checkRules(ctx, { email: { email: true } }, body);

  const { display_name: name, url, avatar, password, type, label, email } = body;
  const changes = {};

  if (id && type) changes.type = String(type);
  if (typeof label === 'string') changes.label = label;
  if (email) {
    const taken = await ctx.db.users.select([equals('email', String(email)), ['"id" != ?', user.objectId]], { limit: 1 });

    if (taken.length) return fail();
    changes.email = String(email);
  }
  if (name) changes.display_name = String(name);
  if (url) changes.url = String(url);
  if (avatar) changes.avatar = String(avatar);
  if (password) changes.password = hashPassword(password);
  if (typeof body['2fa'] === 'string') changes['2fa'] = body['2fa'];

  if (isEmpty(changes)) return success();

  changes.updatedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await ctx.db.users.update(changes, [equals('id', id || user.objectId)]);

  return success();
}

/** PUT /api/user/password: mails a sign-in link to the profile page, where the password can be changed. */
export async function resetPassword(ctx) {
  if (!hasMail(ctx.env)) return fail();

  checkRules(ctx, { email: { required: true } }, ctx.body);

  const [user] = await ctx.db.users.select([equals('email', String(ctx.body.email))], { limit: 1 });

  if (!user) return fail();

  const url = `${ctx.settings.serverUrl}/profile?token=${signToken(user.objectId, ctx.settings.jwtKey)}`;

  await sendMail(ctx.env, {
    to: user.email,
    subject: locale(ctx.lang, '[{{name | safe}}] Reset Password', { name: ctx.settings.siteName || 'Waline' }),
    html: locale(ctx.lang, 'Please click <a href="{{url}}">{{url}}</a> to login and change your password as soon as possible!', { url }),
  });

  return success();
}

/** POST /api/user (ALLOW_REGISTER only): the first account is the administrator. */
export async function register(ctx) {
  await captcha(ctx);

  const data = { ...ctx.body };
  const [existing] = await ctx.db.users.select([equals('email', data.email === undefined ? undefined : String(data.email))], { limit: 1 });

  if (existing && ['administrator', 'guest'].includes(existing.type)) return fail(locale(ctx.lang, 'USER_EXIST'));

  const count = await ctx.db.users.count();
  const code = Array.from({ length: 4 }, () => Math.round(Math.random() * 9)).join('');
  const mail = hasMail(ctx.env);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const row = {
    display_name: data.display_name === undefined ? undefined : String(data.display_name),
    email: data.email === undefined ? undefined : String(data.email),
    url: data.url === undefined ? undefined : String(data.url),
    password: hashPassword(data.password ?? ''),
    type: count ? (mail ? `verify:${code}:${Date.now() + 60 * 60 * 1000}` : 'guest') : 'administrator',
    updatedAt: now,
  };

  if (existing) await ctx.db.users.update(row, [equals('id', existing.objectId)]);
  else await ctx.db.users.insert({ ...row, createdAt: now });

  if (!/^verify:/iu.test(row.type)) return success();

  try {
    const url = `${ctx.settings.serverUrl}/api/verification?${new URLSearchParams({ token: code, email: row.email ?? '' })}`;

    await sendMail(ctx.env, {
      to: row.email,
      subject: locale(ctx.lang, '[{{name | safe}}] Registration Confirm Mail', { name: ctx.settings.siteName || 'Waline' }),
      html: locale(
        ctx.lang,
        'Please click <a href="{{url}}">{{url}}<a/> to confirm registration, the link is valid for 1 hour. If you are not registering, please ignore this email.',
        { url },
      ),
    });
  } catch (err) {
    console.error('[register] mail failed:', err);

    return fail(
      locale(
        ctx.lang,
        'Registration confirm mail send failed, please {%- if isAdmin -%}check your mail configuration{%- else -%}check your email address and contact administrator{%- endif -%}.',
        { isAdmin: !count },
      ),
    );
  }

  return success({ verify: true });
}

/** GET /api/verification (ALLOW_REGISTER only): the link in the registration mail. */
export async function verify(ctx) {
  const { token, email } = ctx.query;
  const [user] = await ctx.db.users.select([equals('email', email === undefined ? undefined : String(email))], { limit: 1 });

  if (!user) return fail(locale(ctx.lang, 'USER_NOT_EXIST'));

  const match = /^verify:(?<code>\d{4}):(?<timestamp>\d+)$/iu.exec(user.type ?? '');

  if (!match) return fail(locale(ctx.lang, 'USER_REGISTERED'));
  if (token === match.groups.code && Date.now() < Math.trunc(Number(match.groups.timestamp))) {
    await ctx.db.users.update({ type: 'guest' }, [equals('id', user.objectId)]);

    return new Response(null, { status: 302, headers: { location: '/login' } });
  }

  return fail(locale(ctx.lang, 'TOKEN_EXPIRED'));
}

/** GET /api/db: the administrator's export, in Waline's format (what scripts/waline-to-d1.js reads). */
export async function exportDb(ctx) {
  if (isEmpty(ctx.user)) return fail(401);
  if (!isAdmin(ctx.user)) return fail(403);

  const data = {};

  for (const [name, table] of [
    ['Comment', 'comments'],
    ['Counter', 'counter'],
    ['Users', 'users'],
  ]) {
    data[name] = await ctx.db[table].select();
  }

  return success({ type: 'waline', version: 1, time: Date.now(), tables: ['Comment', 'Counter', 'Users'], data });
}
