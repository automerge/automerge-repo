import { expect } from "vitest"

/** `promise`'s rejection, which must be a `type`. */
export async function rejection<E>(
  promise: Promise<unknown>,
  type: abstract new (...args: any[]) => E
): Promise<E> {
  const error = await promise.then(
    () => {
      throw new Error("Expected a rejection")
    },
    (error: unknown) => error
  )
  expect(error).toBeInstanceOf(type)
  return error as E
}
