import { onResultsChanged } from '../sync/events.ts';

const ALL = '*';

/** Seasons whose mirror changed since a job last looked, with the time of the first and last change. */
export class DirtyTracker {
	readonly #seasons = new Map<string, number>();
	#firstAt: number | null = null;
	#lastAt: number | null = null;

	/** A null season id (a tournament outside any season) means every active season. */
	mark(seasonId: string | null, at: number): void {
		const key = seasonId ?? ALL;
		this.#seasons.set(key, at);
		this.#firstAt ??= at;
		this.#lastAt = at;
	}

	get firstAt(): number | null {
		return this.#firstAt;
	}

	get lastAt(): number | null {
		return this.#lastAt;
	}

	/** Replaces an "all seasons" mark by one mark per open season. */
	expand(open: readonly string[]): void {
		const at = this.#seasons.get(ALL);
		if (at === undefined) return;
		this.#seasons.delete(ALL);
		for (const id of open) if (!this.#seasons.has(id)) this.#seasons.set(id, at);
		if (this.#seasons.size === 0) this.clear();
	}

	has(seasonId: string): boolean {
		return this.#seasons.has(seasonId);
	}

	seasonIds(): string[] {
		return [...this.#seasons.keys()].filter((k) => k !== ALL);
	}

	get dirty(): boolean {
		return this.#seasons.size > 0;
	}

	forget(seasonId: string): void {
		this.#seasons.delete(seasonId);
		if (this.#seasons.size === 0) {
			this.#firstAt = null;
			this.#lastAt = null;
		}
	}

	clear(): void {
		this.#seasons.clear();
		this.#firstAt = null;
		this.#lastAt = null;
	}
}

/** Official numbers change on authoritative results; the live projection on any change. */
export const officialDirty = new DirtyTracker();
export const liveDirty = new DirtyTracker();

let unsubscribe: (() => void) | undefined;

/** Subscribes once to the sync engine's change events (listener failures never reach a job). */
export function ensureSubscribed(): void {
	unsubscribe ??= onResultsChanged((event) => {
		liveDirty.mark(event.seasonId, event.at);
		if (event.final) officialDirty.mark(event.seasonId, event.at);
	});
}

/** Marks everything dirty and drops the subscription: boot state, and a clean slate for tests. */
export function resetDirty(): void {
	unsubscribe?.();
	unsubscribe = undefined;
	officialDirty.clear();
	liveDirty.clear();
	liveDirty.mark(null, 0);
}
resetDirty();
