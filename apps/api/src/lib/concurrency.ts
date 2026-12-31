/**
 * Default bounded concurrency for scheduled job Firestore transactions and batch commits.
 * Kept modest to avoid Firestore contention or memory spikes on 256 MiB gcf_gen1 instances.
 */
export const SCHEDULED_JOB_CONCURRENCY = 8;

/**
 * Runs `worker` over `items` with at most `concurrency` promises in flight at once.
 * Preserves input order in the returned array and stops starting new items after the first error.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const normalizedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.max(1, Math.min(normalizedConcurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  async function runWorker(): Promise<void> {
    while (!failed) {
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) {
        return;
      }
      nextIndex += 1;
      try {
        results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
