export type Result<A, E> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E }

export const ok = <A>(value: A): Result<A, never> => ({ ok: true, value })

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error })

export const map = <A, B, E>(result: Result<A, E>, f: (value: A) => B): Result<B, E> => (result.ok ? ok(f(result.value)) : result)

/** What a thrown value says: an `Error`'s message, else the value as text. */
export const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))
