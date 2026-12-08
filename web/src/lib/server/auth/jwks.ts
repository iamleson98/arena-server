import type { KeyObject } from 'node:crypto';
import { logger } from '../http/logger.ts';
import { UpstreamError, upstreamRequest } from './http-client.ts';
import { rsaKeyFromJwk } from './id-token.ts';

const MIN_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 3_600_000;
const DEFAULT_TTL_MS = 3_600_000;
/** An unknown `kid` refetches the set (a key rotation), at most this often. */
export const REFETCH_INTERVAL_MS = 60_000;
/** How long past their expiry cached keys stay in use while the provider cannot be reached. */
export const MAX_STALE_MS = 24 * 3_600_000;
const MAX_KEYS = 20;

/** `max-age` of a `Cache-Control` header, clamped to 5 minutes .. 24 hours. */
export function cacheTtlMs(cacheControl: string | null): number {
	const match = /(?:^|,)\s*max-age\s*=\s*(\d{1,9})\s*(?:,|$)/i.exec(cacheControl ?? '');
	const ms = match ? Number(match[1]) * 1000 : DEFAULT_TTL_MS;
	return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms));
}

/**
 * The provider's signing keys (`jwks_uri`), cached as `node:crypto` key objects for as long as
 * the provider's `Cache-Control` allows (clamped). A `kid` that is not in the cache causes one
 * refetch (providers rotate keys), never more than once a minute, and concurrent callers share
 * one request. Keys that are not RS256 signing keys are ignored, and a set with no usable key
 * at all counts as a failed fetch: it never replaces the cached keys. When a refetch after expiry
 * fails, the cached keys keep serving for up to `MAX_STALE_MS` (a refetch is tried again at most
 * once a minute), so an outage at the provider does not stop sign-ins that it would not stop
 * on its own side.
 */
export class JwksCache {
	private keys = new Map<string, KeyObject>();
	private expiresAt = 0;
	private fetchedAt = Number.NEGATIVE_INFINITY;
	private pending: Promise<void> | null = null;

	constructor(
		private readonly uri: string,
		private readonly fetchImpl: () => typeof fetch = () => fetch
	) {}

	/** The key for `kid`, or `null` when the provider does not publish it. Throws `UpstreamError`. */
	async key(kid: string, now: number): Promise<KeyObject | null> {
		if (now >= this.expiresAt) await this.refreshOrServeStale(now);
		const known = this.keys.get(kid);
		if (known) return known;
		if (now - this.fetchedAt < REFETCH_INTERVAL_MS) return null;
		await this.refresh(now);
		return this.keys.get(kid) ?? null;
	}

	/** Refetches expired keys; keeps the cached ones (bounded) while the provider fails. */
	private async refreshOrServeStale(now: number): Promise<void> {
		const staleUsable = this.keys.size > 0 && now - this.expiresAt <= MAX_STALE_MS;
		if (staleUsable && now - this.fetchedAt < REFETCH_INTERVAL_MS) return;
		try {
			await this.refresh(now);
		} catch (error) {
			if (!staleUsable) throw error;
			logger.warn(
				{ error: error instanceof Error ? error.name : 'unknown' },
				'jwks refresh failed; serving the cached keys'
			);
		}
	}

	private refresh(now: number): Promise<void> {
		this.pending ??= this.load(now).finally(() => {
			this.pending = null;
		});
		return this.pending;
	}

	private async load(now: number): Promise<void> {
		this.fetchedAt = now;
		const { json, headers } = await upstreamRequest(this.fetchImpl(), this.uri, {
			method: 'GET',
			headers: { accept: 'application/json' }
		});
		const list =
			typeof json === 'object' &&
			json !== null &&
			Array.isArray((json as { keys?: unknown }).keys)
				? (json as { keys: unknown[] }).keys
				: [];
		const keys = new Map<string, KeyObject>();
		for (const jwk of list.slice(0, MAX_KEYS)) {
			const parsed = rsaKeyFromJwk(jwk);
			if (parsed) keys.set(parsed.kid, parsed.key);
		}
		if (keys.size === 0) throw new UpstreamError('parse');
		this.keys = keys;
		this.expiresAt = now + cacheTtlMs(headers.get('cache-control'));
	}
}
