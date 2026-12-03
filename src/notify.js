// Waline's notify service: a new comment goes to the site's author (the push channels set, else a mail to
// AUTHOR_EMAIL) and, as a reply, to the parent comment's author by mail. Mail goes out over SMTP through Workers'
// TCP sockets: SMTP_SERVICE (a well-known service) or SMTP_HOST/SMTP_PORT/SMTP_SECURE, with SMTP_USER/SMTP_PASS.
import crypto from 'node:crypto';

import { WorkerMailer } from 'worker-mailer';

import { locale } from './locales.js';
import { isEmpty } from './request.js';
import { render as renderTemplate } from './template.js';

// nodemailer's well-known services that Waline's SMTP_SERVICE named, for the ones reachable on 465 or 587 (Workers
// cannot open port 25).
const SERVICES = {
  126: { host: 'smtp.126.com', port: 465, secure: true },
  163: { host: 'smtp.163.com', port: 465, secure: true },
  aliyun: { host: 'smtp.aliyun.com', port: 465, secure: true },
  fastmail: { host: 'smtp.fastmail.com', port: 465, secure: true },
  gmail: { host: 'smtp.gmail.com', port: 465, secure: true },
  hotmail: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  outlook: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  outlook365: { host: 'smtp.office365.com', port: 587, secure: false },
  icloud: { host: 'smtp.mail.me.com', port: 587, secure: false },
  mailgun: { host: 'smtp.mailgun.org', port: 465, secure: true },
  mailjet: { host: 'in.mailjet.com', port: 587, secure: false },
  postmark: { host: 'smtp.postmarkapp.com', port: 2525, secure: false },
  qq: { host: 'smtp.qq.com', port: 465, secure: true },
  qqex: { host: 'smtp.exmail.qq.com', port: 465, secure: true },
  sendgrid: { host: 'smtp.sendgrid.net', port: 587, secure: false },
  ses: { host: 'email-smtp.us-east-1.amazonaws.com', port: 465, secure: true },
  yahoo: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
  yandex: { host: 'smtp.yandex.ru', port: 465, secure: true },
  zoho: { host: 'smtp.zoho.com', port: 465, secure: true },
};

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The SMTP connection from the variables, or null when no mail service is set. */
function smtpOf(env) {
  const service = text(env.SMTP_SERVICE);
  const host = text(env.SMTP_HOST);

  if (!service && !host) return null;

  const known = service ? SERVICES[service.toLowerCase().replace(/[\s_-]/gu, '')] : null;

  if (service && !known && !host) {
    console.error(`[mail] SMTP_SERVICE ${JSON.stringify(service)} is not known here; set SMTP_HOST, SMTP_PORT and SMTP_SECURE instead.`);

    return null;
  }

  const secure = text(env.SMTP_SECURE);
  const config = known || {
    host,
    port: Math.trunc(Number(env.SMTP_PORT)) || (secure && secure !== 'false' ? 465 : 587),
    secure: Boolean(secure) && secure !== 'false',
  };

  return {
    ...config,
    startTls: !config.secure,
    credentials: { username: String(env.SMTP_USER ?? ''), password: String(env.SMTP_PASS ?? '') },
    authType: ['plain', 'login', 'cram-md5'],
    socketTimeoutMs: 15_000,
    responseTimeoutMs: 15_000,
  };
}

export const hasMail = (env) => Boolean(text(env.SMTP_HOST) || text(env.SMTP_SERVICE));

/** Waline's `from`: "SENDER_NAME" <SENDER_EMAIL>, or SMTP_USER. */
function sender(env) {
  const name = text(env.SENDER_NAME);
  const email = text(env.SENDER_EMAIL);

  return name && email ? { name, email } : { email: text(env.SMTP_USER) };
}

/** Sends one mail; throws when it cannot. */
export async function sendMail(env, { to, subject, html }) {
  const smtp = smtpOf(env);

  if (!smtp) return false;
  if (!to) throw new Error('No recipients defined');

  await WorkerMailer.send(smtp, { from: sender(env), to, subject, html });

  return true;
}

const siteOf = (ctx, self) => ({
  name: ctx.env.SITE_NAME,
  url: ctx.settings.siteUrl,
  postUrl: `${ctx.settings.siteUrl}${self.url}#${self.objectId}`,
});

const say = (ctx, template, data, fallback) => locale(ctx.lang, template, data, fallback);

const CHANNELS = {
  async wechat(ctx, { title }, self, parent) {
    const key = text(ctx.env.SC_KEY);

    if (!key) return false;

    const data = { self, parent, site: siteOf(ctx, self) };
    const template =
      text(ctx.env.SC_TEMPLATE) ||
      `{{site.name|safe}} 有新评论啦
【评论者昵称】：{{self.nick}}
【评论者邮箱】：{{self.mail}}
【内容】：{{self.comment}}
【地址】：{{site.postUrl}}`;
    const form = new FormData();

    form.append('text', say(ctx, title, data, 'MAIL_SUBJECT_ADMIN'));
    form.append('desp', say(ctx, template, data));

    return (await fetch(`https://sctapi.ftqq.com/${key}.send`, { method: 'POST', body: form })).json();
  },

  async qywxAmWechat(ctx, { title }, self, parent) {
    const config = text(ctx.env.QYWX_AM);

    if (!config) return false;

    const parts = config.split(',');
    const comment = self.comment.replaceAll(/<a href="(?<url>.*?)">(?<text>.*?)<\/a>/gu, '\n[$2] $1\n').replaceAll(/<[^>]+>/gu, '');
    const data = { self: { ...self, comment }, postName: self.url, parent, site: siteOf(ctx, self) };
    const template =
      text(ctx.env.WX_TEMPLATE) ||
      `💬 {{site.name|safe}}的文章《{{postName}}》有新评论啦
【评论者昵称】：{{self.nick}}
【评论者邮箱】：{{self.mail}}
【内容】：{{self.comment}}
<a href='{{site.postUrl}}'>查看详情</a>`;
    const heading = say(ctx, title, data, 'MAIL_SUBJECT_ADMIN');
    const desp = say(ctx, template, data);
    const query = new URLSearchParams({ corpid: `${parts[0]}`, corpsecret: `${parts[1]}` });
    const proxy = text(ctx.env.QYWX_PROXY);
    const base = proxy ? `http://${proxy}${text(ctx.env.QYWX_PROXY_PORT) ? `:${text(ctx.env.QYWX_PROXY_PORT)}` : ''}` : 'https://qyapi.weixin.qq.com';
    const { access_token: token } = await (await fetch(`${base}/cgi-bin/gettoken?${query}`, { headers: { 'content-type': 'application/json' } })).json();

    return (
      await fetch(`${base}/cgi-bin/message/send?access_token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          touser: `${parts[2]}`,
          agentid: `${parts[3]}`,
          msgtype: 'mpnews',
          mpnews: {
            articles: [
              {
                title: heading,
                thumb_media_id: `${parts[4]}`,
                author: 'Waline Comment',
                content_source_url: `${data.site.postUrl}`,
                content: desp.replaceAll('\n', '<br/>'),
                digest: desp,
              },
            ],
          },
        }),
      })
    ).json();
  },

  async qq(ctx, _mail, self, parent) {
    const key = text(ctx.env.QMSG_KEY);

    if (!key) return false;

    const comment = self.comment.replaceAll(/<a href="(?:.*?)">(?:.*?)<\/a>/gu, '').replaceAll(/<[^>]+>/gu, '');
    const data = { self: { ...self, comment }, parent, site: siteOf(ctx, self) };
    const template =
      text(ctx.env.QQ_TEMPLATE) ||
      `💬 {{site.name|safe}} 有新评论啦
{{self.nick}} 评论道：
{{self.comment}}
仅供预览评论，请前往上述页面查看完整內容。`;
    const host = text(ctx.env.QMSG_HOST) ? text(ctx.env.QMSG_HOST).replace(/\/$/u, '') : 'https://qmsg.zendee.cn';
    const body = new URLSearchParams({ qq: String(ctx.env.QQ_ID ?? 'undefined'), msg: say(ctx, template, data) }).toString();

    return (await fetch(`${host}/send/${key}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).json();
  },

  // Waline's telegram() answered nothing, so the author's mail still went out with it.
  async telegram(ctx, _mail, self, parent) {
    const token = text(ctx.env.TG_BOT_TOKEN);
    const chat = text(ctx.env.TG_CHAT_ID);

    if (!token || !chat) return false;

    const links = (self.comment.match(/<a href="(?:.*?)">(?:.*?)<\/a>/gu) || []).map(
      (link) =>
        `[Link: ${link.replaceAll(/<a href="(?<url>.*?)">(?<text>.*?)<\/a>/gu, '$2')}](${link.replaceAll(/<a href="(?<url>.*?)">(?<text>.*?)<\/a>/gu, '$1')})  `,
    );
    const commentLink = links.length ? `\n${links.join('')}\n` : '';
    const comment = self.comment.replaceAll(/<a href="(?<url>.*?)">(?<text>.*?)<\/a>/gu, '[Link:$2]').replaceAll(/<[^>]+>/gu, '');
    const template =
      text(ctx.env.TG_TEMPLATE) ||
      `💬 *[{{site.name}}]({{site.url}}) 有新评论啦*

*{{self.nick}}* 回复说：

\`\`\`
{{self.comment-}}
\`\`\`
{{-self.commentLink}}
*邮箱：*\`{{self.mail}}\`
*审核：*{{self.status}}

仅供评论预览，点击[查看完整內容]({{site.postUrl}})`;
    const data = { self: { ...self, comment, commentLink }, parent, site: siteOf(ctx, self) };
    const result = await (
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: say(ctx, template, data), parse_mode: 'MarkdownV2' }),
      })
    ).json();

    if (!result.ok) console.error(`[notify] Telegram failed: ${JSON.stringify(result)}`);

    return undefined;
  },

  async pushplus(ctx, { title, content }, self, parent) {
    const key = text(ctx.env.PUSH_PLUS_KEY);

    if (!key) return false;

    const data = { self, parent, site: siteOf(ctx, self) };
    const form = new URLSearchParams();

    for (const [name, variable] of [
      ['topic', 'PUSH_PLUS_TOPIC'],
      ['template', 'PUSH_PLUS_TEMPLATE'],
      ['channel', 'PUSH_PLUS_CHANNEL'],
      ['webhook', 'PUSH_PLUS_WEBHOOK'],
      ['callbackUrl', 'PUSH_PLUS_CALLBACKURL'],
    ]) {
      if (text(ctx.env[variable])) form.set(name, text(ctx.env[variable]));
    }

    const heading = say(ctx, title, data, 'MAIL_SUBJECT_ADMIN');
    const body = say(ctx, content, data, 'MAIL_TEMPLATE_ADMIN');

    if (heading) form.set('title', heading);
    if (body) form.set('content', body);

    return (await fetch(`http://www.pushplus.plus/send/${key}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() })).json();
  },

  async discord(ctx, { title }, self, parent) {
    const url = text(ctx.env.DISCORD_WEBHOOK);

    if (!url) return false;

    const data = { self, parent, site: siteOf(ctx, self) };
    const heading = say(ctx, title, data, 'MAIL_SUBJECT_ADMIN');
    const body = say(
      ctx,
      text(ctx.env.DISCORD_TEMPLATE) ||
        `💬 {{site.name|safe}} 有新评论啦
    【评论者昵称】：{{self.nick}}
    【评论者邮箱】：{{self.mail}}
    【内容】：{{self.comment}}
    【地址】：{{site.postUrl}}`,
      data,
    );

    return (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `${heading}\n${body}` }) })).statusText || 'sent';
  },

  // Like telegram(), Waline's lark() answered nothing.
  async lark(ctx, { title }, self, parent) {
    const url = text(ctx.env.LARK_WEBHOOK);

    if (!url) return false;

    const data = { self: { ...self, comment: self.comment.replaceAll(/<[^>]+>/giu, '') }, parent, site: siteOf(ctx, self) };
    const body = renderTemplate(
      text(ctx.env.LARK_TEMPLATE) ||
        '【网站名称】：{{site.name|safe}} \n【评论者昵称】：{{self.nick}}\n【评论者邮箱】：{{self.mail}}\n【内容】：{{self.comment}}【地址】：{{site.postUrl}}',
      data,
    );
    const message = {
      msg_type: 'post',
      content: { post: { en_us: { title: say(ctx, title, data, 'MAIL_SUBJECT_ADMIN'), content: [[{ tag: 'text', text: body }]] } } },
    };
    const secret = text(ctx.env.LARK_SECRET);
    let sign = {};

    if (secret) {
      const timestamp = Math.trunc(Date.now() / 1000);

      sign = { timestamp, sign: crypto.createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64') };
    }

    const result = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...sign, ...message }) })).json();

    if (result.status !== 200) console.error(`[notify] Lark failed: ${JSON.stringify(result)}`);

    return undefined;
  },
};

async function channel(name, run) {
  try {
    return await run();
  } catch (err) {
    console.error(`[notify] ${name} failed:`, err);

    return undefined;
  }
}

/**
 * Waline's notify.run(): `self` and `parent` are formatted comments with their `mail` put back. Runs after the
 * answer (ctx.background), so a slow channel or mail server does not hold up the reader.
 */
export async function notify(ctx, self, parent, disableAuthorNotify = false) {
  const { env, settings } = ctx;
  const mails = [];
  const isAdminComment = self.type === 'administrator';
  const isReplyAdmin = parent?.type === 'administrator';
  const isSelf =
    parent &&
    (parent.user_id && self.user_id ? parent.user_id === self.user_id : (parent.mail || '').toLowerCase() === (self.mail || '').toLowerCase());
  const title = settings.mail.subjectAdmin || 'MAIL_SUBJECT_ADMIN';
  const content = settings.mail.templateAdmin || 'MAIL_TEMPLATE_ADMIN';

  if (!text(env.DISABLE_AUTHOR_NOTIFY) && !isAdminComment && !disableAuthorNotify) {
    const results = [];

    for (const [name, run] of Object.entries(CHANNELS)) {
      results.push(await channel(name, () => run(ctx, { title, content }, self, parent)));
    }

    if (results.every((item) => isEmpty(item))) mails.push({ to: text(env.AUTHOR_EMAIL), title, content, fallback: 'ADMIN' });
  }

  // With no social sign-in, Waline's "fake mail" pattern was /@()$/: an address ending in "@".
  if (parent && !/@$/u.test(String(parent.mail)) && !isSelf && !isReplyAdmin && self.status !== 'waiting') {
    mails.push({ to: parent.mail, title: settings.mail.subject || 'MAIL_SUBJECT', content: settings.mail.template || 'MAIL_TEMPLATE', fallback: '' });
  }

  if (!hasMail(env)) return;

  const data = { self, parent, site: siteOf(ctx, self) };

  for (const mail of mails) {
    try {
      await sendMail(env, {
        to: mail.to,
        subject: say(ctx, mail.title, data, `MAIL_SUBJECT${mail.fallback ? `_${mail.fallback}` : ''}`),
        html: say(ctx, mail.content, data, `MAIL_TEMPLATE${mail.fallback ? `_${mail.fallback}` : ''}`),
      });
      console.log('[notify] mail sent');
    } catch (err) {
      console.error('[notify] mail failed:', err);
    }
  }
}
