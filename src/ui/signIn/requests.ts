/** What the sign-in and the registration flows share: one request at a time, and how a reply is read. */

export type Send = (url: string, init?: RequestInit) => Promise<Response>;

/** A reply's "status code" key, its status and X-Retry-After, and only the fields the flow picked. */
export type Reply<Fields> = Fields & { key: string; status: number; retryAfter: string | null };

/** POSTs `body` as JSON; null when no reply came (a network failure or an abort). */
export function post<Fields>(
  send: Send,
  url: string,
  body: object,
  pick: (fields: Record<string, unknown>) => Fields,
  signal?: AbortSignal,
): Promise<Reply<Fields> | null> {
  const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
  return request(send, url, init, pick);
}

/** null when no reply came (a network failure or an abort). */
export async function request<Fields>(
  send: Send,
  url: string,
  init: RequestInit,
  pick: (fields: Record<string, unknown>) => Fields,
): Promise<Reply<Fields> | null> {
  try {
    const response = await send(url, init);
    const body: unknown = await response.json().catch(() => null);
    const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    return {
      ...pick(fields),
      key: `${response.status} ${typeof fields.code === "string" ? fields.code : ""}`,
      status: response.status,
      retryAfter: response.headers.get("X-Retry-After"),
    };
  } catch {
    return null;
  }
}

/**
 * One request at a time: `from` called from another step, or while one is out, returns the current
 * state and sends nothing. `pending()` is the one out, which answers with the next state.
 */
export function oneAtATime<State extends { step: string }>(get: () => State, set: (state: State) => void) {
  let out: Promise<State> | null = null;
  const from = <Step extends State["step"]>(
    step: Step,
    next: (current: Extract<State, { step: Step }>) => Promise<State>,
  ): Promise<State> => {
    const current = get();
    if (out || current.step !== step) {
      return Promise.resolve(current);
    }
    const sent = next(current as Extract<State, { step: Step }>)
      .then((state) => {
        set(state);
        return state;
      })
      .finally(() => {
        out = null;
      });
    out = sent;
    return sent;
  };
  return { from, pending: () => out };
}

export function tooMany(retryAfter: string | null) {
  const seconds = Number(retryAfter);
  if (!Number.isInteger(seconds) || seconds < 1) {
    return "Too many tries. Try again later.";
  }
  // The sign-in budget can refuse until the hour ends.
  if (seconds > 60) {
    return `Too many tries. Try again in ${Math.ceil(seconds / 60)} minutes.`;
  }
  return `Too many tries. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}
