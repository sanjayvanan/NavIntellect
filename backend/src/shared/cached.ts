/** Wraps an expensive read: one call per `ms`, shared by everyone asking meanwhile. Errors are not kept. */
export function cached<T>(ms: number, load: () => Promise<T>): () => Promise<T> {
  let at = 0;
  let value: Promise<T> | null = null;
  return () => {
    if (value && Date.now() - at < ms) return value;
    at = Date.now();
    const p = load();
    value = p;
    p.catch(() => {
      if (value === p) value = null;
    });
    return p;
  };
}
