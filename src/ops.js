import { randomUUID } from "node:crypto";
import { codedError } from "./errors.js";

/** Owns the in-flight delegations. Cancel can run while delegate awaits. */
class OperationRegistry {
  // By a delegation id this server mints: it exists from acquire, and a run that wedges before Codex
  // names a thread has no other handle.
  /** @type {Map<string, any>} */
  #active = new Map();
  // A set per thread: a resume shares its thread id with the turn it resumes, both live, and one id per
  // thread would let whichever finished first deregister the other.
  /** @type {Map<string, Set<string>>} */
  #byThread = new Map();
  #closed = false;

  /** @param {{ id?: string, threadId?: string | null, cancel?: Function }} [options] An MCP task passes its task id as `id`. */
  acquire({ id, threadId = null, cancel } = {}) {
    if (typeof cancel !== "function") throw new TypeError("cancel must be a function");
    if (this.#closed) {
      throw codedError("shutting_down", "The server is shutting down, so Codex was not started.");
    }

    const delegationId = id ?? randomUUID();
    if (this.#active.has(delegationId)) throw new Error(`Delegation ${delegationId} is already running.`);
    const record = {
      delegationId,
      threadId: threadId || null,
      cancel,
      cancelPromise: null,
    };
    this.#active.set(delegationId, record);
    this.#indexThread(record);

    return {
      delegationId,
      /** @param {string} id */
      updateThreadId: (id) => {
        if (!id || this.#active.get(delegationId) !== record) return;
        if (record.threadId === id) return;
        // `resume A` can come back as a new thread B (`resumed: false`); A then names the ended
        // thread, not this run.
        this.#deindexThread(record);
        record.threadId = id;
        this.#indexThread(record);
      },
      release: () => {
        if (this.#active.get(delegationId) !== record) return;
        this.#active.delete(delegationId);
        this.#deindexThread(record);
      },
    };
  }

  /**
   * `id` and `threadId` each take a delegation id, or a thread id that cancels every run on it; a run has to
   * match both when both are given. Omitting both cancels everything active: with several running there is no
   * defensible way to pick one.
   *
   * @param {{ id?: string | null, threadId?: string | null, cause?: string }} [options]
   */
  async cancel({ id = null, threadId = null, cause = "user" } = {}) {
    const wanted = id || threadId || null;
    // Every later acquire is refused, so no delegation starts Codex past the server's exit.
    if (cause === "shutdown") this.#closed = true;

    if (!wanted) {
      if (this.#active.size === 0) return { status: "nothing-active" };
      const targets = [...this.#active.values()];
      await this.#cancelSelected(targets, cause);
      return { status: "cancelled", cause, cancelled: targets.map(summarize) };
    }

    const targets = this.#resolveTargets(wanted).filter(
      (record) => !threadId || this.#resolveTargets(threadId).includes(record)
    );
    if (targets.length === 0) {
      return { status: "not-found", id: wanted, ...(id && threadId ? { threadId } : {}) };
    }
    await this.#cancelSelected(targets, cause);
    return { status: "cancelled", cause, id: wanted, cancelled: targets.map(summarize) };
  }

  /** @param {any} record */
  #cancelOne(record, cause) {
    record.cancelPromise ??= record.cancel({ cause });
    return record.cancelPromise;
  }

  /** @param {any[]} records */
  async #cancelSelected(records, cause) {
    const outcomes = await Promise.allSettled(
      records.map((record) => this.#cancelOne(record, cause))
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure) throw failure.reason;
  }

  /** @param {string} wanted */
  #resolveTargets(wanted) {
    const direct = this.#active.get(wanted);
    if (direct) return [direct];
    const ids = this.#byThread.get(wanted);
    if (!ids) return [];
    return [...ids].map((did) => this.#active.get(did)).filter(Boolean);
  }

  /** @param {any} record */
  #indexThread(record) {
    if (!record.threadId) return;
    const ids = this.#byThread.get(record.threadId);
    if (ids) ids.add(record.delegationId);
    else this.#byThread.set(record.threadId, new Set([record.delegationId]));
  }

  /** @param {any} record */
  #deindexThread(record) {
    if (!record.threadId) return;
    const ids = this.#byThread.get(record.threadId);
    if (!ids) return;
    ids.delete(record.delegationId);
    if (ids.size === 0) this.#byThread.delete(record.threadId);
  }
}

/** @param {any} record */
function summarize(record) {
  return { delegationId: record.delegationId, threadId: record.threadId };
}

export function createOperationRegistry() {
  return new OperationRegistry();
}
