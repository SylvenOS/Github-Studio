/**
 * Health of the GitHub token pool, tracked per isolate. GitHub meters REST ("core"), search and GraphQL
 * separately (search allows only 30 requests a minute), so quota is tracked per resource: running out of
 * one never blocks the others. Requests go to the token with the most remaining quota; invalid tokens
 * (401) are benched entirely, rate-limited ones (403/429, secondary limits) only for that resource.
 */
export type Resource = 'core' | 'search' | 'graphql';

interface Quota {
  remaining: number;
  resetAt: number;
  downUntil: number;
}

export interface TokenState {
  token: string;
  label: string;
  /** Set when GitHub rejects the token itself. */
  invalidUntil: number;
  quota: Record<Resource, Quota>;
}

const states = new Map<string, TokenState>();

const freshQuota = (remaining: number): Quota => ({ remaining, resetAt: 0, downUntil: 0 });

export function poolFor(tokens: string[]): TokenState[] {
  return tokens.map((token, i) => {
    let s = states.get(token);
    if (!s) {
      s = { token, label: `token-${i + 1}`, invalidUntil: 0, quota: { core: freshQuota(5000), search: freshQuota(30), graphql: freshQuota(5000) } };
      states.set(token, s);
    }
    return s;
  });
}

export function isAvailable(t: TokenState, resource: Resource, now = Date.now()): boolean {
  const q = t.quota[resource];
  return t.invalidUntil <= now && q.downUntil <= now && (q.remaining > 0 || q.resetAt <= now);
}

/** Healthiest available token for a resource, excluding ones already tried for this request. Undefined if all are benched. */
export function pick(pool: TokenState[], resource: Resource, exclude: Set<TokenState> = new Set()): TokenState | undefined {
  const ok = pool.filter((t) => !exclude.has(t) && isAvailable(t, resource));
  if (!ok.length) return undefined;
  ok.sort((a, b) => b.quota[resource].remaining - a.quota[resource].remaining);
  // spread load between the two healthiest tokens
  return ok[Math.floor(Math.random() * Math.min(2, ok.length))];
}

/** Records quota headers and benches the token on auth / rate-limit failures. */
export function observe(t: TokenState, resource: Resource, res: Response) {
  const now = Date.now();
  const q = t.quota[resource];
  const rem = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  if (rem !== null && rem !== '') q.remaining = Number(rem);
  if (reset) q.resetAt = Number(reset) * 1000;
  if (res.status === 401) {
    t.invalidUntil = now + 3_600_000;
  } else if (res.status === 429 || (res.status === 403 && (q.remaining === 0 || res.headers.has('retry-after')))) {
    const retry = Number(res.headers.get('retry-after'));
    q.downUntil = Number.isFinite(retry) && retry > 0 ? now + retry * 1000 : Math.max(q.resetAt, now + 60_000);
  }
}

/** Marks a token exhausted after a GraphQL `RATE_LIMITED` error (HTTP 200). */
export function benchUntilReset(t: TokenState) {
  const q = t.quota.graphql;
  q.remaining = 0;
  q.downUntil = Math.max(q.resetAt, Date.now() + 60_000);
}

/** Public-safe summary (never the token values). Search is left out of health: its window is one minute. */
export function poolStatus(tokens: string[]) {
  const now = Date.now();
  return poolFor(tokens).map((t) => {
    const { core, graphql } = t.quota;
    const tightest = core.remaining <= graphql.remaining ? core : graphql;
    return {
      label: t.label,
      healthy: isAvailable(t, 'core', now) && isAvailable(t, 'graphql', now),
      remaining: tightest.remaining,
      resetAt: tightest.resetAt ? new Date(tightest.resetAt).toISOString() : null
    };
  });
}

export function resetTokenStates() {
  states.clear();
}
