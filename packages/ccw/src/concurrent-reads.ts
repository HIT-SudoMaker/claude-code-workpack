const FILE_READ_CONCURRENCY = 8;

/** 限制并发读取，按输入顺序返回结果或最靠前的错误 */
export async function mapReads<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
  concurrency = FILE_READ_CONCURRENCY,
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('invalid-concurrency');
  const pending = items.entries();
  const results: R[] = [];
  let failedIndex = items.length;
  let failure: unknown;
  async function consume() {
    for (const [index, item] of pending) {
      if (failedIndex < items.length) return;
      try {
        results[index] = await read(item);
      } catch (error) {
        if (index < failedIndex) {
          failedIndex = index;
          failure = error;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, consume));
  if (failedIndex < items.length) throw failure;
  return results;
}
