/** @internal Copy the maps and lists in an Automerge value, so that writing to
 * the copy does not write to it. Dates, bytes and other leaves are shared. */
export function detach<V>(value: V): V {
  if (Array.isArray(value)) return value.map(detach) as V
  if (value === null || typeof value !== "object") return value
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, detach(item)])
  ) as V
}
