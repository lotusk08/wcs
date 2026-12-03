// Waline's avatarUrl. A guest (a comment with no user_id: every reader's) gets the cat; a registered account's comment
// gets GRAVATAR_STR (default libravatar), rendered for the comment, with the cat as the image service's fallback.
import { render } from './template.js';

export const CAT = 'https://stevehoang.com/assets/img/cat.webp';

const LIBRAVATAR = 'https://seccdn.libravatar.org/avatar/{{mail | trim | lower | md5}}';
const GRAVATAR_HOST = /(^|\.)(gravatar\.com|libravatar\.org|cravatar\.(cn|com)|weavatar\.com|loli\.net|geekzu\.org)$/iu;

const guest = (comment) => Object.hasOwn(comment, 'user_id') && !comment.user_id;

export function withDefault(url, fallback) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!GRAVATAR_HOST.test(parsed.hostname) || !parsed.pathname.includes('/avatar/')) return url;
  parsed.searchParams.delete('default');
  parsed.searchParams.set('d', fallback);

  return parsed.toString();
}

export function createAvatar(template = LIBRAVATAR) {
  let source = template || LIBRAVATAR;

  try {
    render(source, {});
  } catch (err) {
    console.error('[avatar] GRAVATAR_STR cannot be used, falling back to libravatar:', err.message);
    source = LIBRAVATAR;
  }

  return (comment = {}) => {
    if (guest(comment)) return CAT;

    let url = '';

    try {
      url = render(source, comment).trim();
    } catch (err) {
      console.error('[avatar] GRAVATAR_STR failed:', err.message);
    }

    return url ? withDefault(url, CAT) : CAT;
  };
}

/** Wraps an avatar in AVATAR_PROXY once. */
export const proxied = (url, proxy) => (proxy && !String(url).includes(proxy) ? `${proxy}?url=${encodeURIComponent(url)}` : url);
