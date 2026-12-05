type AuthFailure = { name?: string; status?: number; code?: string };

type Session = { access_token: string; user: { id: string } };

/** The slice of the Supabase Auth client (auth-js's GoTrueClient) the flow uses. */
export type OwnerAuth = {
  signInWithPassword(credentials: { email: string; password: string }): Promise<{
    error: AuthFailure | null;
  }>;
  getSession(): Promise<{
    data: { session: Session | null };
    error: AuthFailure | null;
  }>;
  refreshSession(): Promise<{
    data: { session: Session | null };
    error: AuthFailure | null;
  }>;
  signOut(options: { scope: "local" }): Promise<{ error: AuthFailure | null }>;
  onAuthStateChange(callback: (event: string) => void): {
    data: { subscription: { unsubscribe(): void } };
  };
};

export type OwnerFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type Step = "credentials" | "signedIn";

/** Where the flow stands, what to tell the owner, and which field to fix. */
export type Outcome = { step: Step; error?: string; invalid?: "password" };

export const MESSAGES = {
  refused: "Sign-in failed.",
  tooMany: "Too many attempts. Try again later.",
  unavailable: "Sign-in is unavailable.",
  signOutUnconfirmed:
    "Supabase didn't confirm the sign-out. This sign-in may stay valid on the server until it expires.",
} as const;

const REFUSED: Outcome = { step: "credentials", error: MESSAGES.refused, invalid: "password" };

function classify(error: AuthFailure): "tooMany" | "unavailable" | "refused" {
  if (error.status === 429) {
    return "tooMany";
  }
  if (error.name === "AuthRetryableFetchError" || !error.status || error.status >= 500) {
    return "unavailable";
  }
  return "refused";
}

export function createOwnerSignIn({
  auth,
  fetch,
  apiBase = "",
}: {
  auth: OwnerAuth;
  fetch: OwnerFetch;
  apiBase?: string;
}) {
  const refuse = async (outcome = REFUSED): Promise<Outcome> => {
    await auth.signOut({ scope: "local" });
    return outcome;
  };

  const fail = (error: AuthFailure): Promise<Outcome> | Outcome => {
    const kind = classify(error);
    return kind === "refused" ? refuse() : { step: "credentials", error: MESSAGES[kind] };
  };

  const verdict = async (session: Session, refreshed = false): Promise<Outcome> => {
    let response: Awaited<ReturnType<OwnerFetch>>;
    try {
      response = await fetch(`${apiBase}/api/me`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
    } catch {
      return { step: "credentials", error: MESSAGES.unavailable };
    }
    if (response.status === 200) {
      const body = await response.json().catch(() => null);
      const id = typeof body === "object" && body !== null && "id" in body ? body.id : null;
      return typeof id === "string" && id === session.user.id
        ? { step: "signedIn" }
        : { step: "credentials", error: MESSAGES.unavailable };
    }
    if (response.status === 401) {
      if (refreshed) {
        return refuse();
      }
      const { data, error } = await auth.refreshSession();
      if (error?.name === "AuthRefreshDiscardedError") {
        return checkOwner(true);
      }
      if (error) {
        return fail(error);
      }
      return data.session ? verdict(data.session, true) : refuse();
    }
    if (response.status === 403) {
      return refuse();
    }
    return { step: "credentials", error: response.status === 429 ? MESSAGES.tooMany : MESSAGES.unavailable };
  };

  const checkOwner = async (refreshed = false): Promise<Outcome> => {
    const { data, error } = await auth.getSession();
    if (error) {
      return fail(error);
    }
    return data.session ? verdict(data.session, refreshed) : refuse();
  };

  return {
    async signIn(email: string, password: string): Promise<Outcome> {
      const { error } = await auth.signInWithPassword({ email, password });
      if (error) {
        const kind = classify(error);
        return kind === "refused" ? REFUSED : { step: "credentials", error: MESSAGES[kind] };
      }
      const outcome = await checkOwner();
      const brief = outcome.error === MESSAGES.unavailable || outcome.error === MESSAGES.tooMany;
      return brief ? refuse(outcome) : outcome;
    },

    async resume(): Promise<Outcome> {
      const { data, error } = await auth.getSession();
      let outcome: Outcome;
      if (error) {
        outcome = await fail(error);
      } else if (data.session) {
        outcome = await verdict(data.session);
      } else {
        return { step: "credentials" };
      }
      return outcome === REFUSED ? { step: "credentials" } : outcome;
    },

    async signOut(): Promise<Outcome> {
      const { error } = await auth.signOut({ scope: "local" });
      return error ? { step: "credentials", error: MESSAGES.signOutUnconfirmed } : { step: "credentials" };
    },

    onSignedOut(listener: () => void): () => void {
      const { data } = auth.onAuthStateChange((event) => {
        if (event === "SIGNED_OUT") {
          listener();
        }
      });
      return () => data.subscription.unsubscribe();
    },
  };
}

export type OwnerSignIn = ReturnType<typeof createOwnerSignIn>;
