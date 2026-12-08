export { auditAccessGateOff } from './access/boot.ts';
export { accessEmailPolicy, accessGate, resetAccessGate } from './access/gate.ts';
export { adminGate } from './admin-gate.ts';
export { attachSession } from './attach.ts';
export {
	AuthConfigError,
	adminIds,
	allowedOrigin,
	deployment,
	oauthSettings,
	type Deployment,
	type OAuthSettings
} from './config.ts';
export { cookieOptions, readCookie } from './cookies.ts';
export { checkRequestOrigin, verifySameOrigin } from './csrf.ts';
export { clientKey, truncateUserAgent } from './ip.ts';
export {
	AUTH_FAILURES,
	OAUTH_STATE_TTL_MS,
	beginLogin,
	completeLogin,
	lichessPaused,
	type AuthFailure
} from './oauth.ts';
export {
	GLOBAL,
	authLimits,
	serviceBusy,
	takeAll,
	tooManyRequests,
	unknownClient
} from './rate-limit.ts';
export { refusal, isActionRequest, type RefusalCode } from './refusal.ts';
export { safeReturnTo } from './return-to.ts';
export {
	buildAuthUser,
	hasPermission,
	isStepUpFresh,
	requireAdmin,
	requireUser,
	type AuthSession,
	type AuthUser,
	type Permission,
	type Role
} from './roles.ts';
export { safeErrorMessage, scrubSecrets } from './scrub.ts';
export {
	createSession,
	resolveSession,
	revokeAllSessions,
	revokeSession,
	rotateSession,
	type RotatedSession
} from './sessions.ts';
export { requireFreshCode } from './stepup/http.ts';
export { lockoutSummary, type LockoutSummary } from './stepup/lockouts.ts';
export {
	ENROL_PATH,
	VERIFY_PATH,
	stepUpLanding,
	stepUpLocation,
	stepUpRedirect
} from './stepup/redirect.ts';
export { assertStartup } from './startup.ts';
