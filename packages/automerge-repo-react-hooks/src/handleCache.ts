import {
  AnyDocType,
  AnyDocumentId,
  AutomergeUrl,
  DocHandle,
  Repo,
  interpretAsDocumentId,
  parseAutomergeUrl,
  parseDocumentUrl,
  parseUrlScheme,
  stringifyAutomergeUrl,
  stringifyDocumentUrl,
} from "@automerge/automerge-repo/slim"
import type { PromiseWrapper } from "./wrapPromise.js"

type HandleCache = Map<string, PromiseWrapper<DocHandle<unknown>>>

const caches = new WeakMap<Repo, HandleCache>()

/**
 * How long a settled lookup stays cached. Long enough for a suspended
 * component's retry render (and React's second render after an error) to read
 * the same result; short enough that a cached handle doesn't keep its
 * document loaded for long, and a failed lookup is soon tried again.
 */
export const SETTLED_LOOKUP_MS = 5_000

/**
 * The `find()` lookups made by the hooks on `repo`: pending ones, and settled
 * ones for {@link SETTLED_LOOKUP_MS}. The Repo keeps a document loaded only
 * while something holds its handle, so the cache holds handles only briefly;
 * mounted components hold theirs, and `repo.query()` reports a loaded
 * document as ready without a lookup.
 */
export function handleCache(repo: Repo): HandleCache {
  let cache = caches.get(repo)
  if (!cache) {
    cache = new Map()
    caches.set(repo, cache)
  }
  return cache
}

/** The handle a lookup found, or `undefined` while pending or if it failed. */
export function settledHandle(
  wrapper: PromiseWrapper<DocHandle<unknown>>
): DocHandle<unknown> | undefined {
  try {
    return wrapper.read()
  } catch {
    return undefined
  }
}

/** The cached lookup for `key`. A lookup whose document has been deleted or
 * unloaded since is dropped, so a new lookup reports the deletion, or loads
 * the document again, instead of handing out the old handle. */
export function cachedLookup(
  cache: HandleCache,
  key: string
): PromiseWrapper<DocHandle<unknown>> | undefined {
  const wrapper = cache.get(key)
  const handle = wrapper && settledHandle(wrapper)
  if (handle && (handle.isDeleted() || handle.isUnloaded())) {
    cache.delete(key)
    return undefined
  }
  return wrapper
}

/** Cache `wrapper` under `key` until {@link SETTLED_LOOKUP_MS} after its
 * lookup settles. */
export function cacheLookup(
  cache: HandleCache,
  key: string,
  wrapper: PromiseWrapper<DocHandle<unknown>>
): void {
  cache.set(key, wrapper)
  const expire = () => {
    const timer = setTimeout(() => {
      if (cache.get(key) === wrapper) cache.delete(key)
    }, SETTLED_LOOKUP_MS)
    // Never keep a Node process alive just to expire a lookup.
    ;(timer as { unref?: () => void }).unref?.()
  }
  wrapper.promise.then(expire, expire)
}

type CacheDocType = Pick<AnyDocType, "scheme" | "openUrl">

function formatUrl(
  id: string,
  urlScheme: string,
  docType?: CacheDocType
): string {
  if (urlScheme === "automerge") {
    try {
      const { documentId, heads, segments } = parseAutomergeUrl(
        id as AutomergeUrl
      )
      return stringifyAutomergeUrl({ documentId, heads, segments })
    } catch {
      return id
    }
  }
  if (!docType?.openUrl) {
    try {
      return stringifyDocumentUrl(parseDocumentUrl(id))
    } catch {
      return id
    }
  }
  return id
}

/** `id` as a canonical URL where possible (e.g. a long ID's short form, or
 * sorted heads on an Automerge URL). A bare document ID uses `docType`'s
 * scheme (`automerge` by default). Custom doc-type URLs are kept as given. */
export function normalizeId(id: AnyDocumentId, docType?: CacheDocType): string {
  const scheme = docType?.scheme ?? "automerge"
  const urlScheme = parseUrlScheme(id)
  if (urlScheme === undefined)
    return stringifyDocumentUrl({
      documentId: interpretAsDocumentId(id),
      scheme,
    })
  return formatUrl(id as string, urlScheme, docType)
}

/** The cache key for `id` opened as `docType` (Automerge by default): one
 * entry per document, however it is written. An invalid `id` is its own key;
 * `find()` then rejects it, as it does a URL of another doc type. */
export function cacheKey(id: AnyDocumentId, docType?: CacheDocType): string {
  const scheme = docType?.scheme ?? "automerge"
  try {
    const urlScheme = parseUrlScheme(id)
    if (urlScheme === undefined)
      return stringifyDocumentUrl({
        documentId: interpretAsDocumentId(id),
        scheme,
      })
    const url = formatUrl(id as string, urlScheme, docType)
    return urlScheme !== scheme ? `${url} as ${scheme}` : url
  } catch {
    return scheme === "automerge" ? String(id) : `${String(id)} as ${scheme}`
  }
}
