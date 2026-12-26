let tail: Promise<unknown> = Promise.resolve();

/** Serialize recordings: one browser profile + one model stream at a time. */
export function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = tail.then(task, task);
  tail = next.catch(() => undefined);
  return next;
}
