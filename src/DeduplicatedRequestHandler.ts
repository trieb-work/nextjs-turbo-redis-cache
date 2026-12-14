/// <reference lib="es2021.weakref" />

import { debugVerbose } from './utils/debug';
import { SyncedMap } from './SyncedMap';

// How long a failed request stays cached. Long enough that a slow or failing
// Redis gets at most one GET per key and second from each instance, short
// enough that reads recover soon after Redis does.
const FAILED_REQUEST_CACHE_MS = 1_000;
export class DeduplicatedRequestHandler<
  T extends (...args: [never, never]) => Promise<K>,
  K,
> {
  private inMemoryDeduplicationCache: SyncedMap<Promise<K>>;
  private cachingTimeMs: number;
  private fn: T;

  constructor(
    fn: T,
    cachingTimeMs: number,
    inMemoryDeduplicationCache: SyncedMap<Promise<K>>,
  ) {
    this.fn = fn;
    this.cachingTimeMs = cachingTimeMs;
    this.inMemoryDeduplicationCache = inMemoryDeduplicationCache;
  }

  /**
   * Put a known result into the cache, for example the value that set() is
   * writing. It expires `cachingTimeMs` after now. Returns the cached promise,
   * so that the caller can {@link forget} exactly this entry later.
   */
  seedRequestReturn(key: string, value: K): Promise<K> {
    const resultPromise = Promise.resolve(value);
    void this.inMemoryDeduplicationCache.set(key, resultPromise);

    debugVerbose(
      'DeduplicatedRequestHandler.seedRequestReturn() seeded result ',
      key,
      String(value).substring(0, 200),
    );

    this.expireLater(key, new WeakRef(resultPromise));
    return resultPromise;
  }

  /**
   * Remove the entry for `key` only while it is still `promise`. A newer
   * entry for the same key stays. The removal is local to this instance.
   */
  forget(key: string, promise: Promise<K>): void {
    if (this.inMemoryDeduplicationCache.get(key) === promise) {
      void this.inMemoryDeduplicationCache.delete(key, true);
    }
  }

  // A timer can outlive the cache entry. Only the cache should retain its value.
  private expireLater(
    key: string,
    entry: WeakRef<Promise<K>>,
    afterMs = this.cachingTimeMs,
  ): void {
    setTimeout(() => {
      const promise = entry.deref();
      if (!promise) return;
      debugVerbose(
        'DeduplicatedRequestHandler expiring key from inMemoryDeduplicationCache after',
        key,
        afterMs,
        'ms',
      );
      this.forget(key, promise);
    }, afterMs);
  }

  /**
   * Returns a function that shares one pending or recent result per key. A
   * fetched result expires `cachingTimeMs` after it settles. A rejected
   * request expires after at most one second, so callers get the same error
   * for a short time only and then try again.
   *
   * Callers get the cached promise itself, not a copy. Both handlers cache
   * strings, which are immutable.
   */
  deduplicatedFunction = (key: string): T => {
    debugVerbose(
      'DeduplicatedRequestHandler.deduplicatedFunction() called with',
      key,
    );
    const dedupedFn = (...args: [never, never]): Promise<K> => {
      const cached = this.inMemoryDeduplicationCache.get(key);
      if (cached) {
        debugVerbose(
          'DeduplicatedRequestHandler.deduplicatedFunction().dedupedFn ',
          key,
          'found key in inMemoryDeduplicationCache',
        );
        return cached;
      }

      const promise = this.fn(...args);
      void this.inMemoryDeduplicationCache.set(key, promise);

      debugVerbose(
        'DeduplicatedRequestHandler.deduplicatedFunction().dedupedFn ',
        key,
        'did not find key in inMemoryDeduplicationCache. Fetching it now',
      );

      const entry = new WeakRef(promise);
      promise.then(
        () => this.expireLater(key, entry),
        () =>
          this.expireLater(
            key,
            entry,
            Math.min(this.cachingTimeMs, FAILED_REQUEST_CACHE_MS),
          ),
      );
      return promise;
    };
    return dedupedFn as T;
  };
}
