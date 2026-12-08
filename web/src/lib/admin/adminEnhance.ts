import { enhance } from '$app/forms';
import { mount, unmount } from 'svelte';
import StepUpPrompt from '#lib/components/admin/StepUpPrompt.svelte';
import { adminErrorMessage, browserLocale, type AdminErrorBody } from './messages.js';

type Data = Record<string, unknown> | undefined;
type SubmitFunction = NonNullable<Parameters<typeof enhance<Data, Data>>[1]>;

/** The result shape sui's `onsuccess` receives. */
type ActionResult = {
	type: 'success' | 'failure' | 'redirect' | 'error';
	data?: unknown;
	error?: unknown;
	status?: number;
};

let prompt: ReturnType<typeof mount> | null = null;

/** Opens the step-up dialog (once) over the page; verified, it re-sends the form. */
function askForStepUp(form: HTMLFormElement): void {
	if (prompt) return;
	const close = () => {
		if (prompt) void unmount(prompt);
		prompt = null;
	};
	prompt = mount(StepUpPrompt, {
		target: document.body,
		props: {
			returnTo: location.pathname + location.search,
			locale: browserLocale(),
			onverified: () => {
				close();
				if (form.isConnected) form.requestSubmit();
			},
			onclose: close
		}
	});
}

function createEnhance(options: { failuresAsErrors: boolean }): typeof enhance {
	const wrapped = (form: HTMLFormElement, submit?: SubmitFunction) =>
		enhance(form, async (input) => {
			const callback = await submit?.(input);
			if (!callback) return;
			return async (args) => {
				const { result } = args;
				const asError =
					result.type === 'error' ||
					(result.type === 'failure' && options.failuresAsErrors);
				if (!asError) return callback(args);
				const body = ((result.type === 'error' ? result.error : result.data) ??
					{}) as AdminErrorBody;
				if (body.code === 'step_up_required') askForStepUp(form);
				// sui shows an error result as the form's own message: say it in the page's language
				const error = { ...body, message: adminErrorMessage(browserLocale(), body) };
				return callback({
					...args,
					result: { type: 'error', status: result.status, error: error as never }
				});
			};
		});
	return wrapped as typeof enhance;
}

/**
 * The enhance function every admin form passes to sui:
 * `{@attach suiEnhance(form, adminEnhance, { onsuccess: onlySuccess(...) })}`.
 *
 * - SvelteKit's `{type:'error'}` results (the hook's refusals, `requireAdmin`, `requireFreshCode`)
 *   are shown in the page's language, whatever the server's English message.
 * - `step_up_required` opens the step-up dialog over the page (the form keeps its values) and,
 *   once the code is accepted, sends the form again.
 * - `fail()` data still maps onto fields (sui's own behaviour).
 */
export const adminEnhance: typeof enhance = createEnhance({ failuresAsErrors: false });

/**
 * For the verification and enrolment forms, whose failures carry a `code` and no field errors:
 * a failure is shown as the form's localised message instead of bogus field errors.
 */
export const accountFormEnhance: typeof enhance = createEnhance({ failuresAsErrors: true });

/**
 * sui calls `onsuccess` for a redirect too; an admin form acts (toast, reset, close) only for a
 * real `success`. Wrap the handler with this.
 */
export const onlySuccess =
	(handler: (result: ActionResult) => void | Promise<void>) =>
	(result: ActionResult): void | Promise<void> =>
		result.type === 'success' ? handler(result) : undefined;
