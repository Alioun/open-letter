import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export class JobsUnavailable extends Error {
  constructor() {
    super(
      "Die Hintergrundverarbeitung ist nicht bereit. Versuche es später erneut.",
    );
    this.status = 503;
  }
}

export function createDurableWork(
  connection,
  { enqueue, ttl, prepare = async () => ({}) },
) {
  const context = new AsyncLocalStorage();
  let ready = false;
  let failure = "initializing";
  return {
    get status() {
      return { ready, failure };
    },
    available() {
      ready = true;
      failure = null;
    },
    unavailable(reason = "unavailable") {
      ready = false;
      failure = reason;
    },
    async run(operation) {
      if (!ready) throw new JobsUnavailable();
      return connection.transaction(
        async () => {
          if (!ready) throw new JobsUnavailable();
          return context.run(true, operation);
        },
        { immediate: true },
      );
    },
    // A mail goes out now, or from `at` on. Either way it is kept `ttl`
    // seconds from when it may go out.
    async email(kind, args, { at = null } = {}) {
      if (!ready) throw new JobsUnavailable();
      if (!context.getStore())
        throw new Error("Queue mail inside durableWork.run");
      const payload = {
        kind,
        ...args,
        messageId: randomUUID(),
        ...(await prepare(kind, args)),
      };
      const runAt = at && Math.ceil(at.getTime() / 1000);
      const wait = runAt
        ? Math.max(0, runAt - Math.floor(Date.now() / 1000))
        : 0;
      return enqueue("emails", payload, {
        runAt,
        maxAttempts: 5,
        expires: ttl + wait,
        connection,
      });
    },
  };
}
