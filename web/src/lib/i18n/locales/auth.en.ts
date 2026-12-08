import type { authVi } from './auth.vi.ts';

export const authEn = {
	'auth.signIn': 'Sign in',
	'auth.signUp': 'Sign up',
	'auth.google': 'Continue with Google',
	'auth.or': 'or',
	'auth.form.problem': 'Please check:',
	'auth.loading': 'Loading',

	'auth.f.email': 'Email',
	'auth.f.password': 'Password',
	'auth.f.newPassword': 'New password',
	'auth.f.confirm': 'Repeat the password',
	'auth.f.currentPassword': 'Current password',
	'auth.f.newEmail': 'New email',
	'auth.f.displayName': 'Display name',
	'auth.f.displayNameHint':
		'1 to 20 characters: Latin letters (Vietnamese accents included), digits, spaces, _ - . This name is public in the standings and in games, and cannot be changed later. A name that looks like a taken one (Lê and Le, rn and m, 0 and o) counts as taken.',
	'auth.f.passwordHint': 'At least 10 characters. A phrase of a few words is a good choice.',
	'auth.f.birthDate': 'Date of birth',
	'auth.f.birthDateHint': 'You must be 16 or older. Your date of birth is not shown publicly.',
	'auth.f.guardianTitle': 'Parent or guardian',
	'auth.f.guardianIntro':
		'Only for players under 18. We email your parent or legal guardian a link to give their consent on the website; you need it before joining a season or receiving a prize.',
	'auth.f.guardianName': "Parent's or guardian's name",
	'auth.f.guardianEmail': "Parent's or guardian's email",
	'auth.f.rules': 'I have read and accept the rules',
	'auth.f.rulesLink': 'Read the rules',

	'auth.v.email': 'Enter a valid email address.',
	'auth.v.passwordRequired': 'Enter your password.',
	'auth.v.passwordShort': 'The password needs at least 10 characters.',
	'auth.v.passwordLong': 'The password can have at most 128 characters.',
	'auth.v.mismatch': 'The two passwords differ.',
	'auth.v.name':
		'1 to 20 characters: Latin letters (Vietnamese accents included), digits, _ - . and spaces (not at the start or end, never two in a row).',
	'auth.v.birthDate': 'Enter a valid date of birth.',
	'auth.v.tooYoung': 'You must be 16 or older to take part.',
	'auth.v.guardianName': 'Players under 18: enter the name of a parent or guardian.',
	'auth.v.guardianEmail': 'Players under 18: enter the email of a parent or guardian.',
	'auth.v.rules': 'You need to accept the rules.',

	'auth.err.invalid_credentials': 'The email or the password is wrong.',
	'auth.err.locked': 'Too many failed attempts. Try again in {seconds} seconds.',
	'auth.err.disabled':
		'This account is locked. Contact the organisers if you think this is a mistake.',
	'auth.err.rate_limited': 'You are going too fast. Wait a moment and try again.',
	'auth.err.token_invalid': 'The link has expired or was already used. Ask for a new one.',
	'auth.err.name_taken': 'This name is taken. Choose another one.',
	'auth.err.common': 'This password is too common. Choose another one.',
	'auth.err.contains_identity': 'The password must not contain your email or display name.',
	'auth.err.wrong_password': 'The current password is wrong.',
	'auth.err.same_email': 'This already is your sign-in email.',
	'auth.err.email_taken': 'This address already belongs to another account.',
	'auth.err.guardian_self': "Enter your parent's or guardian's own email, not yours.",
	'auth.err.guardian_own_address':
		"This address is one of the player's own, so it cannot give a guardian's consent. Ask the player to contact us.",
	'auth.err.last_method':
		'Google is the only way this account signs in, so it cannot be unlinked.',
	'auth.err.not_linked': 'No Google account is linked.',
	'auth.err.no_password': 'This account signs in with Google and has no password.',
	'auth.err.session_gone': 'Your session has ended. Please sign in again.',
	'auth.err.unavailable': 'The service is temporarily unavailable. Try again later.',

	'auth.signin.title': 'Sign in',
	'auth.signin.intro': 'Sign in to join the season, play and follow your results.',
	'auth.signin.forgot': 'Forgot your password?',
	'auth.signin.noAccount': 'No account yet?',
	'auth.signin.signedIn': 'You are signed in as {name}.',
	'auth.signin.toMe': 'Go to your account',

	'auth.signup.title': 'Create an account',
	'auth.signup.intro':
		'Enter your email. We send you a link to choose a display name and a password.',
	'auth.signup.submit': 'Send the link',
	'auth.signup.sentTitle': 'Check your inbox',
	'auth.signup.sentBody':
		'If {email} can be used to sign up, a link (valid for 24 hours) is on its way. Check the spam folder too.',
	'auth.signup.haveAccount': 'Already have an account?',
	'auth.signup.finishTitle': 'Finish your account',
	'auth.signup.finishIntro':
		'Choose a display name and a password. Your display name is your public name in the competition.',
	'auth.signup.finishSubmit': 'Create the account',
	'auth.signup.restart': 'Sign up again',
	'auth.signup.googleTitle': 'Finish signing up with Google',
	'auth.signup.googleIntro':
		'Your Google account is verified. Choose a display name (not your Google name) to finish.',
	'auth.signup.googleExpired':
		'The Google sign-up expired (30 minutes) or was already used. Please start again.',

	'auth.verify.title': 'Confirm your email',
	'auth.verify.intro': 'Confirm to sign in with this address from now on.',
	'auth.verify.submit': 'Confirm the email',
	'auth.verify.done': 'Your sign-in email has been updated.',
	'auth.verify.missing':
		'The link is incomplete. Open the link in the message again, or ask for a new message from your account page.',

	'auth.guardian.title': 'Consent of a parent or guardian',
	'auth.guardian.intro':
		'A player under 18 named you as their parent or legal guardian. Read the text below and confirm only if it is true.',
	'auth.guardian.consentText':
		'I am the parent or legal guardian of this player. I agree that they take part in the Học Vui Chess Season under its official rules, and that any prize they win is paid to me.',
	'auth.guardian.submit': 'I give my consent',
	'auth.guardian.done': 'Thank you. Your consent was recorded.',
	'auth.guardian.missing':
		'The link is incomplete or has expired. Open the link in the message again, or ask the player to send a new one from their account page.',

	'auth.reset.title': 'Reset your password',
	'auth.reset.intro':
		'Enter your sign-in email. We send you a link to choose a new password (valid for 30 minutes).',
	'auth.reset.submit': 'Send the link',
	'auth.reset.sentBody':
		'If {email} is the sign-in email of an account, a link is on its way. Check the spam folder too.',
	'auth.reset.newTitle': 'Choose a new password',
	'auth.reset.newIntro': 'Every device signed in to your account is signed out afterwards.',
	'auth.reset.newSubmit': 'Change the password',
	'auth.reset.done':
		'Your password was changed. Every device was signed out; please sign in again.',

	'auth.me.title': 'Account',
	'auth.me.name': 'Display name',
	'auth.me.nameNote': 'The display name is chosen at sign-up and cannot be changed.',
	'auth.me.email': 'Sign-in email',
	'auth.me.verified': 'Verified',
	'auth.me.changeEmail': 'Change the sign-in email',
	'auth.me.changeEmailSubmit': 'Send a confirmation link',
	'auth.me.changeEmailSent':
		'If {email} can be used, a confirmation link is on its way. Your current email keeps signing in until you confirm.',
	'auth.me.password': 'Password',
	'auth.me.changePassword': 'Change the password',
	'auth.me.passwordChanged': 'Your password was changed. Your other devices were signed out.',
	'auth.me.google': 'Google',
	'auth.me.googleLinked': 'Linked to {email}.',
	'auth.me.googleNone': 'Not linked. Link it to sign in with Google.',
	'auth.me.googleLink': 'Link Google',
	'auth.me.reauthNote': 'To link Google, enter your password first.',
	'auth.me.reauthSubmit': 'Confirm the password',
	'auth.me.reauthDone': 'Password confirmed. Link Google within 5 minutes.',
	'auth.me.googleUnlink': 'Unlink Google',
	'auth.me.googleUnlinkNote': 'Enter your password to unlink. Your other devices are signed out.',
	'auth.me.googleUnlinked': 'Google was unlinked. Your other devices were signed out.',
	'auth.me.googleOnlyMethod':
		'Google is the only way this account signs in, so it cannot be unlinked.',
	'auth.me.guardian': 'Parent or guardian',
	'auth.me.guardianBadgePending': 'Consent pending',
	'auth.me.guardianPending':
		'Waiting for {name} to confirm their consent from the email sent to {email}. You need it before joining a season.',
	'auth.me.guardianDone': '{name} gave their consent.',
	'auth.me.guardianResend': 'Send the email again',
	'auth.me.guardianSent': 'If the consent is still missing, a new link is on its way to {email}.',
	'auth.me.googleOnly': 'You sign in with Google; the account has no password.',
	'auth.me.sessions': 'Signed-in devices',
	'auth.me.sessionsNote': 'Sign out everywhere if you signed in on a device that is not yours.',
	'auth.me.error': 'Could not load your account.',

	'auth.error.retry': 'Try again',
	'auth.error.home': 'Home',
	'auth.error.invalid_request.title': 'Invalid sign-in request',
	'auth.error.invalid_request.body': 'Please start the sign-in again.',
	'auth.error.state_invalid.title': 'The sign-in expired',
	'auth.error.state_invalid.body':
		'A Google sign-in works once, within 10 minutes, in the same browser. Please try again.',
	'auth.error.access_denied.title': 'You cancelled the Google sign-in',
	'auth.error.access_denied.body': 'Nothing changed. You can sign in again at any time.',
	'auth.error.provider_unavailable.title': 'Could not reach Google',
	'auth.error.provider_unavailable.body':
		'Google did not answer. Please try again in a few minutes.',
	'auth.error.token_invalid.title': 'The Google sign-in could not be verified',
	'auth.error.token_invalid.body':
		'The sign-in data we received was not valid. Please try again.',
	'auth.error.email_unverified.title': 'The Google email is not verified',
	'auth.error.email_unverified.body':
		'Verify the email address of your Google account, or sign up with an email and a password.',
	'auth.error.account_refused.title': 'This account cannot sign in',
	'auth.error.account_refused.body':
		'The account is locked. Contact the organisers if you think this is a mistake.',
	'auth.error.identity_in_use.title': 'This Google account is already in use',
	'auth.error.identity_in_use.body':
		'This Google account already signs in to another account, so it cannot be linked.',
	'auth.error.already_linked.title': 'A Google account is already linked',
	'auth.error.already_linked.body': 'An account can link one Google account only.',
	'auth.error.email_in_use.title': 'This email already has an account',
	'auth.error.email_in_use.body':
		'Sign in with your email and password, then link Google from your account page.',
	'auth.error.reauth_required.title': 'Confirm your password first',
	'auth.error.reauth_required.body':
		'To link Google, enter your password again on your account page, then link within 5 minutes.',
	'auth.error.not_configured.title': 'Sign-in is temporarily unavailable',
	'auth.error.not_configured.body': 'Please try again later.'
} as const satisfies Record<keyof typeof authVi, string>;
