import { join } from "node:path";
import type { BetterAuthOptions } from "better-auth";
import { toNodeHandler } from "better-auth/node";
import { TWO_FACTOR_ERROR_CODES } from "better-auth/plugins/two-factor";
import express, { type ErrorRequestHandler } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { parseAuthConfig } from "./authConfig.js";
import {
  type Auth,
  type AuthCookie,
  createAuth,
  createPool,
  hasAuthCookie,
  HTTP_AUTH_ROUTES,
  SECOND_FACTOR_PATHS,
} from "./betterAuth.js";
import {
  getSmtpConfig,
  sendOwnerAlert,
  sendContactMessage,
  type ContactMessage,
} from "./contact.js";
import { parseContact } from "./contactInput.js";
import { createGithubService } from "./getGithubApi.js";
import { createSignInLog, type SendAlert } from "./authLog.js";
import { createRequireAccount } from "./accountGate.js";
import { BUILD_DIRS, createAppGate } from "./appGate.js";
import { APP_PAGES, type AppPage, menuFor } from "./appPages.js";
import { getProfileAge, parseProfileBirthMonth } from "./profileAge.js";
import { type MeResponse, REGISTER_PATHS } from "./registrationContract.js";
import { type GlobalBudget, REGISTER_BUDGET, SIGN_IN_BUDGET, takeBudget } from "./signInBudget.js";

// Better Auth's default basePath, which createAuthOptions keeps.
const AUTH_PATH = "/api/auth";

type AppOptions = {
  env?: NodeJS.ProcessEnv;
  sendEmail?: (message: ContactMessage) => Promise<void>;
  /** Mails the owner about sign-ins; defaults to the contact SMTP when it is set up. */
  sendAlert?: SendAlert;
  contactRateLimit?: number;
  signInBudget?: GlobalBudget;
  /** The three registration steps' shared global budget. */
  registerBudget?: GlobalBudget;
  githubFetch?: typeof fetch;
  /** Replaces the Postgres pool, e.g. with an in-memory adapter in tests. */
  authDatabase?: BetterAuthOptions["database"];
  /** The sandbox build; defaults to BUILD_DIRS's. */
  sandboxDir?: string;
  /** The site's build, whose index.html is the app host's landing; defaults to BUILD_DIRS's. */
  appDir?: string;
  /** The app host's pages and their roles; defaults to APP_PAGES. */
  appPages?: readonly AppPage[];
};

function parseInteger(
  value: string | undefined,
  name: string,
  fallback: number,
  minimum = 1,
) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
  }

  return parsed;
}

export function createApp(options: AppOptions = {}) {
  const env = options.env ?? process.env;
  const smtpConfig = getSmtpConfig(env);
  const sendAlert =
    options.sendAlert ??
    (smtpConfig ? (subject: string, text: string) => sendOwnerAlert(smtpConfig, subject, text) : undefined);
  const profileBirthMonth = parseProfileBirthMonth(
    env.PROFILE_BIRTH_YEAR,
    env.PROFILE_BIRTH_MONTH,
  );
  const profileTimeZone = env.PROFILE_TIME_ZONE ?? "America/Vancouver";
  new Intl.DateTimeFormat("en-US", { timeZone: profileTimeZone });
  const app = express();
  // On Vercel (which sets VERCEL=1) requests always arrive through exactly
  // one trusted proxy; without this, req.ip is a shared internal address and
  // the contact rate limiter would throttle ALL visitors as one client.
  const trustedProxyHops = parseInteger(
    env.TRUST_PROXY_HOPS,
    "TRUST_PROXY_HOPS",
    env.VERCEL ? 1 : 0,
    0,
  );
  const rateLimitWindowMs = parseInteger(
    env.CONTACT_RATE_LIMIT_WINDOW_MS,
    "CONTACT_RATE_LIMIT_WINDOW_MS",
    15 * 60 * 1000,
  );
  const contactRateLimit = options.contactRateLimit ??
    parseInteger(env.CONTACT_RATE_LIMIT, "CONTACT_RATE_LIMIT", 5);
  const allowedOrigins = new Set(
    (env.APP_ORIGIN ?? "http://localhost:5173,http://127.0.0.1:5173")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  // Sign-in trusts only BETTER_AUTH_URL's origin; APP_ORIGIN is the contact form's.
  const authSettings = parseAuthConfig(env);
  if ("error" in authSettings) {
    console.error("Sign-in is not configured.", authSettings.error);
  }
  const authConfig = "config" in authSettings ? authSettings.config : undefined;
  const signInLog = createSignInLog(sendAlert, authConfig?.ownerEmail);
  // Global budgets, each with the code its refusals are logged with. Sign-in's caps password checks; registration's, what reaches Better Auth.
  const budgetFor = (path: string) =>
    path === "/sign-in/email"
      ? { name: path, budget: options.signInBudget ?? SIGN_IN_BUDGET, logCode: "SIGN_IN_BUDGET" }
      : REGISTER_PATHS.has(path)
        ? { name: "/register", budget: options.registerBudget ?? REGISTER_BUDGET, logCode: "REGISTER_BUDGET" }
        : undefined;
  let auth: Auth | undefined;
  const getAuth = () => {
    if (authConfig && !auth) {
      auth = createAuth(authConfig, options.authDatabase ?? createPool(authConfig.databaseUrl));
    }
    return auth;
  };

  app.disable("x-powered-by");
  app.set("trust proxy", trustedProxyHops);
  app.use(helmet());
  app.use("/api", (_request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    next();
  });
  // Filtered before Better Auth, whose rate limiter stores a row for every path it sees.
  app.use(AUTH_PATH, (request, response, next) => {
    if (!getAuth()) {
      response.status(503).json({ error: "Sign-in is not configured." });
      return;
    }
    if (request.baseUrl !== AUTH_PATH || HTTP_AUTH_ROUTES.get(request.path) !== request.method) {
      response.status(404).json({ error: "Not found." });
      return;
    }
    if (request.is("application/json") === false) {
      response.status(415).json({ error: "Content-Type must be application/json." });
      return;
    }
    next();
  });
  // Caps every body, auth included; Better Auth reuses the parsed body.
  app.use(express.json({ limit: "10kb", strict: true }));
  app.all(`${AUTH_PATH}/*splat`, async (request, response) => {
    const auth = getAuth();
    if (!auth) {
      response.status(503).json({ error: "Sign-in is not configured." });
      return;
    }
    // Better Auth's status and body for well-formed requests without its cookies, so its rate limiter doesn't wake the database.
    const path = request.path.slice(AUTH_PATH.length);
    const hasCookie = (cookie: AuthCookie) => hasAuthCookie(auth.options, request.headers.cookie, cookie);
    if (!hasCookie("session_token")) {
      if (path === "/get-session") {
        response.json(null);
        return;
      }
      if (path === "/sign-out") {
        response.json({ success: true });
        return;
      }
      if (SECOND_FACTOR_PATHS.has(path) && !hasCookie("two_factor")) {
        const { code, message } = TWO_FACTOR_ERROR_CODES.INVALID_TWO_FACTOR_COOKIE;
        response.status(401).json({ message, code });
        return;
      }
    }
    const loggedAuth = signInLog(auth, request, response, path);
    const shared = budgetFor(path);
    if (shared) {
      const retryAfter = await takeBudget(auth, shared.name, shared.budget);
      if (retryAfter !== undefined) {
        // Better Auth's own 429, so clients read it the same way; only the log tells them apart.
        loggedAuth.logCode = shared.logCode;
        response.setHeader("X-Retry-After", String(retryAfter));
        response.status(429).json({ message: "Too many requests. Please try again later." });
        return;
      }
    }
    await toNodeHandler(loggedAuth)(request, response);
  });

  const appPages = options.appPages ?? APP_PAGES;
  app.get("/api/me", createRequireAccount(getAuth, authConfig?.ownerEmail), (_request, response) => {
    const { email, role } = response.locals.account;
    response.json({ email, role, menu: menuFor(role, appPages) } satisfies MeResponse);
  });

  app.get("/api/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  const githubService = createGithubService({
    username: env.GITHUB_USERNAME ?? "Gahyki",
    token: env.GITHUB_TOKEN,
    fetcher: options.githubFetch,
  });

  app.get("/api/github", async (_request, response) => {
    try {
      const snapshot = await githubService.getSnapshot();
      // s-maxage lets the CDN absorb traffic (the in-memory cache is
      // per-instance on serverless); browsers revalidate more often.
      response.setHeader(
        "Cache-Control",
        "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
      );
      response.json(snapshot);
    } catch (error) {
      console.error(
        "GitHub snapshot failed.",
        error instanceof Error ? error.message : error,
      );
      response.status(502).json({ error: "GitHub data is unavailable right now." });
    }
  });

  app.get("/api/age", (_request, response) => {
    if (!profileBirthMonth) {
      response.status(503).json({ error: "Age display is not configured." });
      return;
    }

    response.setHeader("Cache-Control", "private, max-age=3600");
    response.json({ age: getProfileAge(profileBirthMonth, profileTimeZone) });
  });

  const contactRateLimiter = rateLimit({
    windowMs: rateLimitWindowMs,
    limit: contactRateLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many messages. Please try again later." },
  });

  app.post(
    "/api/contact",
    (request, response, next) => {
      const origin = request.get("origin");
      if (origin && !allowedOrigins.has(origin)) {
        response.status(403).json({ error: "Request origin is not allowed." });
        return;
      }
      if (!request.is("application/json")) {
        response.status(415).json({ error: "Content-Type must be application/json." });
        return;
      }
      next();
    },
    contactRateLimiter,
    async (request, response) => {
      const parsed = parseContact(request.body);
      if ("error" in parsed) {
        response.status(400).json(parsed.error);
        return;
      }

      try {
        if (!smtpConfig) {
          response.status(503).json({ error: "Contact delivery is not configured yet." });
          return;
        }

        const sendEmail =
          options.sendEmail ??
          ((message: ContactMessage) => sendContactMessage(smtpConfig, message));
        await sendEmail(parsed.data);
        response.status(202).json({ status: "accepted" });
      } catch (error) {
        console.error(
          "Contact message delivery failed.",
          error instanceof Error ? error.message : "Unknown SMTP error.",
        );
        response.status(502).json({ error: "Message delivery failed. Please try again later." });
      }
    },
  );

  app.use(
    createAppGate(
      getAuth,
      authConfig?.ownerEmail,
      {
        appDir: options.appDir ?? join(process.cwd(), BUILD_DIRS.appDir),
        sandboxDir: options.sandboxDir ?? join(process.cwd(), BUILD_DIRS.sandboxDir),
      },
      appPages,
    ),
  );

  app.use((_request, response) => {
    response.status(404).json({ error: "Not found." });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    if (response.headersSent) {
      return;
    }

    if (error instanceof SyntaxError && "body" in error) {
      response.status(400).json({ error: "Request body must be valid JSON." });
      return;
    }

    if (typeof error === "object" && error !== null && "status" in error) {
      const status = error.status;
      if (status === 413) {
        response.status(413).json({ error: "Request body is too large." });
        return;
      }
      // Other client errors, such as a charset or Content-Encoding the body parser can't read.
      if (typeof status === "number" && status >= 400 && status < 500) {
        response.status(status).json({ error: "The request could not be read." });
        return;
      }
    }

    console.error("Unhandled API error.", error instanceof Error ? error.message : error);
    response.status(500).json({ error: "Internal server error." });
  };
  app.use(errorHandler);

  return app;
}
