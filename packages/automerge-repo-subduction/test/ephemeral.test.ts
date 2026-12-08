import { Encoder } from "cbor-x"
import type { RepoId } from "@automerge/automerge-repo/slim"
import { describe, expect, it } from "vitest"
import { decodeEphemeral, encodeEphemeral } from "../src/ephemeral.js"

const message = {
  origin: "origin" as RepoId,
  payload: new Uint8Array([1, 2, 3]),
}

describe("private ephemeral codec", () => {
  it("uses a map with an untagged payload in every environment", () => {
    const bytes = encodeEphemeral({
      ...message,
      extra: "dropped",
    } as typeof message)
    expect(Buffer.from(bytes).toString("hex")).toBe(
      "b90002666f726967696e666f726967696e677061796c6f616443010203"
    )
    expect(decodeEphemeral(bytes)).toEqual(message)
  })

  it("ignores unknown keys when decoding", () => {
    const encoder = new Encoder({ useRecords: false, tagUint8Array: false })
    const bytes = encoder.encode({
      origin: message.origin,
      payload: Buffer.from(message.payload),
      added: [1, 2],
    })
    const decoded = decodeEphemeral(bytes)!
    expect(decoded.origin).toBe(message.origin)
    expect([...decoded.payload]).toEqual([...message.payload])
    expect(Object.keys(decoded)).toEqual(["origin", "payload"])
  })

  it("freezes the decoded envelope", () => {
    const decoded = decodeEphemeral(encodeEphemeral(message))!
    expect(Object.isFrozen(decoded)).toBe(true)
  })

  it("limits the complete encoding, not just the payload", () => {
    const overhead =
      encodeEphemeral({ ...message, payload: new Uint8Array(65000) }).length -
      65000
    const exact = { ...message, payload: new Uint8Array(65536 - overhead) }
    expect(encodeEphemeral(exact)).toHaveLength(65536)
    expect(decodeEphemeral(encodeEphemeral(exact))).toEqual(exact)
    expect(() =>
      encodeEphemeral({
        ...exact,
        payload: new Uint8Array(exact.payload.length + 1),
      })
    ).toThrow()
    expect(() =>
      encodeEphemeral({ ...message, payload: new Uint8Array(65536) })
    ).toThrow()
    expect(decodeEphemeral(new Uint8Array(65537))).toBeUndefined()
  })

  it("rejects malformed envelopes", () => {
    const encoder = new Encoder({ useRecords: false })
    for (const value of [
      [],
      [message.origin, message.payload],
      { payload: message.payload },
      { origin: message.origin },
      { origin: "", payload: message.payload },
      { origin: "x".repeat(257), payload: message.payload },
      { origin: 5, payload: message.payload },
      { origin: message.origin, payload: [1] },
    ])
      expect(decodeEphemeral(encoder.encode(value))).toBeUndefined()
    expect(decodeEphemeral(new Uint8Array([255]))).toBeUndefined()
    const bytes = encodeEphemeral(message)
    expect(decodeEphemeral(new Uint8Array([...bytes, 1]))).toBeUndefined()
  })
})
