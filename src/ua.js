// Waline's think.uaParser(). Waline used ua-parser-js 2, which is AGPL; this uses 1.0 (MIT) and renames what 2 renamed.
import UAParser from 'ua-parser-js';

const OS_NAMES = { 'Mac OS': 'macOS' };
const OS_VERSIONS = { Windows: { 'NT 11.0': '11' } };

export function userAgent(text) {
  const result = new UAParser(String(text ?? '')).getResult();
  const os = { ...result.os };

  if (OS_NAMES[os.name]) os.name = OS_NAMES[os.name];
  if (OS_VERSIONS[os.name]?.[os.version]) os.version = OS_VERSIONS[os.name][os.version];

  return { browser: result.browser, os };
}
