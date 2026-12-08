import { EventEmitter } from 'node:events';

export interface ResultsChanged {
	tournamentId: string;
	seasonId: string | null;
	/** True for authoritative (finished) results, false for the live path. */
	final: boolean;
	/** Players whose rank or score changed, were added or removed. */
	changed: number;
	at: number;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(20);

/** Subscribes to mirror changes (the live projection step); returns the unsubscribe function. */
export function onResultsChanged(listener: (event: ResultsChanged) => void): () => void {
	emitter.on('results', listener);
	return () => emitter.off('results', listener);
}

/** Listener failures are swallowed: a subscriber can never break a sync job. */
export function emitResultsChanged(event: ResultsChanged): void {
	for (const listener of emitter.listeners('results')) {
		try {
			(listener as (e: ResultsChanged) => void)(event);
		} catch {
			// a faulty subscriber must not fail the job
		}
	}
}
