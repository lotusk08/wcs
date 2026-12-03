// Waline's server messages and mail templates (src/locales, copied from @waline/vercel), chosen by the request's
// ?lang= as Waline did, rendered with the Nunjucks subset in template.js.
import de from './locales/de.json' with { type: 'json' };
import en from './locales/en.json' with { type: 'json' };
import es from './locales/es.json' with { type: 'json' };
import fr from './locales/fr.json' with { type: 'json' };
import id from './locales/id.json' with { type: 'json' };
import it from './locales/it.json' with { type: 'json' };
import jp from './locales/jp.json' with { type: 'json' };
import koKR from './locales/ko-KR.json' with { type: 'json' };
import ptBR from './locales/pt-BR.json' with { type: 'json' };
import ru from './locales/ru.json' with { type: 'json' };
import viVN from './locales/vi-VN.json' with { type: 'json' };
import zhCN from './locales/zh-CN.json' with { type: 'json' };
import zhTW from './locales/zh-TW.json' with { type: 'json' };
import { render } from './template.js';

const LOCALES = {
  'zh-cn': zhCN,
  'zh-tw': zhTW,
  en,
  'en-us': en,
  id,
  'id-id': id,
  it,
  'it-it': it,
  jp,
  'jp-jp': jp,
  ko: koKR,
  'ko-kr': koKR,
  de,
  es,
  fr,
  'fr-fr': fr,
  ru,
  'ru-ru': ru,
  vi: viVN,
  'vi-vn': viVN,
  'pt-br': ptBR,
};

const DEFAULT = 'en-us';

const pick = (lang, key) => (Object.hasOwn(LOCALES, lang) && LOCALES[lang][key]) || LOCALES[DEFAULT][key];

/**
 * Waline's locale(): the message for `key` in `lang` (English when missing), or `key` itself, rendered with `vars`.
 * A template this renderer cannot read (a custom MAIL_TEMPLATE, say) falls back to `fallback`'s message.
 */
export function locale(lang, key, vars = {}, fallback) {
  const code = String(lang || DEFAULT).toLowerCase();
  const message = pick(code, key) || key;

  try {
    return render(message, vars);
  } catch (err) {
    if (fallback === undefined) throw err;
    console.error(`[locale] ${JSON.stringify(String(key).slice(0, 40))} cannot be rendered (${err.message}); using ${fallback}`);

    return render(pick(code, fallback) || fallback, vars);
  }
}
