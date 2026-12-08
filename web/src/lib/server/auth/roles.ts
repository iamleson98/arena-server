import { error } from '@sveltejs/kit';

/** `player` is everyone's default; `admin` comes only from the `ADMIN_USER_IDS` allow-list. */
export const ROLES = ['player', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** Code checks permissions, never role names. */
export const PERMISSIONS = ['season:join', 'admin:access'] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
	player: ['season:join'],
	admin: ['admin:access']
};

export type AuthUser = {
	/** The integer user id (the arena ticket `sub`); server-side only, never shown. */
	id: number;
	displayName: string;
	/** An identity carries a proven email address: required before rated play. */
	emailVerified: boolean;
	roles: Role[];
	permissions: Permission[];
};

export type AuthSession = {
	/** The stored identifier (SHA-256 of the cookie token): server-side use only, never logged. */
	id: string;
	userId: number;
	createdAt: number;
	expiresAt: number;
	/** Until when the last admin step-up (second factor) counts; `null` until one happened. */
	adminVerifiedUntil: number | null;
};

type UserRow = { id: number; displayName: string };

export function buildAuthUser(
	row: UserRow,
	emailVerified: boolean,
	admins: ReadonlySet<number>
): AuthUser {
	const roles: Role[] = admins.has(row.id) ? ['player', 'admin'] : ['player'];
	const permissions = [...new Set(roles.flatMap((role) => ROLE_PERMISSIONS[role]))];
	return { id: row.id, displayName: row.displayName, emailVerified, roles, permissions };
}

export const hasPermission = (user: AuthUser, permission: Permission): boolean =>
	user.permissions.includes(permission);

type Guarded = { locals: Pick<App.Locals, 'user' | 'session'> };

/** The signed-in user, or a 401 whose body carries `code: 'unauthenticated'`. */
export function requireUser(event: Guarded): AuthUser {
	if (!event.locals.user) error(401, { message: 'Sign in required', code: 'unauthenticated' });
	return event.locals.user;
}

/** A step-up that has not expired: the second factor was proven recently on this very session. */
export const isStepUpFresh = (
	session: Pick<AuthSession, 'adminVerifiedUntil'> | null,
	now: number
): boolean =>
	session !== null && session.adminVerifiedUntil !== null && session.adminVerifiedUntil > now;

/**
 * Guard for admin routes. `stepUp: true` is required for every admin mutation and for reading
 * finalist evidence: the session must carry a step-up that has not expired (`/admin/verify`
 * writes it, on a rotated session), otherwise the call is refused with
 * `code: 'step_up_required'`.
 */
export function requireAdmin(
	event: Guarded,
	options: { stepUp: boolean },
	now: number = Date.now()
): AuthUser {
	const user = requireUser(event);
	if (!hasPermission(user, 'admin:access'))
		error(403, { message: 'Forbidden', code: 'forbidden' });
	if (options.stepUp && !isStepUpFresh(event.locals.session, now)) {
		error(403, { message: 'Step-up verification required', code: 'step_up_required' });
	}
	return user;
}
