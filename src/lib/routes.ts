/**
 * Where the app is, as a value.
 *
 * A tab used to be a piece of component state, which meant the whole dashboard
 * lived at one URL and nothing in it could be linked to. A packet page is only
 * worth building if it can be pasted into a chat, so the location is the source
 * of truth and the tab is derived from it.
 *
 * Paths rather than hashes: nginx.conf already serves `try_files $uri $uri/
 * /index.html`, so a direct load of any path reaches the app.
 */
export type Route =
  | { kind: 'tab'; key: string }
  | { kind: 'packet'; chain: string; channel: string; sequence: string };

/** Transfers is the landing tab, so it lives at the root rather than at /transfers. */
export const TAB_PATHS: Record<string, string> = {
  transfers: '/',
  transactions: '/transactions',
  fees: '/fees',
  status: '/status',
};

export const DEFAULT_ROUTE: Route = { kind: 'tab', key: 'transfers' };

export function routeToPath(route: Route): string {
  if (route.kind === 'packet') {
    const { chain, channel, sequence } = route;
    return `/packet/${encodeURIComponent(chain)}/${encodeURIComponent(channel)}/${encodeURIComponent(sequence)}`;
  }
  return TAB_PATHS[route.key] ?? '/';
}

export function parseRoute(pathname: string): Route {
  const segments = pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (segments[0] === 'packet') {
    const [, chain, channel, sequence] = segments;
    // A partial packet path is not a page. Falling back to the landing tab
    // beats rendering a lookup that cannot be made.
    if (!chain || !channel || !sequence) return DEFAULT_ROUTE;
    return { kind: 'packet', chain, channel, sequence };
  }

  const key = Object.keys(TAB_PATHS).find((k) => TAB_PATHS[k] === `/${segments[0] ?? ''}`);
  return key ? { kind: 'tab', key } : DEFAULT_ROUTE;
}
