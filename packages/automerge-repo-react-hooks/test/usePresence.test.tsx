import { Repo } from "@automerge/automerge-repo"
import { act, cleanup, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { usePresence } from "../src/usePresence"

describe("usePresence", () => {
  it("changes the heartbeat interval when restarted", async () => {
    const activeInterval = 1000
    const reducedInterval = 4000
    const repo = new Repo()
    const handle = repo.create({})
    const broadcast = vi.spyOn(handle, "broadcast")
    vi.useFakeTimers()

    try {
      const { result, unmount } = renderHook(() =>
        usePresence({
          handle,
          initialState: { status: "ready" },
          heartbeatMs: activeInterval,
        })
      )

      const expectHeartbeatAfter = (delay: number) => {
        broadcast.mockClear()
        vi.advanceTimersByTime(delay - 1)
        expect(broadcast).not.toHaveBeenCalled()
        vi.advanceTimersByTime(1)
        expect(broadcast.mock.calls).toEqual([
          [{ __presence: { type: "heartbeat" } }],
        ])
      }

      expectHeartbeatAfter(activeInterval)

      act(() => result.current.stop())
      broadcast.mockClear()
      vi.advanceTimersByTime(reducedInterval)
      expect(broadcast).not.toHaveBeenCalled()

      act(() => result.current.start({ heartbeatMs: reducedInterval }))
      expectHeartbeatAfter(reducedInterval)
      expectHeartbeatAfter(reducedInterval)

      act(() => {
        result.current.stop()
        result.current.start()
      })
      expectHeartbeatAfter(activeInterval)

      unmount()
      broadcast.mockClear()
      vi.advanceTimersByTime(reducedInterval)
      expect(broadcast).not.toHaveBeenCalled()
    } finally {
      cleanup()
      broadcast.mockRestore()
      vi.useRealTimers()
      await repo.shutdown()
    }
  })
})
