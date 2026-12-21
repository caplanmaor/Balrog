import tls from 'node:tls';

/**
 * Electron's Node is built on BoringSSL, not OpenSSL. The proxy library tunes its upstream TLS with
 * OpenSSL-only settings (`@SECLEVEL=0`, finite-field curves), which BoringSSL rejects outright, so
 * every HTTPS request through the proxy would fail. This keeps as much of the requested configuration
 * as BoringSSL accepts and falls back to its defaults for the rest.
 *
 * Cost: the upstream TLS fingerprint is BoringSSL's rather than the one the library asks for.
 */
export function installTlsCompat() {
  if (!process.versions.electron) return;
  const original = tls.createSecureContext;
  const patched: typeof tls.createSecureContext = (options) => {
    if (!options) return original(options);
    try {
      return original(options);
    } catch (first) {
      const cleaned: tls.SecureContextOptions = { ...options };
      if (typeof cleaned.ciphers === 'string') cleaned.ciphers = cleaned.ciphers.split(':').filter((c) => !c.startsWith('@')).join(':');
      if (typeof cleaned.ecdhCurve === 'string') cleaned.ecdhCurve = cleaned.ecdhCurve.split(':').filter((c) => !c.startsWith('ffdhe')).join(':');
      try {
        return original(cleaned);
      } catch {
        const { ciphers: _c, sigalgs: _s, ecdhCurve: _e, ...defaults } = cleaned;
        try { return original(defaults); } catch { throw first; }
      }
    }
  };
  tls.createSecureContext = patched;
}
