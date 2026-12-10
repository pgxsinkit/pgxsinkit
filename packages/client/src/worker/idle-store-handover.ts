import { storeIdentityComponent } from "../store-path";

const HANDOVER_WAIT_MS = 5_000;
const RELEASE_REQUEST = "release-idle-store";
const RELEASE_REPLY = "idle-store-released";

/** Ask another script version to close its idle host. The native database lock still arbitrates ownership. */
export function createIdleStoreHandover(
  storePath: string,
  retireIfIdle: () => Promise<void> | undefined,
  closeWorker: () => void,
): { requestRelease: () => Promise<boolean>; close: () => void } | undefined {
  if (typeof BroadcastChannel !== "function") return undefined;
  const channelName = `pgxsinkit:handover:${storeIdentityComponent(storePath)}`;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(channelName);
  } catch {
    return undefined;
  }

  channel.addEventListener("message", (event) => {
    const request = readMessageId(event, RELEASE_REQUEST);
    if (request === undefined) return;
    const retirement = retireIfIdle();
    if (retirement === undefined) return;
    void retirement.then(
      () => {
        channel.postMessage({ type: RELEASE_REPLY, request });
        channel.close();
        closeWorker();
      },
      // A failed final persist is never an acknowledgement, and must not forcibly close the worker.
      () => undefined,
    );
  });

  return {
    close: () => channel.close(),
    requestRelease: () =>
      new Promise<boolean>((resolve) => {
        const request = crypto.randomUUID();
        const finish = (released: boolean) => {
          clearTimeout(timer);
          channel.removeEventListener("message", reply);
          resolve(released);
        };
        const reply = (event: Event) => {
          if (readMessageId(event, RELEASE_REPLY) === request) finish(true);
        };
        const timer = setTimeout(() => finish(false), HANDOVER_WAIT_MS);
        channel.addEventListener("message", reply);
        channel.postMessage({ type: RELEASE_REQUEST, request });
      }),
  };
}

function readMessageId(event: Event, type: string): string | undefined {
  const data = "data" in event ? event.data : undefined;
  if (typeof data !== "object" || data === null || !("type" in data) || data.type !== type) return undefined;
  if ("request" in data && typeof data.request === "string") return data.request;
  return undefined;
}
