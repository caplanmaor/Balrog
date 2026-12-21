import type { Scope, ScopeRule } from './types.js';

const globToRegex = (glob: string) =>
  new RegExp('^' + glob.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

function matches(rule: ScopeRule, u: URL): boolean {
  const scheme = u.protocol.replace(':', '');
  if (rule.scheme && rule.scheme !== scheme) return false;
  const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : 80;
  if (rule.port && rule.port !== port) return false;
  if (!globToRegex(rule.host).test(u.hostname.toLowerCase())) return false;
  if (rule.pathPrefix && !u.pathname.startsWith(rule.pathPrefix)) return false;
  return true;
}

/** An empty include list means nothing is in scope. Excludes always win. */
export function inScope(scope: Scope, url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (scope.exclude.some((r) => matches(r, u))) return false;
  return scope.include.some((r) => matches(r, u));
}

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
