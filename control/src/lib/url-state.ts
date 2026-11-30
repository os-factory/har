/**
 * Replace the query of the current URL without a server round trip.
 *
 * `router.replace` re-renders the (dynamic) server page and only updates the
 * address bar once that render arrives: a filter or drawer held in the URL then
 * waits seconds on a busy server, and a fast second change can be overwritten
 * by the first one landing late. For URL state the client alone reads (a table
 * filter, an open drawer), Next keeps `useSearchParams` / `usePathname` in sync
 * with `window.history.replaceState`, so the change is immediate. The state
 * must be `null`: an entry carrying Next's own state (`__NA`) is taken for one
 * of its navigations and not synced.
 */
export function replaceSearchParams(pathname: string, params: URLSearchParams): void {
  const query = params.toString();
  window.history.replaceState(null, '', query ? `${pathname}?${query}` : pathname);
}
