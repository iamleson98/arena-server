export { auditAccessGateOff } from './access/boot.ts';
export { accessEmailPolicy, accessGate, resetAccessGate } from './access/gate.ts';
export { adminGate } from './admin-gate.ts';
export { attachSession } from './attach.ts';
export {
	REAUTH_WINDOW_MS,
	accountView,
	changePasswordSafely,
	completeGoogleSignup,
	completePasswordReset,
	completeSignup,
	confirmEmailChange,
	confirmGuardianConsent,
	deviceAccountOf,
	googleSignIn,
	googleSignupPending,
	guardianEmailOf,
	linkGoogle,
	normaliseEmail,
	passwordAccountOf,
	reauthenticate,
	recentlyReauthenticated,
	requestEmailChange,
	requestPasswordReset,
	requestSignup,
	resendGuardianConsent,
	signIn,
	signOutEverywhere,
	unlinkGoogle,
	type AccountView,
	type Guardian,
	type MailContext,
	type Profile,
	type ProfileProblem
} from './accounts.ts';
export {
	AuthConfigError,
	adminIds,
	allowedOrigin,
	deployment,
	googleClient,
	googleEnabled,
	maxPendingStates,
	parseUserId,
	type Deployment,
	type OidcClient
} from './config.ts';
export { cookieOptions, readCookie } from './cookies.ts';
export { checkRequestOrigin, verifySameOrigin } from './csrf.ts';
export { clientKey, truncateUserAgent } from './ip.ts';
export {
	KNOWN_DEVICE_MAX_AGE_SECONDS,
	issueKnownDevice,
	knownDeviceKey,
	knownDeviceOf,
	type DeviceAccount
} from './known-device.ts';
export { nameError, nameKey, normaliseName, NAME_MAX_CHARS, type NameError } from './names.ts';
export {
	AUTH_FAILURES,
	OAUTH_STATE_TTL_MS,
	beginOidc,
	completeOidc,
	jwksFor,
	type AuthFailure
} from './oidc.ts';
export { PASSWORD_MAX_CHARS, PASSWORD_MIN_CHARS, type PasswordProblem } from './password.ts';
export {
	GLOBAL,
	addressKey,
	authLimits,
	forgetSigninFailures,
	reentryKey,
	serviceBusy,
	signinBackoff,
	signinPair,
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
	hasVerifiedEmail,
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
