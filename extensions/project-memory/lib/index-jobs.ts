/** Some model providers ignore cancellation. Release this session's worker slot
 * promptly and never apply a late response to the next session. */
export async function cancelable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener("abort", cancel); }
}

interface JobOptions { maxBatches?: number; force?: boolean; signal?: AbortSignal; }
interface Job<T> { work: Promise<T>; full: boolean; signal?: AbortSignal; }

/** Coalesce identical source jobs. Force and full scans queue behind a partial pass, then
 * open the latest snapshot. Cancelling a waiter must never cancel another caller's job. */
export class IndexJobs<T> {
  private readonly running = new Map<string, Job<T>>();

  async run(key: string, options: JobOptions, start: () => Promise<T>): Promise<T> {
    const { signal } = options;
    signal?.throwIfAborted();
    const previous = this.running.get(key);
    const full = options.maxBatches === Infinity;
    if (previous && !options.force && !previous.signal?.aborted && (!full || previous.full)) {
      return signal ? cancelable(previous.work, signal) : previous.work;
    }
    const work = (async () => {
      if (previous) await previous.work.catch(() => undefined);
      signal?.throwIfAborted();
      return start();
    })();
    this.running.set(key, { work, signal, full });
    const clear = () => { if (this.running.get(key)?.work === work) this.running.delete(key); };
    void work.then(clear, clear);
    // A waiting caller can leave immediately. Its place in the queue remains occupied
    // until the previous job settles, so a third request cannot jump the queue.
    return previous && signal ? cancelable(work, signal) : work;
  }
}
