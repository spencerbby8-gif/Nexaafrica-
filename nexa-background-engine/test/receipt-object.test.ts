import { expect, it } from 'vitest';
import { verifyReceiptObject } from '../src/persistence/receipt-object';

it('accepts identical redelivery but never replaces a prior receipt', async () => {
  let saved: string | undefined;
  let calls = 0;
  const bucket = {
    async put(_: string, value: string, options: R2PutOptions) {
      expect(options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
      saved ??= value;
    },
    async get() { return saved && { text: async () => saved }; },
  } as unknown as R2Bucket;
  const write = (body: string) => verifyReceiptObject(bucket, 'test', body, () => { calls++; });
  await write('a');
  await write('a');
  await expect(write('b')).rejects.toThrow('conflicting');
  expect(saved).toBe('a');
  expect(calls).toBe(6);
});

it('fails closed on missing readback', async () => {
  const bucket = { put: async () => null, get: async () => null } as unknown as R2Bucket;
  await expect(verifyReceiptObject(bucket, 'test', 'a', () => undefined)).rejects.toThrow('Missing');
});
