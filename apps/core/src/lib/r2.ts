// R2 batch deletes (do/artifact/, publish/ and do/space/). The caller passes its bucket; no
// Env here.

/** R2 list and delete both take at most 1000 keys. */
export const R2_BATCH = 1000;

/** Deletes `keys`, R2_BATCH at a time. */
export async function deleteKeys(bucket: R2Bucket, keys: readonly string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += R2_BATCH) await bucket.delete(keys.slice(i, i + R2_BATCH));
}

/** Lists and deletes every key under `prefix`, R2_BATCH at a time. */
export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  // Always list from the start: deleted keys drop out, so a cursor would skip nothing but adds state.
  for (;;) {
    const page = await bucket.list({ prefix, limit: R2_BATCH });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) await bucket.delete(keys);
    if (!page.truncated || keys.length === 0) return;
  }
}
