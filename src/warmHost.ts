// Asks early for the other host's page and the built files it loads, so the switch can take them from the browser's cache.

/** Each address on its way, with when its answer has ended; taken out then, so a later ask asks again. */
const asked = new Map<string, Promise<void>>();

/** The paths of the built files among `files` (src or href values on `here`), each once: both hosts serve one build. */
const builtPaths = (files: Iterable<string>, here: string) => [
  ...new Set(
    [...files]
      .map((href) => new URL(href, here))
      .filter((url) => url.origin === here && url.pathname.startsWith("/assets/"))
      .map((url) => url.pathname),
  ),
];

/** Each of the built files among `files` on `here`, at `origin`. */
export function builtUrls(origin: string, files: Iterable<string>, here: string) {
  return builtPaths(files, here).map((path) => `${origin}${path}`);
}

/** Whether `fresh`, from a page this host serves now, are the same built files as `own`: after a deploy, neither host has `own`. */
export function sameBuild(own: Iterable<string>, fresh: Iterable<string>, here: string) {
  const ownPaths = builtPaths(own, here);
  const freshPaths = new Set(builtPaths(fresh, here));
  return ownPaths.length > 0 && ownPaths.length === freshPaths.size && ownPaths.every((path) => freshPaths.has(path));
}

/** A document's built files: its module script, the chunks it preloads, its stylesheet. */
const builtFiles = (page: ParentNode) =>
  [...page.querySelectorAll('script[type="module"][src], link[rel="modulepreload"][href], link[rel="stylesheet"][href]')].map(
    (element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "",
  );

/**
 * Asks for `url` unless it is on its way already; resolves once its answer has ended (its resource timing entry) or
 * failed, or at once if it can't be asked. That entry also comes for a body cut short, so asking again fetches anew,
 * or takes a whole file from the cache.
 */
export function warm(url: string) {
  let ended = asked.get(url);
  if (!ended) {
    ended = new Promise<void>((resolve) => {
      const observer = new PerformanceObserver((entries) => {
        if (entries.getEntriesByName(url).length > 0) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe({ type: "resource" });
      // Opaque here, as the hosts send no CORS headers, but kept for the other host's page. With cookies, as that
      // page's own loads are: so they share one connection, and one cache entry where the cache keys on credentials.
      fetch(url, { mode: "no-cors", credentials: "include", priority: "low" }).catch(() => {
        observer.disconnect();
        resolve();
      });
    })
      .catch(() => {})
      .finally(() => asked.delete(url));
    asked.set(url, ended);
  }
  return ended;
}

/**
 * Asks for `page` on `origin`, and for this page's built files there if `ownPage`, a page this host serves, still
 * loads them. Resolves once each answer has ended or failed, and never rejects: the switch waits on it.
 */
export async function warmHost(origin: string, page: string, ownPage: string) {
  const here = window.location.origin;
  const files = builtFiles(document);
  const pageEnded = warm(`${origin}${page}`);
  const same = await fetch(ownPage, { cache: "no-cache" })
    .then((response) => (response.ok ? response.text() : ""))
    .then((html) => sameBuild(files, builtFiles(new DOMParser().parseFromString(html, "text/html")), here))
    .catch(() => false);
  await Promise.all([pageEnded, ...(same ? builtUrls(origin, files, here).map(warm) : [])]);
}
