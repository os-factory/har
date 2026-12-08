// Star count for the header button, fetched once per build (or dev server start).
// Any failure (offline, rate limit) hides the count rather than breaking the page.
let cached: Promise<number | null> | undefined;

export function harStars(): Promise<number | null> {
  cached ??= fetch('https://api.github.com/repos/os-factory/har', {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(4000),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => (typeof d?.stargazers_count === 'number' ? d.stargazers_count : null))
    .catch(() => null);
  return cached;
}
