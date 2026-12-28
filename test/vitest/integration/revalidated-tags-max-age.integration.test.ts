import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { expect, it, vi } from 'vitest';
import { createTagHandler } from '../tagCleanupHandler';

it('removes expired tags across instances without losing a concurrent refresh', async ({
  onTestFinished,
}) => {
  const redisUrl =
    process.env.REDIS_URL ||
    `redis://${process.env.REDISHOST || 'localhost'}:${process.env.REDISPORT || '6379'}`;
  const keyPrefix = `tag-expiry:${randomUUID()}:`;
  const hash = keyPrefix + '__revalidated_tags__';
  const client = createClient({ url: redisUrl });
  await client.connect();
  onTestFinished(async () => {
    try {
      await client.unlink(hash);
    } finally {
      await client.disconnect();
    }
  });

  const expired = '_N_T_/expired';
  const refreshed = '_N_T_/refreshed';
  const old = String(Date.now() - 120_000);
  await client.hSet(hash, { [expired]: old, [refreshed]: old });

  const cleaner = await createTagHandler(redisUrl, keyPrefix, 60_000);
  const peer = await createTagHandler(redisUrl, keyPrefix);
  expect(peer.tags.has(expired)).toBe(true);
  expect(cleaner.tags.get(refreshed)).toBe(Number(old));
  let notification = '';
  const channel = peer.tags['syncChannel'];
  await peer.tags['subscriberClient'].subscribe(channel, (message) => {
    if (JSON.parse(message).type !== 'insert') notification = message;
  });

  const newer = String(Date.now());
  await client.hSet(hash, refreshed, newer);
  await cleaner.handler.revalidateTag('_N_T_/other');
  await vi.waitFor(() => {
    expect(cleaner.tags.has(expired)).toBe(false);
    expect(peer.tags.has(expired)).toBe(false);
    expect(notification).not.toBe('');
  });
  expect(await client.hGet(hash, expired)).toBeNull();
  expect(await client.hGet(hash, refreshed)).toBe(newer);
  expect(peer.tags.has(refreshed)).toBe(true);

  const delayed = notification;
  await peer.handler.revalidateTag(expired);
  const fresh = peer.tags.get(expired);
  expect(fresh).toBeGreaterThan(Number(old));
  await client.publish(channel, delayed);
  await client.publish(
    channel,
    JSON.stringify({ type: 'insert', key: 'barrier', value: 1 }),
  );
  await vi.waitFor(() => {
    expect(cleaner.tags.has('barrier')).toBe(true);
    expect(peer.tags.has('barrier')).toBe(true);
  });
  expect(cleaner.tags.get(expired)).toBe(fresh);
  expect(peer.tags.get(expired)).toBe(fresh);
});
