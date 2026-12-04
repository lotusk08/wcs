// /api/comment, as Waline's comment controller and logic answered it.
import { proxied } from './avatar.js';
import { PUBLIC_FIELDS, USER_FIELDS, datetime, equals, inList, notHidden, timeOf } from './db.js';
import { HttpError, fail, success } from './http.js';
import { locale } from './locales.js';
import { prepare, render } from './markdown.js';
import { notify } from './notify.js';
import { avatarOf, captcha, checkRules, isAdmin, isEmpty } from './request.js';
import { userAgent } from './ua.js';

const SORTS = ['insertedAt_desc', 'insertedAt_asc', 'like_desc'];
const level = (levels, count) => {
  if (!count) return 0;
  for (let i = levels.length - 1; i >= 0; i--) if (levels[i] <= count) return i;

  return 0;
};

/** Waline's formatCmt(): one stored comment as the API shows it to `loginUser`. */
function format(ctx, { ua, ip, addr, ...comment }, loginUser, users = []) {
  const parsed = userAgent(ua);

  comment.browser = `${parsed.browser.name || ''}${(parsed.browser.version || '').split('.').slice(0, 2).join('.')}`;
  comment.os = [parsed.os.name, parsed.os.version].filter(Boolean).join(' ');

  const user = users.find(({ objectId }) => comment.user_id === objectId);

  if (!isEmpty(user)) {
    comment.nick = user.display_name;
    comment.mail = user.email;
    comment.link = user.url;
    comment.type = user.type;
    comment.label = user.label;
  }

  const avatar = user?.avatar || avatarOf(ctx)(comment);

  comment.avatar = proxied(avatar, ctx.settings.avatarProxy);

  const admin = isAdmin(loginUser);

  if (loginUser) comment.orig = comment.comment;
  if (admin) comment.ip = ip;
  else delete comment.mail;
  // The region is shown to the administrator only (DISABLE_REGION).
  if (admin || !ctx.settings.disableRegion) comment.addr = addr || '';

  comment.comment = render(comment.comment, ctx.settings.markdownConfig);
  comment.like = Number(comment.like) || 0;
  if (typeof comment.sticky === 'string') comment.sticky = Boolean(Number(comment.sticky));
  comment.time = timeOf(comment.insertedAt);
  delete comment.insertedAt;
  delete comment.createdAt;
  delete comment.updatedAt;

  return comment;
}

async function formatAll(ctx, rows, loginUser, users) {
  await prepare(rows.map((row) => row.comment));

  return rows.map((row) => format(ctx, row, loginUser, users));
}

/** What a signed-in user sees besides the approved comments: their own. */
const mineOrShown = (user) => [`${notHidden()[0]} OR "user_id" = ?`, user.objectId];

const visibility = (user) => {
  if (isEmpty(user)) return notHidden();
  if (!isAdmin(user)) return mineOrShown(user);

  return null;
};

const usersOf = (ctx, rows) => ctx.db.users.byIds([...new Set(rows.map(({ user_id: id }) => id).filter(Boolean))], USER_FIELDS);

async function list(ctx) {
  const { user } = ctx;
  const { path: url, page, pageSize, sortBy } = checkRules(ctx, {
    path: { string: true, required: true },
    page: { int: true, default: 1 },
    pageSize: { int: { max: 100 }, default: 10 },
    sortBy: { in: SORTS, default: 'insertedAt_desc' },
  });
  const base = [equals('url', url), visibility(user)];
  const root = [...base, ['"rid" IS NULL']];
  const [sortField, direction] = sortBy.split('_');
  const dir = direction === 'desc' ? 'DESC' : 'ASC';
  const shown = {
    order: `"sticky" DESC, "${sortField}" ${dir}, "id" ${dir}`,
    limit: pageSize,
    offset: Math.max((page - 1) * pageSize, 0),
  };
  const ids = ctx.db.comments.query(root, { column: 'id', ...shown });
  const authors = ctx.db.comments.query(base, { column: 'user_id' });
  // One round trip to D1: the counts, the page's threads, their replies and the accounts that wrote on the page. Waline
  // read the replies ordered by the sort field when it sorts descending and in storage order otherwise, then reversed
  // them.
  const [[totals], roots, children, users] = await ctx.db.batch([
    ctx.db.comments.totals(base),
    ctx.db.comments.query(root, { field: PUBLIC_FIELDS, ...shown }),
    ctx.db.comments.query([...base, [`"rid" IN (${ids.sql})`, ...ids.params]], {
      field: PUBLIC_FIELDS,
      order: direction === 'desc' ? `"${sortField}" DESC` : '"id" ASC',
    }),
    ctx.db.users.query([[`"id" IN (${authors.sql})`, ...authors.params]], { field: USER_FIELDS }),
  ]);
  const count = totals.count;
  const rootCount = totals.roots;
  const comments = [...roots, ...children];

  if (Array.isArray(ctx.settings.levels)) {
    const userIds = [...new Set(comments.map(({ user_id: id }) => id).filter(Boolean))];
    const mails = [...new Set(comments.map(({ mail }) => mail).filter(Boolean))];
    const either = [userIds.length && inList('user_id', userIds), mails.length && inList('mail', mails)].filter(Boolean);
    const counts = await ctx.db.comments.groupCount(
      [notHidden(), either.length && [either.map(([sql]) => sql).join(' OR '), ...either.flatMap(([, ...params]) => params)]],
      ['user_id', 'mail'],
    );

    for (const cmt of comments) {
      const item = counts.find(({ mail, user_id: id }) => (cmt.user_id ? id === cmt.user_id : mail === cmt.mail));

      cmt.level = level(ctx.settings.levels, item?.count);
    }
  }

  const formatted = await formatAll(ctx, comments, user, users);
  const rootsOut = formatted.slice(0, roots.length);
  const childrenOut = formatted.slice(roots.length);

  return success({
    page,
    totalPages: Math.ceil(rootCount / pageSize),
    pageSize,
    count,
    data: rootsOut.map((cmt) => {
      cmt.children = childrenOut.filter(({ rid }) => rid === cmt.objectId).reverse();

      const thread = new Map([[cmt.objectId, cmt]]);

      for (const child of cmt.children) thread.set(child.objectId, child);
      for (const child of cmt.children) {
        const parent = thread.get(child.pid);

        if (parent) child.reply_user = { nick: parent.nick, link: parent.link, avatar: parent.avatar };
      }

      return cmt;
    }),
  });
}

async function adminList(ctx) {
  const { user, query } = ctx;
  const { page, pageSize } = checkRules(ctx, { page: { int: true, default: 1 }, pageSize: { int: { max: 100 }, default: 10 } });
  const conditions = [];

  if (query.owner === 'mine') conditions.push(equals('mail', user.email));
  if (query.status) conditions.push(query.status === 'approved' ? notHidden() : equals('status', query.status));
  if (query.keyword) conditions.push(['"comment" LIKE ?', `%${query.keyword}%`]);

  const [count, spamCount, waitingCount] = await Promise.all([
    ctx.db.comments.count(conditions),
    ctx.db.comments.count([equals('status', 'spam')]),
    ctx.db.comments.count([equals('status', 'waiting')]),
  ]);
  const comments = await ctx.db.comments.select(conditions, {
    order: '"insertedAt" DESC',
    limit: pageSize,
    offset: Math.max((page - 1) * pageSize, 0),
  });
  const users = await usersOf(ctx, comments);

  return success({
    page,
    totalPages: Math.ceil(count / pageSize),
    pageSize,
    spamCount,
    waitingCount,
    data: await formatAll(ctx, comments, user, users),
  });
}

async function recent(ctx) {
  const { user } = ctx;
  const { count } = checkRules(ctx, { count: { int: { max: 50 }, default: 10 } });
  const comments = await ctx.db.comments.select([isEmpty(user) ? notHidden() : mineOrShown(user)], {
    field: [...PUBLIC_FIELDS, 'url'],
    order: '"insertedAt" DESC',
    limit: count,
  });

  return success(await formatAll(ctx, comments, user, await usersOf(ctx, comments)));
}

async function counts(ctx) {
  const { user } = ctx;
  const { url: urls } = checkRules(ctx, { url: { array: true } });
  const list = Array.isArray(urls) && urls.length ? urls.map(String) : null;
  const conditions = [list && inList('url', list), isEmpty(user) ? notHidden() : mineOrShown(user)];

  if (list?.length === 1) return success([await ctx.db.comments.count(conditions)]);
  if (list) {
    const rows = await ctx.db.comments.groupCount(conditions, ['url']);
    const byUrl = new Map(rows.map(({ url, count }) => [url, count]));

    return success(list.map((url) => byUrl.get(url) ?? 0));
  }

  return success(await ctx.db.comments.count(conditions));
}

export async function getComments(ctx) {
  const { type, path } = ctx.query;

  if (type === 'list' && !path) {
    if (isEmpty(ctx.user)) throw new HttpError(401);
    if (!isAdmin(ctx.user)) throw new HttpError(403);
  }

  if (type === 'recent') return recent(ctx);
  if (type === 'count') return counts(ctx);
  if (type === 'list') return isAdmin(ctx.user) ? adminList(ctx) : fail();

  return list(ctx);
}

const textOf = (value) => (value === undefined || value === null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value));
const idOf = (value) => (value === undefined || value === null || value === '' ? null : /^\d+$/u.test(String(value)) ? Number(value) : null);

function forbidden(words, comment) {
  if (!words.length) return false;

  try {
    return new RegExp(`(${words.join('|')})`, 'iu').test(comment);
  } catch (err) {
    console.error('[comment] FORBIDDEN_WORDS is not a valid pattern:', err.message);

    return false;
  }
}

export async function postComment(ctx) {
  const { user, body } = ctx;

  if (isEmpty(user)) await captcha(ctx);

  checkRules(ctx, { url: { string: true, required: true }, comment: { string: true, required: true } }, body);

  const { comment, link, mail, nick, pid, rid, ua, url } = body;
  const now = new Date();
  const data = {
    link: textOf(link),
    mail: textOf(mail),
    nick: textOf(nick),
    pid: idOf(pid),
    rid: idOf(rid),
    ua: textOf(ua),
    url,
    comment,
    ip: ctx.ip,
    addr: ctx.region,
    insertedAt: datetime(now),
    user_id: user.objectId,
  };

  if (!isAdmin(user)) {
    const duplicate = await ctx.db.comments.select(
      [equals('url', url), equals('mail', data.mail), equals('nick', data.nick), equals('link', data.link), equals('comment', comment)],
      { limit: 1 },
    );

    if (duplicate.length) return fail(locale(ctx.lang, 'Duplicate Content'));

    const recentOne = await ctx.db.comments.select([equals('ip', ctx.ip), ['"insertedAt" > ?', datetime(now.getTime() - ctx.settings.ipqps * 1000)]], { limit: 1 });

    if (recentOne.length) return fail(locale(ctx.lang, 'Comment too fast!'));

    // COMMENT_AUDIT is on: a reader's comment waits for approval (so Waline never asked Akismet), unless it has a
    // FORBIDDEN_WORDS word.
    data.status = ctx.settings.audit ? 'waiting' : 'approved';
    if (forbidden(ctx.settings.forbiddenWords, comment)) data.status = 'spam';
  } else {
    data.status = 'approved';
  }

  const stamp = datetime(now);
  const id = await ctx.db.comments.insert({ ...data, user_id: data.user_id ?? null, createdAt: stamp, updatedAt: stamp });
  const saved = { ...data, objectId: id, createdAt: stamp, updatedAt: stamp };
  let parent;
  let parentUser;

  if (data.pid) {
    parent = await ctx.db.comments.byId(data.pid);
    if (parent?.user_id) parentUser = await ctx.db.users.byId(parent.user_id);
  }

  await prepare([comment, parent?.comment]);

  const answer = format(ctx, { ...saved, insertedAt: now }, user, [user]);

  ctx.background(async () => {
    await webhook(ctx, 'new_comment', { comment: { ...saved, rawComment: comment }, reply: parent });

    if (data.status !== 'spam') {
      const self = { ...format(ctx, { ...saved, insertedAt: now }, user, [user]), mail: saved.mail, rawComment: comment };
      const reply = parent ? { ...format(ctx, { ...parent }, user, parentUser ? [parentUser] : []), mail: parent.mail } : undefined;

      await notify(ctx, self, reply);
    }
  });

  return success(answer);
}

export async function putComment(ctx, id) {
  const { user, body } = ctx;
  const likeOnly = typeof body.like === 'boolean' && Object.keys(body).join() === 'like';

  if (!likeOnly) {
    if (isEmpty(user)) throw new HttpError(401);
    if (!isAdmin(user)) {
      const own = id !== null && (await ctx.db.comments.select([equals('user_id', user.objectId), equals('id', id)], { limit: 1 })).length;

      if (!own) throw new HttpError(403);
    }
  }

  const data = isAdmin(user) ? { ...body } : Object.fromEntries(Object.entries(body).filter(([key]) => key === 'comment' || key === 'like'));
  const old = id === null ? null : await ctx.db.comments.raw(id);

  if (!old || isEmpty(data)) return success();

  if (typeof data.like === 'boolean') data.like = Math.max((Number(old.like) || 0) + (data.like ? 1 : -1), 0);

  const changes = {};

  for (const [key, value] of Object.entries(data)) {
    if (key === 'id' || key === 'objectId') continue;
    changes[key] = value === null || typeof value === 'number' ? value : typeof value === 'boolean' ? Number(value) : textOf(value);
  }

  await ctx.db.comments.update(changes, [equals('id', id)]);

  // Waline answered the stored row merged with the change (its `id`, not `objectId`).
  const updated = { ...old, ...changes };
  const owner = updated.user_id ? await ctx.db.users.byId(updated.user_id) : undefined;

  await prepare([updated.comment]);

  const answer = format(ctx, { ...updated }, user, owner ? [owner] : []);

  if (old.status === 'waiting' && changes.status === 'approved' && old.pid) {
    const parent = await ctx.db.comments.byId(old.pid);

    if (parent) {
      const parentUser = parent.user_id ? await ctx.db.users.byId(parent.user_id) : undefined;

      await prepare([parent.comment]);

      const self = { ...answer, objectId: answer.objectId ?? updated.id, mail: updated.mail };
      const reply = { ...format(ctx, { ...parent }, user, parentUser ? [parentUser] : []), mail: parent.mail };

      ctx.background(() => notify(ctx, self, reply, true));
    }
  }

  return success(answer);
}

export async function deleteComment(ctx, id) {
  const { user } = ctx;

  if (isEmpty(user)) throw new HttpError(401);
  if (!isAdmin(user)) {
    const own = id !== null && (await ctx.db.comments.select([equals('user_id', user.objectId), equals('id', id)], { limit: 1 })).length;

    if (!own) throw new HttpError(403);
  }
  if (id !== null) await ctx.db.comments.remove([['"id" = ? OR "pid" = ? OR "rid" = ?', id, id, id]]);

  return success();
}

/** WEBHOOK: Waline posted {type, data} there for every new comment. */
async function webhook(ctx, type, data) {
  const url = String(ctx.env.WEBHOOK || '').trim();

  if (!url) return;

  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, data }) });
  } catch (err) {
    console.error('[webhook] failed:', err);
  }
}
