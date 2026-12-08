export type SyncRuntimeState = 'disabled' | 'running' | 'lock_held' | 'stopped';

export interface SyncRuntimeStatus {
	state: SyncRuntimeState;
	/** Human readable line for the admin dashboard and `/healthz`. */
	message: string;
}

const MESSAGES: Record<SyncRuntimeState, string> = {
	disabled: 'sync: disabled',
	running: 'sync: running',
	lock_held: 'sync: not running (lock held)',
	stopped: 'sync: stopped'
};

let current: SyncRuntimeState = 'disabled';

/** What this process is doing with the sync engine; set by the runtime, read by the health view. */
export function setSyncRuntimeState(state: SyncRuntimeState): void {
	current = state;
}

export function syncRuntimeStatus(): SyncRuntimeStatus {
	return { state: current, message: MESSAGES[current] };
}
