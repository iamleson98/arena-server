import { deserialize } from '$app/forms';

// A person's own request to a form action from script (the planner sends one row at a time and
// shows each answer). It is a POST with the headers SvelteKit's `enhance` sends, so the server treats
// it exactly like an enhanced form: same Origin check, same step-up gate, a failure answered as data
// (status 200) and not as a failed resource.

export type Posted<T> =
	| { type: 'success'; data: T }
	| { type: 'failure'; code: string | null; messages: string[] }
	| { type: 'step_up' }
	| { type: 'error'; code: string | null };

type Body = {
	code?: string;
	errors?: Record<string, string[]>;
};

export async function postAction<T>(url: string, body: FormData): Promise<Posted<T>> {
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
			body
		});
		const result = deserialize(await response.text());
		if (result.type === 'success') return { type: 'success', data: result.data as T };
		if (result.type === 'failure') {
			const data = (result.data ?? {}) as Body;
			return {
				type: 'failure',
				code: data.code ?? null,
				messages: Object.values(data.errors ?? {}).flat()
			};
		}
		if (result.type === 'error') {
			const code = (result.error as Body | undefined)?.code ?? null;
			return code === 'step_up_required' ? { type: 'step_up' } : { type: 'error', code };
		}
		return { type: 'error', code: null };
	} catch {
		return { type: 'error', code: null };
	}
}
