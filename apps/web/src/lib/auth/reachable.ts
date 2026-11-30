// Is Supabase answering? When it is down (locally: Docker or `pnpm db:up` not
// running), the Supabase client retries a session refresh for about 30
// seconds before giving up and signing you out. So the middleware asks this
// first: one quick request to the auth health check, remembered for a few
// seconds, and a plain page instead of a 30-second wait when it fails.

/** How long one check may take before Supabase counts as down. */
export const PROBE_TIMEOUT_MS = 1_500;
/** How long an answer is remembered: up for longer, down only briefly so recovery shows fast. */
export const UP_FOR_MS = 15_000;
export const DOWN_FOR_MS = 2_000;
/** The longest the middleware waits for the session check itself. */
export const SESSION_TIMEOUT_MS = 4_000;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

let cache: { url: string; up: boolean; until: number } | null = null;

/** Forget the remembered answer (tests, and the unavailable page's own check). */
export function forgetReachable(): void {
  cache = null;
}

/**
 * True when the Supabase auth service answers. A gateway error (502, 503,
 * 504) means the gateway is up but auth is not, so that counts as down; any
 * other answer, even 401, means it is there.
 */
export async function supabaseReachable(
  url: string | undefined,
  o: { anonKey?: string; fetchImpl?: Fetch; now?: () => number; fresh?: boolean } = {},
): Promise<boolean> {
  if (!url) return true; // Not configured: nothing to check, let the normal path say so.
  const now = o.now ?? Date.now;
  if (!o.fresh && cache && cache.url === url && cache.until > now()) return cache.up;
  const doFetch = o.fetchImpl ?? fetch;
  let up: boolean;
  try {
    const res = await doFetch(`${url.replace(/\/$/, "")}/auth/v1/health`, {
      headers: o.anonKey ? { apikey: o.anonKey } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      cache: "no-store",
    });
    up = ![502, 503, 504].includes(res.status);
  } catch {
    up = false;
  }
  cache = { url, up, until: now() + (up ? UP_FOR_MS : DOWN_FOR_MS) };
  return up;
}

/** Resolves with the promise's value, or `onTimeout` when it takes longer than `ms`. */
export function within<T, U>(p: Promise<T>, ms: number, onTimeout: U): Promise<T | U> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<U>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Where the middleware sends a page while Supabase is down; `from` is where to go back to. */
export function unavailablePath(pathname: string, search = ""): string {
  const from = `${pathname}${search}`;
  return `/unavailable?from=${encodeURIComponent(from)}`;
}
