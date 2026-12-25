import { createHash } from 'node:crypto';
import type { Store } from './store.js';

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-csrf-token|x-xsrf-token|[\w-]*(token|secret|session|api-?key|auth)[\w-]*)$/i;
const HEADER_LINE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)(\s*:\s*)(.*)$/gm;
const JWT = /\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)([A-Za-z0-9_-]{4,})\b/g;
/** Token shapes that are secret wherever they turn up, such as in a file the target should not be serving. */
const KNOWN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
/** Lines like SecretAccessKey=... or db_password: ... in config files, environment dumps and form bodies. */
const KEY_VALUE = /(?<!\{\{)\b([\w.-]*(?:secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key)[\w.-]*[ \t]*[=:][ \t]*)(?!\{\{secret:)([^\s&"'<>,;{}()\u00a7]{8,})/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]{6,})(@)/gi;
const JSON_SECRET = /("(?:[\w-]*(?:token|secret|password|passwd|api_?key|session)[\w-]*)"\s*:\s*")([^"\\{}]{6,})(")/gi;
const PLACEHOLDER = /\{\{secret:[0-9a-f]{10}\}\}/g;
const COOKIE_ATTRS = /^(path|domain|expires|max-age|samesite|secure|httponly|priority|partitioned)$/i;

export const isSecretHeader = (name: string) => SECRET_HEADER.test(name);

/**
 * Swaps cookies, tokens and authorization values for stable placeholders before text goes to a model,
 * and puts the real values back when the app sends a request.
 */
export class Redactor {
  private byValue = new Map<string, string>();
  private byPlaceholder = new Map<string, string>();
  constructor(private store: Store) {
    for (const s of store.allSecrets()) { this.byValue.set(s.value, s.placeholder); this.byPlaceholder.set(s.placeholder, s.value); }
  }

  private hide(value: string): string {
    if (!value || /^\{\{secret:[0-9a-f]{10}\}\}$/.test(value)) return value;
    let p = this.byValue.get(value);
    if (!p) {
      p = `{{secret:${createHash('sha256').update(value).digest('hex').slice(0, 10)}}}`;
      this.byValue.set(value, p);
      this.byPlaceholder.set(p, value);
      this.store.putSecret(p, value);
    }
    return p;
  }

  /**
   * Hides one value. A signed token (JWT) keeps its header and payload, which say who it is for and are not secret,
   * and loses its signature, without which it is useless: an agent can read the claims but never holds a working token.
   */
  private hideValue(value: string): string {
    if (PLACEHOLDER.test(value)) { PLACEHOLDER.lastIndex = 0; return value; }
    const jwt = /^(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)([A-Za-z0-9_-]{4,})$/.exec(value);
    return jwt ? `${jwt[1]}${this.hide(jwt[2])}` : this.hide(value);
  }

  private hideHeaderValue(name: string, value: string): string {
    const n = name.toLowerCase();
    if (n === 'cookie') {
      return value.split(/;\s*/).map((c) => { const i = c.indexOf('='); return i === -1 ? c : `${c.slice(0, i)}=${this.hideValue(c.slice(i + 1))}`; }).join('; ');
    }
    if (n === 'set-cookie') {
      return value.split(/;\s*/).map((c, idx) => {
        const i = c.indexOf('=');
        if (i === -1 || (idx > 0 && COOKIE_ATTRS.test(c.slice(0, i)))) return c;
        return `${c.slice(0, i)}=${this.hideValue(c.slice(i + 1))}`;
      }).join('; ');
    }
    if (n === 'authorization' || n === 'proxy-authorization') {
      const m = /^(\S+)\s+(.+)$/.exec(value);
      // A short value is something typed by hand to see what happens, not a credential worth hiding.
      if (m) return m[2].length < 12 ? value : `${m[1]} ${this.hideValue(m[2])}`;
      return value.length < 12 ? value : this.hideValue(value);
    }
    return this.hideValue(value);
  }

  redactText(text: string): string {
    if (!text) return text;
    let out = text.replace(HEADER_LINE, (line, name: string, sep: string, value: string) =>
      SECRET_HEADER.test(name) && value ? `${name}${sep}${this.hideHeaderValue(name, value.replace(/\r$/, ''))}${value.endsWith('\r') ? '\r' : ''}` : line);
    out = out.replace(JWT, (_m, readable: string, signature: string) => `${readable}${this.hide(signature)}`);
    out = out.replace(KNOWN_TOKEN, (m) => this.hide(m));
    out = out.replace(URL_PASSWORD, (_m, a: string, v: string, c: string) => `${a}${this.hide(v)}${c}`);
    out = out.replace(KEY_VALUE, (_m, a: string, v: string) => `${a}${this.hideValue(v)}`);
    out = out.replace(JSON_SECRET, (_m, a: string, v: string, c: string) => `${a}${this.hideValue(v)}${c}`);
    // Any value already known to be secret, wherever it appears (for example echoed in a body).
    for (const [value, p] of this.byValue) if (value.length >= 8 && out.includes(value)) out = out.split(value).join(p);
    return out;
  }

  restoreText(text: string): string {
    return text.replace(PLACEHOLDER, (p) => this.byPlaceholder.get(p) ?? p);
  }

  redactDeep<T>(v: T): T { return this.walk(v, (s) => this.redactText(s)); }
  restoreDeep<T>(v: T): T { return this.walk(v, (s) => this.restoreText(s)); }

  private walk(v: any, f: (s: string) => string): any {
    if (typeof v === 'string') return f(v);
    if (Array.isArray(v)) return v.map((x) => this.walk(x, f));
    if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
      const o: any = {};
      for (const [k, x] of Object.entries(v)) o[k] = this.walk(x, f);
      return o;
    }
    return v;
  }
}
