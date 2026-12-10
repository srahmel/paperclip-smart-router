/**
 * Persistence boundary. The production implementation stores JSON documents
 * in Paperclip plugin state (PostgreSQL, survives restarts); tests use the
 * in-memory implementation. All read-modify-write cycles go through the
 * service mutex because Paperclip runs exactly one worker per plugin.
 */
export interface DocumentStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export class MemoryStore implements DocumentStore {
  readonly docs = new Map<string, string>();
  async get(key: string) {
    const raw = this.docs.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  }
  async set(key: string, value: unknown) {
    // Serialize to mimic a real store: no shared references survive.
    this.docs.set(key, JSON.stringify(value));
  }
}

/** FIFO async mutex. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
