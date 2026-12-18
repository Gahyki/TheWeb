import { access } from "node:fs/promises";
import { join } from "node:path";
import express, { Router } from "express";
import { checkAccount } from "./accountGate.js";
import { APP_PAGES, type AppPage, pageAt, rankAtLeast } from "./appPages.js";
import type { Auth } from "./betterAuth.js";
import type { AccountRole } from "./registrationContract.js";

/** The sandbox pages' CSP: its own files only, nothing inline, never framed. */
export const SANDBOX_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** vercel.json's CSP for the app host, which the site's page runs under at /sign-in; vercel.json's headers don't reach the landing. */
export const SITE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://www.gahyki.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests";

/** Where vite.sandbox.config.ts puts the hashed files. */
export const SANDBOX_ASSETS = "/sandbox-assets";

/** The app host's landing: the site's page, which shows it in place of the sign-in. */
export const LANDING_PATH = "/";
/** Each page in appPages.ts also needs its route and build check here. */
export const SANDBOX_PATH = "/sandbox";

const sendText = (response: express.Response, status: number, text: string) => {
  response.status(status).type("text").send(text);
};

/** The lowest role that opens `path`, or undefined when no page is there. Every account opens the landing; assets go with their page. */
function minimumRoleAt(path: string, pages: readonly AppPage[]): AccountRole | undefined {
  if (path === LANDING_PATH) {
    return "member";
  }
  return pageAt(path.startsWith(`${SANDBOX_ASSETS}/`) ? SANDBOX_PATH : path, pages)?.minimumRole;
}

export type GatedBuilds = {
  /** The site's build, whose index.html is the landing. */
  appDir: string;
  /** The sandbox build. */
  sandboxDir: string;
};

/** Where `npm run build` writes each, from the working directory; vercel.json bundles both into api/index.ts. */
export const BUILD_DIRS = { appDir: "dist", sandboxDir: "build/sandbox" } as const satisfies GatedBuilds;

/**
 * The app host's private pages: every path outside /api, for an account /api/me lets in whose role
 * ranks at or above the page's in `pages`. Anyone signed out goes to /sign-in, and any other path is a
 * 404. The builds are read only once the check passes.
 */
export function createAppGate(
  getAuth: () => Auth | undefined,
  ownerEmail: string | undefined,
  { appDir, sandboxDir }: GatedBuilds,
  pages: readonly AppPage[] = APP_PAGES,
) {
  const router = Router();

  router.use(async (request, response, next) => {
    if (/^\/api(?:\/|$)/i.test(request.path)) {
      next("router");
      return;
    }
    response.setHeader("Content-Security-Policy", SANDBOX_CSP);
    response.setHeader("X-Robots-Tag", "noindex");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    // send keeps a Cache-Control that is already set, so the browser keeps none of these files.
    response.setHeader("Cache-Control", "no-store");
    // /sign-in is the resume's page; one that reaches the gate is misrouted, and must not redirect to itself.
    if ((request.method !== "GET" && request.method !== "HEAD") || request.path === "/sign-in") {
      sendText(response, 404, "Not found.");
      return;
    }
    const checked = await checkAccount(getAuth(), ownerEmail, request.headers);
    if ("refused" in checked) {
      if (checked.refused === "unavailable" || checked.refused === "not_configured") {
        sendText(response, 503, "Sign-in is unavailable.");
      } else {
        response.status(302).setHeader("Location", "/sign-in");
        response.end();
      }
      return;
    }
    const minimum = minimumRoleAt(request.path, pages);
    if (!minimum || !rankAtLeast(checked.account.role, minimum)) {
      sendText(response, 404, "Not found.");
      return;
    }
    const landing = request.path === LANDING_PATH;
    try {
      await access(join(landing ? appDir : sandboxDir, "index.html"));
    } catch {
      sendText(response, 503, landing ? "The app isn't built." : "The sandbox isn't built.");
      return;
    }
    next();
  });

  router.get(LANDING_PATH, (_request, response, next) => {
    response.setHeader("Content-Security-Policy", SITE_CSP);
    response.sendFile("index.html", { root: appDir }, (error) => error && next(error));
  });

  router.get(SANDBOX_PATH, (_request, response, next) => {
    response.sendFile("index.html", { root: sandboxDir }, (error) => error && next(error));
  });

  router.use(
    SANDBOX_ASSETS,
    express.static(join(sandboxDir, SANDBOX_ASSETS), { index: false, redirect: false, dotfiles: "ignore", fallthrough: true }),
  );

  router.use((_request, response) => {
    sendText(response, 404, "Not found.");
  });

  return router;
}
