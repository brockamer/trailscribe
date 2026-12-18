/** Wait for background work, but never longer than `ms`. Never throws. */
export async function settleWithin(
  pending: Promise<unknown>[],
  ms: number,
  onTimeout: () => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
    });
    const winner = await Promise.race([Promise.allSettled(pending).then(() => false), timedOut]);
    if (winner) onTimeout();
  } catch {
    // waiting must never change the step's outcome
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
