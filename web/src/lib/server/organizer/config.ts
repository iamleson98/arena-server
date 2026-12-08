/** Priority of every organizer call on the single request lane. */
export const ORGANIZER_PRIORITY = 'organizer' as const;

/** Lichess creation quota per day (docs/LICHESS.md): public arenas and swiss, private ones. */
export const QUOTA_PUBLIC_PER_DAY = 12;
export const QUOTA_PRIVATE_PER_DAY = 24;

/**
 * Longest `conditions.allowList` we send. UNVERIFIED: Lichess documents no limit (LICHESS.md open
 * item 4); 500 is a guess to be replaced after a test against the real endpoint.
 */
export const ALLOW_LIST_MAX = 500;

/** Real sends of one intent before it is abandoned. */
export const MAX_ATTEMPTS = 3;
/** A `sent` intent older than this lost its outcome (crash or timeout): reconcile it. */
export const SENT_STALE_MS = 120_000;
/** A retry waits `RETRY_BACKOFF_MS * attempts` after the last failed attempt. */
export const RETRY_BACKOFF_MS = 60_000;

export const TOURNAMENT_NAME_MIN = 2;
export const TOURNAMENT_NAME_MAX = 30;
