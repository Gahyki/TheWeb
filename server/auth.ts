import type { RequestHandler, Response } from "express";
import type {
  CompactJWSHeaderParameters,
  FlattenedJWSInput,
  JWTPayload,
  JWTVerifyGetKey,
} from "jose";
import * as errors from "jose/errors";
import { createLocalJWKSet, type LocalJWKSet } from "jose/jwks/local";
import {
  createRemoteJWKSet,
  customFetch,
  type ExportedJWKSCache,
  type FetchImplementation,
  type JWKSCacheInput,
  jwksCache,
} from "jose/jwks/remote";
import { jwtVerify } from "jose/jwt/verify";

export type AuthenticatedUser = { id: string };

declare global {
  namespace Express {
    interface Locals {
      user?: AuthenticatedUser;
    }
  }
}

type RequireOwnerOptions = {
  supabaseUrl?: string;
  allowedUserIds?: string;
  keys?: JWTVerifyGetKey;
};

const TOKEN_ERRORS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

const STALE_KEYS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REFRESH_BACKOFF_MS = 30_000;
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSupabaseUrl(value: string | undefined): URL | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("SUPABASE_URL must be a valid URL.");
  }
  const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) {
    throw new Error("SUPABASE_URL must use https (http is allowed only for loopback hosts).");
  }

  return new URL(url.origin);
}

export function parseAllowedUserIds(value: string | undefined): Set<string> | undefined {
  const ids = (value ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length === 0) {
    return undefined;
  }
  if (!ids.every((id) => USER_ID.test(id))) {
    throw new Error("AUTH_ALLOWED_USER_IDS must be a comma-separated list of Supabase user ids.");
  }

  return new Set(ids);
}

function isTokenError(error: unknown): error is errors.JOSEError {
  return TOKEN_ERRORS.some((tokenError) => error instanceof tokenError);
}

function warnRejectedToken(error: errors.JOSEError) {
  if (error instanceof errors.JWTExpired) {
    return;
  }
  const claim = error instanceof errors.JWTClaimValidationFailed ? [error.claim] : [];
  console.warn("Sign-in token rejected.", error.code, ...claim);
}

function rejectToken(response: Response, usedBearer: boolean) {
  response.setHeader("WWW-Authenticate", usedBearer ? 'Bearer error="invalid_token"' : "Bearer");
  response.status(401).json({ error: "Sign-in required." });
}

const fetchSigningKeys: FetchImplementation = async (url, options) => {
  const response = await fetch(url, options);
  if (response.status !== 200) {
    throw new Error(`Signing-key endpoint answered HTTP ${response.status}.`);
  }
  return response;
};

function createSigningKeys(url: URL): JWTVerifyGetKey {
  const cache: Partial<ExportedJWKSCache> = {};
  const remote = createRemoteJWKSet(url, {
    [customFetch]: fetchSigningKeys,
    [jwksCache]: cache as JWKSCacheInput,
  });
  let stale: { uat: number; keys: LocalJWKSet } | undefined;
  let failure: { at: number; error: unknown } | undefined;

  const fromStaleKeys = async (
    protectedHeader: CompactJWSHeaderParameters,
    token: FlattenedJWSInput,
    error: unknown,
  ) => {
    const { uat, jwks } = cache;
    if (uat === undefined || jwks === undefined || Date.now() - uat > STALE_KEYS_MAX_AGE_MS) {
      throw error;
    }
    if (stale?.uat !== uat) {
      stale = { uat, keys: createLocalJWKSet(jwks) };
    }
    const key = await stale.keys(protectedHeader, token).catch(() => {
      throw error;
    });
    return { key, fetchedAt: new Date(uat).toISOString() };
  };

  return async (protectedHeader, token) => {
    const lastFailure = failure;
    if (lastFailure && Date.now() - lastFailure.at < REFRESH_BACKOFF_MS) {
      return (await fromStaleKeys(protectedHeader, token, lastFailure.error)).key;
    }
    try {
      return await remote(protectedHeader, token);
    } catch (error) {
      if (isTokenError(error)) {
        throw error;
      }
      failure = { at: Date.now(), error };
      const { key, fetchedAt } = await fromStaleKeys(protectedHeader, token, error);
      console.warn("Sign-in key refresh failed; using keys fetched at", fetchedAt, error);
      return key;
    }
  };
}

function parseSetting<T>(parse: (value: string | undefined) => T, value: string | undefined) {
  try {
    return parse(value);
  } catch (error) {
    console.error("Sign-in is not configured.", error instanceof Error ? error.message : error);
    return undefined;
  }
}

/** Gate for owner-only routes: a verified Supabase access token for an allowlisted user. */
export function createRequireOwner(options: RequireOwnerOptions): RequestHandler {
  const projectUrl = parseSetting(parseSupabaseUrl, options.supabaseUrl);
  const allowedUserIds = parseSetting(parseAllowedUserIds, options.allowedUserIds);
  if (!projectUrl || !allowedUserIds) {
    return (_request, response) => {
      response.status(503).json({ error: "Sign-in is not configured." });
    };
  }

  const issuer = new URL("auth/v1", projectUrl).href;
  const keys =
    options.keys ?? createSigningKeys(new URL("auth/v1/.well-known/jwks.json", projectUrl));

  return async (request, response, next) => {
    const header = request.get("authorization");
    const token = header?.match(BEARER)?.[1];
    if (!token) {
      rejectToken(response, /^bearer(?:\s|$)/i.test(header ?? ""));
      return;
    }

    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(token, keys, {
        issuer,
        audience: "authenticated",
        algorithms: ["ES256", "RS256"],
        requiredClaims: ["sub", "exp", "iat", "session_id"],
      });
      payload = verified.payload;
    } catch (error) {
      if (isTokenError(error)) {
        warnRejectedToken(error);
        rejectToken(response, true);
        return;
      }
      console.error("Sign-in key verification failed.", error);
      response.status(503).json({ error: "Sign-in is temporarily unavailable." });
      return;
    }

    if (
      payload.role !== "authenticated" ||
      payload.is_anonymous === true ||
      typeof payload.sub !== "string" ||
      payload.sub === ""
    ) {
      rejectToken(response, true);
      return;
    }
    if (!allowedUserIds.has(payload.sub.toLowerCase())) {
      console.warn("Sign-in refused: user not in AUTH_ALLOWED_USER_IDS.", payload.sub);
      response.status(403).json({ error: "This account is not allowed here.", code: "not_allowed" });
      return;
    }

    const user: AuthenticatedUser = { id: payload.sub };
    response.locals.user = user;
    next();
  };
}
