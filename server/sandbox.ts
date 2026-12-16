import { access } from "node:fs/promises";
import { join } from "node:path";
import express, { Router } from "express";
import { checkAccount } from "./accountGate.js";
import type { Auth } from "./betterAuth.js";

/** The sandbox pages' CSP: its own files only, nothing inline, never framed. */
export const SANDBOX_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** Where vite.sandbox.config.ts puts the hashed files. */
export const SANDBOX_ASSETS = "/sandbox-assets";

const sendText = (response: express.Response, status: number, text: string) => {
  response.status(status).type("text").send(text);
};

/**
 * The private sandbox: every path outside /api, for an account /api/me lets in. Anyone else goes
 * to /void. `dir` is the sandbox build, read only once the check passes.
 */
export function createSandbox(getAuth: () => Auth | undefined, ownerEmail: string | undefined, dir: string) {
  const router = Router();

  router.use(async (request, response, next) => {
    if (/^\/api(?:\/|$)/i.test(request.path)) {
      next("router");
      return;
    }
    response.setHeader("Content-Security-Policy", SANDBOX_CSP);
    response.setHeader("X-Robots-Tag", "noindex");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Cache-Control", "no-store");
    // /void is the resume's page; one that reaches the gate is misrouted, and must not redirect to itself.
    if ((request.method !== "GET" && request.method !== "HEAD") || request.path === "/void") {
      sendText(response, 404, "Not found.");
      return;
    }
    const checked = await checkAccount(getAuth(), ownerEmail, request.headers);
    if ("refused" in checked) {
      if (checked.refused === "unavailable" || checked.refused === "not_configured") {
        sendText(response, 503, "Sign-in is unavailable.");
      } else {
        response.status(302).setHeader("Location", "/void");
        response.end();
      }
      return;
    }
    try {
      await access(join(dir, "index.html"));
    } catch {
      sendText(response, 503, "The sandbox isn't built.");
      return;
    }
    next();
  });

  router.get("/", (_request, response, next) => {
    response.setHeader("Cache-Control", "private, no-store");
    response.sendFile("index.html", { root: dir }, (error) => error && next(error));
  });

  router.use(
    SANDBOX_ASSETS,
    (_request, response, next) => {
      // Never kept by the browser, so a signed-out page can't load a copy without the gate. send keeps a Cache-Control that is already set.
      response.setHeader("Cache-Control", "private, no-store");
      next();
    },
    express.static(join(dir, SANDBOX_ASSETS), { index: false, redirect: false, dotfiles: "ignore", fallthrough: true }),
  );

  router.use((_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    sendText(response, 404, "Not found.");
  });

  return router;
}
