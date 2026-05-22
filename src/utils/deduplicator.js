/**
 * In-memory deduplicator for Slack event IDs and file IDs.
 *
 * Slack retries failed events up to 3 times within ~1 minute.
 * We keep processed IDs for 10 minutes to safely ignore retries.
 *
 * Memory footprint: ~200 bytes per entry × 20 events/day = negligible.
 * For multi-instance deployments, swap this for Redis or Cloud Memorystore.
 */

const EXPIRY_MS = 10 * 60 * 1000; // 10 minutes

class Deduplicator {
  constructor() {
    /** @type {Map<string, number>} id → expiry timestamp */
    this._store = new Map();
  }

  /**
   * Check if an event ID has been seen recently.
   * @param {string} id
   * @returns {boolean}
   */
  has(id) {
    const expiry = this._store.get(id);
    if (!expiry) return false;

    if (Date.now() > expiry) {
      // Expired entry — clean up
      this._store.delete(id);
      return false;
    }
    return true;
  }

  /**
   * Mark an event ID as processed.
   * @param {string} id
   */
  add(id) {
    this._store.set(id, Date.now() + EXPIRY_MS);
    this._cleanup();
  }

  /**
   * Remove expired entries periodically to avoid unbounded memory growth.
   * Runs probabilistically (1 in 10 calls) to minimize overhead.
   */
  _cleanup() {
    if (Math.random() > 0.1) return;
    const now = Date.now();
    for (const [key, expiry] of this._store) {
      if (now > expiry) this._store.delete(key);
    }
  }
}

// Singleton — shared across all requests in the same process
export const deduplicator = new Deduplicator();
