/** The reason field of a confirm dialog: trimmed, at most 500 characters. */
export function readReason(form: FormData): string {
	const raw = form.get('reason');
	return typeof raw === 'string' ? raw.trim().slice(0, 500) : '';
}
