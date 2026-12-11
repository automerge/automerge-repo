import type {
  NetworkAdapterHost,
  SubductionBackend,
  SubductionNetworkAdapterInterface,
} from "../src/index.js"
import { PairedTransport } from "./transport.js"

const serviceName = "linked.test"

/** One native dial to an in-process peer, optionally held before opening. */
export class LinkedAdapter implements SubductionNetworkAdapterInterface {
  readonly wires: PairedTransport[] = []
  constructor(
    private readonly remote?: SubductionBackend,
    private readonly hold?: Promise<void>
  ) {}

  start({ dial }: NetworkAdapterHost): void {
    dial(
      {
        connect: async signal => {
          if (this.hold)
            await new Promise<void>((resolve, reject) => {
              const abort = () => reject(signal.reason)
              signal.throwIfAborted()
              signal.addEventListener("abort", abort, { once: true })
              this.hold!.then(resolve, reject).finally(() =>
                signal.removeEventListener("abort", abort)
              )
            })
          signal.throwIfAborted()
          if (!this.remote) throw new Error("Remote unreachable")
          const [local, remote] = PairedTransport.pair()
          this.wires.push(local)
          void this.remote.subduction
            .acceptTransport(remote, { serviceName })
            .catch(() => {})
          return local
        },
      },
      { audience: { serviceName }, settleAfterMilliseconds: 10_000 }
    )
  }
  async stop(): Promise<void> {} // the host owns the dial
}
