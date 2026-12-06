/** A cache reset requires exclusive access to live reads, so their settled hydration cannot be reused. */
export class ReadCacheResetRefusedError extends Error {
  readonly reason: "peer-tabs" | "live-reads";

  constructor(reason: "peer-tabs" | "live-reads") {
    super(
      reason === "peer-tabs"
        ? "Read cache reset refused: close the other tabs attached to this store first."
        : "Read cache reset refused: unsubscribe live reads before resetting, then subscribe again afterward.",
    );
    this.name = "ReadCacheResetRefusedError";
    this.reason = reason;
  }
}
