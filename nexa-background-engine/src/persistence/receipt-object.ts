/** Checkpoint payloads are deterministic. A retry after a lost acknowledgement
 * may reuse exactly the same bytes, but must never replace a different receipt. */
export async function verifyReceiptObject(bucket: Pick<R2Bucket, 'put' | 'get'>, key: string, body: string, count: () => void) {
  count();
  await bucket.put(key, body, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json' },
  });
  count();
  const stored = await bucket.get(key);
  if (!stored || (await stored.text()) !== body) throw new Error('Missing or conflicting durable receipt');
}
