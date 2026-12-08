import type { Cookies } from '@sveltejs/kit';
import type { Deployment } from './config.ts';

export type CookieOptions = Parameters<Cookies['set']>[2];

export const SESSION_COOKIE_NAMES = ['__Host-session', 'dev-session'] as const;

/** The value of the first cookie called `name` in a `Cookie` request header. */
export function readCookie(header: string | null, name: string): string | null {
	if (!header) return null;
	for (const part of header.split(';')) {
		const separator = part.indexOf('=');
		if (separator !== -1 && part.slice(0, separator).trim() === name) {
			return part.slice(separator + 1).trim();
		}
	}
	return null;
}

/**
 * `__Host-` rules: Secure, Path=/, no Domain. HttpOnly and SameSite=Lax always. The same
 * attributes are used to delete a cookie, which the prefix also requires.
 */
export const cookieOptions = (config: Deployment, maxAgeSeconds?: number): CookieOptions => ({
	path: '/',
	httpOnly: true,
	secure: config.secureCookies,
	sameSite: 'lax',
	...(maxAgeSeconds === undefined ? {} : { maxAge: maxAgeSeconds })
});
