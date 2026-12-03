// The server's settings. What has one right value is fixed here; the rest is read from the Worker's variables and
// secrets (wrangler.jsonc `vars`, the dashboard, `wrangler secret put`). See README, Settings.
const SITE_URL = 'https://stevehoang.com';
const SERVER_URL = 'https://line.stevehoang.com';
export const SECURE_DOMAINS = ['stevehoang.com', 'line.stevehoang.com'];
export const TABLES = { comment: 'wl_Comment', counter: 'wl_Counter', users: 'wl_Users', passkeys: 'wl_Passkeys' };

const isFalse = (value) => typeof value === 'string' && ['0', 'false'].includes(value.trim().toLowerCase());
const isTrue = (value) => String(value ?? '').trim().toLowerCase() === 'true';
const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** Settings for one request, from the Worker's `env`. */
export function settings(env = {}) {
  const levels = text(env.LEVELS);
  const avatarProxy = text(env.AVATAR_PROXY);
  const ipqps = String(env.IPQPS ?? '').trim();

  return {
    env,
    siteName: text(env.SITE_NAME),
    siteUrl: SITE_URL,
    // The address Waline put in its mails. Fixed, so a request's Host cannot put another host (with a sign-in token
    // in it) into the reset-password mail; the local server sets SERVER_URL to its own origin.
    serverUrl: text(env.SERVER_URL) || SERVER_URL,
    jwtKey: text(env.JWT_TOKEN),
    audit: true,
    disableRegion: true,
    markdownConfig: text(env.MARKDOWN_CONFIG) || '{}',
    avatarProxy: avatarProxy && !isFalse(avatarProxy) ? avatarProxy : '',
    gravatar: text(env.GRAVATAR_STR),
    ipqps: ipqps !== '' && Number.isFinite(Number(ipqps)) ? Number(ipqps) : 60,
    forbiddenWords: text(env.FORBIDDEN_WORDS) ? text(env.FORBIDDEN_WORDS).split(/\s*,\s*/u).filter(Boolean) : [],
    levels: !levels || isFalse(levels) ? false : levels.split(/\s*,\s*/u).map(Number),
    allowRegister: isTrue(env.ALLOW_REGISTER),
    recaptchaSecret: text(env.RECAPTCHA_V3_SECRET),
    turnstileSecret: text(env.TURNSTILE_SECRET),
    mail: {
      subject: text(env.MAIL_SUBJECT),
      template: text(env.MAIL_TEMPLATE),
      subjectAdmin: text(env.MAIL_SUBJECT_ADMIN),
      templateAdmin: text(env.MAIL_TEMPLATE_ADMIN),
    },
  };
}
