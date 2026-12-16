// The public site and its sign-in host, which vercel.json splits by host. No imports: vite.config.ts and the tests read this too.

/** Each site and its app host: production's, and the local pair `vite preview` serves (see vite.config.ts). */
export const HOST_PAIRS = [
  { site: "www.gahyki.com", app: "app.gahyki.com" },
  { site: "site.localhost", app: "app.localhost" },
] as const;

/**
 * On a site host, the app's origin; on an app host, the site's. Any other host is "single", with /void in place:
 * 127.0.0.1, localhost, and Vercel's previews, which have no sign-in API, so their form says sign-in is unavailable.
 */
export type HostRole = { role: "site"; app: string } | { role: "app"; site: string } | { role: "single" };

export function hostRole({ protocol, hostname, port }: { protocol: string; hostname: string; port: string }): HostRole {
  const origin = (host: string) => `${protocol}//${host}${port ? `:${port}` : ""}`;
  for (const pair of HOST_PAIRS) {
    if (hostname === pair.site) {
      return { role: "site", app: origin(pair.app) };
    }
    if (hostname === pair.app) {
      return { role: "app", site: origin(pair.site) };
    }
  }
  return { role: "single" };
}

/** A vercel.json `source` as Vercel matches it: the whole path, case-sensitive. Ours use only `:name(...)` params. */
export function vercelSource(source: string) {
  if (/:\w+(?![\w(])/.test(source)) {
    throw new Error(`Unsupported vercel.json source: ${source}`);
  }
  return new RegExp(`^${source.replace(/:(\w+)\(/g, "(?<$1>")}$`);
}
