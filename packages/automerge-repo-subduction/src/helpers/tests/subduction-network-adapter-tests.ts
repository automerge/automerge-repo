import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  SubductionDial,
  SubductionNetworkAdapterInterface,
} from "../../network/SubductionNetworkAdapterInterface.js"

export type NetworkSetupFn = () => Promise<{
  /** An adapter configured to dial a reachable endpoint. */
  adapter: SubductionNetworkAdapterInterface
  teardown?: () => void | Promise<void>
}>

/** Check synchronous dial admission, the transport contract, and adapter teardown.
 * Authentication, retry and cancellation of attempts belong to the native node. */
export function runSubductionNetworkAdapterTests(
  setup: NetworkSetupFn,
  title?: string
): void {
  describe(`Subduction network adapter acceptance tests${title ? ` (${title})` : ""}`, () => {
    let adapter: SubductionNetworkAdapterInterface
    let teardown: (() => void | Promise<void>) | undefined
    const status = {
      state: "connecting",
      blocksLookupSettlement: true,
    } as const
    const handle = {
      status,
      subscribe: (listener: (s: typeof status) => void) => {
        listener(status)
        return () => {}
      },
      retryNow: vi.fn(),
      close: vi.fn(async () => {}),
    }
    const dial = vi.fn<SubductionDial>(() => handle)
    const network = { dial, accept: vi.fn() }
    beforeEach(async () => {
      ;({ adapter, teardown } = await setup())
      dial.mockClear()
    })
    afterEach(async () => {
      await adapter.stop()
      await teardown?.()
    })
    it("registers a dial synchronously whose opener supplies a byte transport", async () => {
      expect(adapter.start(network)).toBeUndefined()
      expect(dial).toHaveBeenCalledOnce()
      const [opener, options] = dial.mock.calls[0]
      expect(options.audience).toBeTypeOf("object")
      const wire = await opener.connect(new AbortController().signal)
      try {
        for (const name of [
          "sendBytes",
          "recvBytes",
          "onDisconnect",
          "disconnect",
        ] as const)
          expect(wire[name]).toBeTypeOf("function")
      } finally {
        await wire.disconnect()
      }
    })
  })
}
