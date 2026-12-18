import type { DocumentId } from "./types.js"

/** {@link Repo.flush} failed. Each field reports one source, unaltered, so
 * the same error may appear in both. `errors` lists them all, as before
 * these fields existed: the backend's errors, unpacked if it rejected with
 * an `AggregateError`, then the documents', without duplicates. */
export class RepoFlushError extends AggregateError {
  /** Each failed document's first failure to sign or store. Failed writes
   * are not retried, so a document stays here until it is removed from the
   * cache. */
  readonly documents: ReadonlyMap<DocumentId, unknown>
  /** The backend's flush rejection, boxed so that any thrown value counts. */
  readonly backend?: { readonly error: unknown }

  constructor(failures: {
    documents: ReadonlyMap<DocumentId, unknown>
    backend?: { readonly error: unknown }
  }) {
    const errors = new Set<unknown>()
    if (failures.backend) {
      const { error } = failures.backend
      for (const e of error instanceof AggregateError ? error.errors : [error])
        errors.add(e)
    }
    for (const error of failures.documents.values()) errors.add(error)
    super([...errors], "Repo flush failed")
    this.name = "RepoFlushError"
    this.documents = failures.documents
    this.backend = failures.backend
  }
}

/** {@link Repo.shutdown} failed. It still ran every step, including closing
 * the backend. */
export class RepoShutdownError extends Error {
  /** The final flush, if it failed. */
  readonly flush?: RepoFlushError
  /** The backend's close rejection, boxed so that any thrown value counts. */
  readonly close?: { readonly error: unknown }

  constructor(failures: {
    flush?: RepoFlushError
    close?: { readonly error: unknown }
  }) {
    super("Repo shutdown failed")
    this.name = "RepoShutdownError"
    this.flush = failures.flush
    this.close = failures.close
  }
}
