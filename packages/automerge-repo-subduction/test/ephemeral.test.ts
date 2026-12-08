import { Encoder } from "cbor-x"
import type { RepoId } from "@automerge/automerge-repo/slim"
import { describe, expect, it } from "vitest"
import {
  decodeEphemeral,
  encodeEphemeral,
  maxEphemeralBytes,
} from "../src/ephemeral.js"

const envelope = { origin: "origin" as RepoId, message: [1, 2, 3] }
const encoder = new Encoder({ useRecords: false, tagUint8Array: false })

describe("private ephemeral codec", () => {
  it("encodes one map in every environment", () => {
    const bytes = encodeEphemeral({
      ...envelope,
      extra: "dropped",
    } as typeof envelope)
    expect(Buffer.from(bytes).toString("hex")).toBe(
      "b90002666f726967696e666f726967696e676d65737361676583010203"
    )
    expect(decodeEphemeral(bytes)).toEqual(envelope)
  })

  it("throws for a message it can't encode", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() =>
      encodeEphemeral({ origin: envelope.origin, message: circular })
    ).toThrow()
  })

  it("keeps any message value, including undefined", () => {
    for (const message of [undefined, null, 0, "", { a: [1] }])
      expect(
        decodeEphemeral(encodeEphemeral({ origin: envelope.origin, message }))
      ).toEqual({ origin: envelope.origin, message })
  })

  it("ignores unknown keys when decoding", () => {
    const bytes = encoder.encode({ ...envelope, added: [1, 2] })
    expect(decodeEphemeral(bytes)).toEqual(envelope)
  })

  it("rejects malformed envelopes", () => {
    for (const value of [
      [],
      [envelope.origin, envelope.message],
      { message: envelope.message },
      { origin: envelope.origin },
      { origin: "", message: envelope.message },
      { origin: 5, message: envelope.message },
    ])
      expect(decodeEphemeral(encoder.encode(value))).toBeUndefined()
    expect(decodeEphemeral(new Uint8Array([255]))).toBeUndefined()
    const bytes = encodeEphemeral(envelope)
    expect(decodeEphemeral(new Uint8Array([...bytes, 1]))).toBeUndefined()
    expect(
      decodeEphemeral(new Uint8Array(maxEphemeralBytes + 1))
    ).toBeUndefined()
  })
})
