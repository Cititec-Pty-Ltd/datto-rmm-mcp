/**
 * Request timeout for this server's own (non-SDK) calls to the Datto RMM API.
 *
 * `fetch` has no timeout of its own: a connection that Datto (or anything on
 * the path) accepts and then never answers would hold a tool call open
 * indefinitely. Every direct call therefore carries
 * `AbortSignal.timeout(DATTO_REQUEST_TIMEOUT_MS)`, which also covers reading
 * the response body.
 *
 * Calls made through the SDK client cannot be given a signal. They get the
 * same limit from `failAfterTimeout` below, which stops the wait without
 * cancelling the request (see sdk-timeout.ts).
 *
 * A timeout is reported, never retried. For a read that is only an error.
 * For a write it means the outcome is unknown: the request may have reached
 * Datto and been acted on (see DattoWriteOutcomeUnknownError in writes.ts).
 */

/** Longest one Datto RMM request may take, connection to end of body. */
export const DATTO_REQUEST_TIMEOUT_MS = 30_000;

/** A fresh timeout signal for one request. */
export function requestTimeoutSignal(): AbortSignal {
  return AbortSignal.timeout(DATTO_REQUEST_TIMEOUT_MS);
}

/** True when `error` is the rejection of a fetch (or body read) whose timeout signal fired. */
export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "TimeoutError";
}

/**
 * Runs `send` (a fetch and the reading of its body) and, when its timeout
 * signal fires, throws `onTimeout()` instead of the bare DOMException. Any
 * other error passes through unchanged.
 */
export async function reportTimeout<T>(send: () => Promise<T>, onTimeout: () => Error): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (isTimeoutError(error)) throw onTimeout();
    throw error;
  }
}

/**
 * A Datto RMM read that got no (complete) answer in time. Not retried. For a
 * call through the SDK client, `method` is "SDK call" and `path` names the SDK
 * method (see sdk-timeout.ts).
 */
export class DattoRequestTimeoutError extends Error {
  constructor(method: string, path: string) {
    super(
      `Datto RMM ${method} ${path} timed out after ${DATTO_REQUEST_TIMEOUT_MS / 1000} s. Not retried.`
    );
    this.name = "DattoRequestTimeoutError";
  }
}

/**
 * Settles as `pending` does, unless the request timeout passes first: then it
 * rejects with `onTimeout()`.
 *
 * This is for work that cannot be handed an AbortSignal (the SDK client's
 * calls). It only stops the caller waiting. The request underneath is NOT
 * cancelled: it stays open until it answers or the runtime gives up on it,
 * and its eventual result is discarded.
 */
export function failAfterTimeout<T>(pending: PromiseLike<T>, onTimeout: () => Error): Promise<T> {
  const signal = requestTimeoutSignal();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(onTimeout());
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
