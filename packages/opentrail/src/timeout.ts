/**
 * Waits for `work` for at most `ms`, then rejects with `message`. The work
 * goes on; its later failure is caught, so it can't become an unhandled rejection.
 */
export async function within<T>(work: PromiseLike<T>, ms: number, message: string): Promise<T> {
  const settled = Promise.resolve(work);
  settled.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}
