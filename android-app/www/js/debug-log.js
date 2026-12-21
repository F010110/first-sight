/**
 * Lightweight structured diagnostics & URL sanitizer for First-Sight Android debugging.
 * All logs print with `[FS]` prefix (visible in `adb logcat -s chromium:I` and WebView DevTools)
 * and are mirrored in a 120-entry ring buffer accessible via `window.__FS_DEBUG__.getLogs()`.
 * Never logs raw API keys.
 */

const MAX_LOG_ENTRIES = 120;
const logBuffer = [];

function safeSerialize(obj) {
  if (obj === undefined || obj === null) return '';
  if (typeof obj === 'string') return obj.slice(0, 320);
  try {
    return JSON.stringify(obj).slice(0, 420);
  } catch {
    return String(obj).slice(0, 320);
  }
}

export function fsLog(tag, detail = '') {
  const entry = {
    t: new Date().toISOString().slice(11, 23),
    level: 'info',
    tag: String(tag || 'app'),
    detail: detail && typeof detail === 'object' ? detail : String(detail || ''),
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_ENTRIES) logBuffer.shift();
  try {
    console.info(`[FS][${entry.tag}] ${safeSerialize(entry.detail)}`);
  } catch {}
}

export function fsError(tag, detail = '') {
  const entry = {
    t: new Date().toISOString().slice(11, 23),
    level: 'error',
    tag: String(tag || 'app'),
    detail: detail && typeof detail === 'object' ? detail : String(detail || ''),
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_ENTRIES) logBuffer.shift();
  try {
    console.error(`[FS][${entry.tag}] ${safeSerialize(entry.detail)}`);
  } catch {}
}

export function getFsLogs(limit = 60) {
  return logBuffer.slice(-Math.max(1, Number(limit) || 60));
}

/**
 * Auto-sanitize common mobile copy-paste mistakes in OpenAI-compatible Base URL:
 * - Removes whitespace/newlines
 * - Fixes partial overwrite tails like `.../compatible-mode/v1patible-mode/v1`
 * - Strips accidental trailing `/chat/completions`
 */
export function sanitizeVlmBaseUrl(rawUrl) {
  let s = String(rawUrl || '').replace(/[\r\n\t\s]+/g, '').trim();
  if (!s) return '';
  // Fix accidental tail left over from pasting over `/compatible-mode/v1`
  const compatIdx = s.indexOf('/compatible-mode/v1');
  if (compatIdx > 0) {
    s = s.slice(0, compatIdx + '/compatible-mode/v1'.length);
  }
  s = s.replace(/\/chat\/completions\/?$/i, '');
  s = s.replace(/\/+$/, '');
  return s;
}
