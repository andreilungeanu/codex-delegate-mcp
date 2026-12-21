import { randomUUID } from "node:crypto";
import { codedError } from "./errors.js";

/** Owns the in-flight delegations. Cancel can run while delegate awaits. */
class OperationRegistry {
  // By a delegation id this server mints: it exists from acquire, and a run that wedges before Codex
  // names a thread has no other handle. A thread can hold two runs: a resume and the turn it resumes.
  /** @type {Map<string, any>} */
  #active = new Map();
  #closed = false;

  /** @param {{ id?: string, threadId?: string | null, cancel?: Function }} [options] An MCP task passes its task id as `id`. */
  acquire({ id, threadId = null, cancel } = {}) {
    if (typeof cancel !== "function") throw new TypeError("cancel must be a function");
    if (this.#closed) {
      throw codedError("shutting_down", "The server is shutting down, so Codex was not started.");
    }

    const delegationId = id ?? randomUUID();
    if (this.#active.has(delegationId)) throw new Error(`Delegation ${delegationId} is already running.`);
    const record = { delegationId, threadId, cancel, cancelPromise: null };
    this.#active.set(delegationId, record);

    return {
      delegationId,
      // `resume A` can come back as a new thread B (`resumed: false`); A then names the ended thread,
      // not this run.
      /** @param {string} id */
      updateThreadId: (id) => { record.threadId = id; },
      release: () => { this.#active.delete(delegationId); },
    };
  }

  /**
   * `id` and `threadId` each take a delegation id, or a thread id that cancels every run on it; a run has to
   * match both when both are given. Omitting both cancels everything active: with several running there is no
   * defensible way to pick one.
   *
   * @param {{ id?: string | null, threadId?: string | null, cause?: string }} [options]
   */
  async cancel({ id, threadId, cause = "user" } = {}) {
    // Every later acquire is refused, so no delegation starts Codex past the server's exit.
    if (cause === "shutdown") this.#closed = true;

    const wanted = [id, threadId].filter(Boolean);
    const targets = [...this.#active.values()].filter((record) =>
      wanted.every((name) => name === record.delegationId || name === record.threadId)
    );
    const named = wanted.length ? { id: wanted[0] } : {};
    if (targets.length === 0) {
      if (!wanted.length) return { status: "nothing-active" };
      return { status: "not-found", ...named, ...(wanted.length > 1 ? { threadId } : {}) };
    }

    const outcomes = await Promise.allSettled(targets.map((record) => (record.cancelPromise ??= record.cancel())));
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure) throw failure.reason;
    return { status: "cancelled", cause, ...named, cancelled: targets.map(summarize) };
  }
}

/** @param {any} record */
function summarize(record) {
  return { delegationId: record.delegationId, threadId: record.threadId };
}

export function createOperationRegistry() {
  return new OperationRegistry();
}
