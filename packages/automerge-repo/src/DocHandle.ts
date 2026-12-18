import { Handle, handleState, type AnyHandle } from "./Handle.js"
import type { AnyHandleExtension } from "./sedimentree/extension.js"

/**
 * @internal The members a handle defines on each instance, not its
 * prototype. Extensions may not redefine these either.
 */
export const instanceMembers: readonly string[] = ["isReady", "isDeleted"]

/**
 * @internal One subclass of a doc type's handle class per Repo, with the
 * backend's extension methods, if any, on its prototype. Instances keep the
 * base classes' private fields and constructors.
 */
export function extendHandle<C extends typeof Handle<any, any, any>>(
  extensions: readonly AnyHandleExtension[],
  Base: C
): C {
  // Named for the public class, so debuggers show every handle as
  // `DocHandle`, whatever its doc type or extensions.
  class DocHandle<V, C, E extends object = any> extends (Base as typeof Handle)<
    V,
    C,
    E
  > {}
  const kinds = new Set<string>()
  for (const { members = {}, receive = {} } of extensions) {
    // The keys Repo routes events by: own string keys.
    for (const kind of Object.getOwnPropertyNames(receive)) {
      if (kinds.has(kind))
        throw new Error(`Two handle extensions receive ${kind}`)
      kinds.add(kind)
    }
    for (const name of Reflect.ownKeys(members)) {
      // Extensions only add: a replaced member would change the handle for
      // everyone else, and cannot be typed. The doc type's members count.
      if (
        name in DocHandle.prototype ||
        (typeof name === "string" && instanceMembers.includes(name))
      )
        throw new Error(`A handle extension redefines ${String(name)}`)
      const member = members[name]
      Object.defineProperty(DocHandle.prototype, name, {
        value: function (this: AnyHandle, ...args: unknown[]) {
          return member(handleState(this).extensionContext, this, ...args)
        },
        writable: true,
        configurable: true,
      })
    }
  }
  return DocHandle as unknown as C
}
