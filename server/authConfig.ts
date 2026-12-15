const DEFAULT_LIBRARY_SECRET = "better-auth-secret-12345678901234567890";
const MIN_SECRET_LENGTH = 32;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AuthConfig = {
  baseURL: string;
  secret: string;
  databaseUrl: string;
  ownerEmail: string;
  trustedOrigins: string[];
};

export type AuthConfigResult = { config: AuthConfig } | { error: string } | { unset: true };

const REQUIRED = ["BETTER_AUTH_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "AUTH_OWNER_EMAIL"] as const;

export function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("BETTER_AUTH_URL must be an absolute URL.");
  }
  // Browsers send *.localhost to this machine too, which local two-host runs use.
  const local = LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost).");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("BETTER_AUTH_URL must be a bare origin, e.g. https://example.com.");
  }
  return url.origin;
}

export function parseSecret(value: string): string {
  if (value.length < MIN_SECRET_LENGTH || value === DEFAULT_LIBRARY_SECRET) {
    throw new Error(`BETTER_AUTH_SECRET must be a random value of at least ${MIN_SECRET_LENGTH} characters.`);
  }
  return value;
}

/** Postgres URL with verified TLS, unless it points at this machine. */
export function parseDatabaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL must be a postgres:// connection string.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must be a postgres:// connection string.");
  }
  // pg lets these override the host in the URL, which would dodge the TLS rule below.
  if (["host", "hostaddr", "port"].some((name) => url.searchParams.has(name))) {
    throw new Error("DATABASE_URL must give the host and port in the URL itself, not as query parameters.");
  }
  if (LOOPBACK_HOSTS.has(url.hostname)) {
    return url.href;
  }
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode !== "require" && sslmode !== "verify-full") {
    throw new Error("DATABASE_URL must set sslmode=verify-full (or require) for a remote database.");
  }
  // pg already treats require as verify-full; spelling it out silences its warning.
  url.searchParams.set("sslmode", "verify-full");
  return url.href;
}

export function parseOwnerEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!EMAIL.test(email)) {
    throw new Error("AUTH_OWNER_EMAIL must be an email address.");
  }
  return email;
}

/**
 * Reads the sign-in settings. All four unset means sign-in is simply off;
 * any of them set but incomplete or invalid is an error, and sign-in stays off.
 */
export function parseAuthConfig(env: NodeJS.ProcessEnv, trustedOrigins: Iterable<string>): AuthConfigResult {
  const present = REQUIRED.filter((name) => env[name]);
  if (present.length === 0) {
    return { unset: true };
  }
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    return { error: `Missing ${missing.join(", ")}.` };
  }
  try {
    const baseURL = parseBaseUrl(env.BETTER_AUTH_URL as string);
    return {
      config: {
        baseURL,
        secret: parseSecret(env.BETTER_AUTH_SECRET as string),
        databaseUrl: parseDatabaseUrl(env.DATABASE_URL as string),
        ownerEmail: parseOwnerEmail(env.AUTH_OWNER_EMAIL as string),
        trustedOrigins: [...new Set([baseURL, ...trustedOrigins])],
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
