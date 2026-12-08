import { localePath, type Locale } from '../../i18n/locales.ts';
import type { IdentityProvider } from '../db/schema.ts';
import type { MailMessage } from './transport.ts';

/**
 * Account mail, plain text, Vietnamese and English. Every link is built here from the site
 * origin: the token rides in the URL fragment (`#…`), which browsers never send to a server, so
 * it reaches no access log, proxy log or `Referer` header.
 */
export type MailKind =
	| 'signup'
	| 'signup_exists'
	| 'reset_password'
	| 'password_changed'
	| 'change_email'
	| 'email_change_requested'
	| 'email_changed'
	| 'google_linked'
	| 'google_unlinked'
	| 'guardian_consent';

/** One way an account signs in, as a notice lists it. */
export type SignInMethod = { provider: IdentityProvider; email: string | null };

type Vars = {
	link: string;
	signin: string;
	reset: string;
	me: string;
	email: string;
	/** The player's display name (the guardian's mail). */
	name: string;
	/** The account's sign-in methods, one line each (empty when not given). */
	methods: string[];
};
type Template = { subject: string; body: (v: Vars) => string[] };

const METHOD_NAMES: Record<Locale, Record<IdentityProvider, string>> = {
	vi: { password: 'Email và mật khẩu', google: 'Google' },
	en: { password: 'Email and password', google: 'Google' }
};

const methodLine = (locale: Locale, method: SignInMethod): string =>
	`- ${METHOD_NAMES[locale][method.provider]}${method.email ? ` (${method.email})` : ''}`;

const TEMPLATES: Record<Locale, Record<MailKind, Template>> = {
	vi: {
		signup: {
			subject: 'Hoàn tất tạo tài khoản Giải cờ vua Học Vui',
			body: (v) => [
				'Chào bạn,',
				'',
				'Mở liên kết dưới đây để chọn tên hiển thị, đặt mật khẩu và hoàn tất tài khoản. Liên kết dùng được một lần, trong 24 giờ.',
				'',
				v.link,
				'',
				'Nếu bạn không yêu cầu, hãy bỏ qua thư này: chưa có tài khoản nào được tạo.'
			]
		},
		signup_exists: {
			subject: 'Địa chỉ email này đã có tài khoản',
			body: (v) => [
				'Chào bạn,',
				'',
				'Có người (có thể là bạn) vừa dùng địa chỉ này để tạo tài khoản, nhưng địa chỉ đã gắn với một tài khoản.',
				'',
				`Đăng nhập: ${v.signin}`,
				`Quên mật khẩu: ${v.reset}`,
				'',
				'Nếu không phải bạn, bạn không cần làm gì.'
			]
		},
		reset_password: {
			subject: 'Đặt lại mật khẩu',
			body: (v) => [
				'Chào bạn,',
				'',
				'Mở liên kết dưới đây để đặt mật khẩu mới. Liên kết dùng được một lần, trong 30 phút. Sau khi đổi, mọi thiết bị đang đăng nhập sẽ bị đăng xuất.',
				'',
				v.link,
				'',
				'Nếu bạn không yêu cầu, hãy bỏ qua thư này: mật khẩu của bạn không đổi.'
			]
		},
		password_changed: {
			subject: 'Mật khẩu của bạn vừa được thay đổi',
			body: (v) => [
				'Chào bạn,',
				'',
				'Mật khẩu tài khoản của bạn vừa được thay đổi.',
				...(v.methods.length > 0
					? [
							'',
							'Tài khoản đăng nhập được bằng:',
							...v.methods,
							`Nếu có cách nào bạn không nhận ra, hãy gỡ nó tại ${v.me}.`
						]
					: []),
				'',
				`Nếu không phải bạn, hãy đặt lại mật khẩu ngay: ${v.reset}`
			]
		},
		change_email: {
			subject: 'Xác nhận địa chỉ email mới',
			body: (v) => [
				'Chào bạn,',
				'',
				'Mở liên kết dưới đây để dùng địa chỉ này đăng nhập. Liên kết dùng được một lần, trong 24 giờ.',
				'',
				v.link,
				'',
				'Nếu bạn không yêu cầu, hãy bỏ qua thư này.'
			]
		},
		email_change_requested: {
			subject: 'Yêu cầu đổi email đăng nhập',
			body: (v) => [
				'Chào bạn,',
				'',
				`Tài khoản của bạn vừa yêu cầu đổi email đăng nhập sang ${v.email}. Thay đổi chỉ có hiệu lực khi địa chỉ mới được xác nhận.`,
				'',
				`Nếu không phải bạn, hãy đặt lại mật khẩu ngay: ${v.reset}`
			]
		},
		email_changed: {
			subject: 'Email đăng nhập đã được thay đổi',
			body: (v) => [
				'Chào bạn,',
				'',
				`Email đăng nhập của tài khoản đã đổi sang ${v.email}. Địa chỉ này không còn dùng để đăng nhập.`,
				'',
				'Nếu không phải bạn, hãy trả lời thư này để được hỗ trợ.'
			]
		},
		google_linked: {
			subject: 'Đã liên kết tài khoản Google',
			body: (v) => [
				'Chào bạn,',
				'',
				'Một tài khoản Google vừa được liên kết để đăng nhập vào tài khoản của bạn.',
				'',
				`Nếu không phải bạn, hãy đặt lại mật khẩu ngay: ${v.reset}`
			]
		},
		google_unlinked: {
			subject: 'Đã gỡ liên kết tài khoản Google',
			body: (v) => [
				'Chào bạn,',
				'',
				'Tài khoản Google không còn đăng nhập được vào tài khoản của bạn. Các thiết bị khác đã được đăng xuất.',
				'',
				`Nếu không phải bạn, hãy đặt lại mật khẩu ngay: ${v.reset}`
			]
		},
		guardian_consent: {
			subject: 'Xin xác nhận đồng ý cho người chơi dưới 18 tuổi',
			body: (v) => [
				'Kính gửi cha mẹ hoặc người giám hộ,',
				'',
				`Người chơi "${v.name}" vừa tạo tài khoản tại Giải cờ vua Học Vui và cho biết bạn là cha, mẹ hoặc người giám hộ hợp pháp. Người chơi dưới 18 tuổi cần sự đồng ý của bạn, trên trang web, trước khi tham gia.`,
				'',
				'Mở liên kết dưới đây để đọc nội dung và xác nhận. Liên kết dùng được một lần, trong 72 giờ.',
				'',
				v.link,
				'',
				'Nếu bạn không biết người chơi này, hãy bỏ qua thư này: không có gì được xác nhận.'
			]
		}
	},
	en: {
		signup: {
			subject: 'Finish creating your Học Vui Chess Season account',
			body: (v) => [
				'Hello,',
				'',
				'Open the link below to choose a display name, set a password and finish your account. The link works once, for 24 hours.',
				'',
				v.link,
				'',
				'If you did not ask for this, ignore this message: no account has been created.'
			]
		},
		signup_exists: {
			subject: 'This email address already has an account',
			body: (v) => [
				'Hello,',
				'',
				'Someone (possibly you) just tried to create an account with this address, but it already belongs to an account.',
				'',
				`Sign in: ${v.signin}`,
				`Forgot your password: ${v.reset}`,
				'',
				'If this was not you, there is nothing to do.'
			]
		},
		reset_password: {
			subject: 'Reset your password',
			body: (v) => [
				'Hello,',
				'',
				'Open the link below to set a new password. The link works once, for 30 minutes. Every device signed in to your account is signed out afterwards.',
				'',
				v.link,
				'',
				'If you did not ask for this, ignore this message: your password stays the same.'
			]
		},
		password_changed: {
			subject: 'Your password was changed',
			body: (v) => [
				'Hello,',
				'',
				'The password of your account was just changed.',
				...(v.methods.length > 0
					? [
							'',
							'Your account signs in with:',
							...v.methods,
							`If you do not recognise one of them, remove it at ${v.me}.`
						]
					: []),
				'',
				`If this was not you, reset your password now: ${v.reset}`
			]
		},
		change_email: {
			subject: 'Confirm your new email address',
			body: (v) => [
				'Hello,',
				'',
				'Open the link below to sign in with this address from now on. The link works once, for 24 hours.',
				'',
				v.link,
				'',
				'If you did not ask for this, ignore this message.'
			]
		},
		email_change_requested: {
			subject: 'A change of your sign-in email was requested',
			body: (v) => [
				'Hello,',
				'',
				`Your account asked to change its sign-in email to ${v.email}. Nothing changes until the new address is confirmed.`,
				'',
				`If this was not you, reset your password now: ${v.reset}`
			]
		},
		email_changed: {
			subject: 'Your sign-in email was changed',
			body: (v) => [
				'Hello,',
				'',
				`The sign-in email of your account is now ${v.email}. This address no longer signs in.`,
				'',
				'If this was not you, reply to this message for help.'
			]
		},
		google_linked: {
			subject: 'A Google account was linked',
			body: (v) => [
				'Hello,',
				'',
				'A Google account can now sign in to your account.',
				'',
				`If this was not you, reset your password now: ${v.reset}`
			]
		},
		google_unlinked: {
			subject: 'A Google account was unlinked',
			body: (v) => [
				'Hello,',
				'',
				'A Google account can no longer sign in to your account. Your other devices were signed out.',
				'',
				`If this was not you, reset your password now: ${v.reset}`
			]
		},
		guardian_consent: {
			subject: 'Your consent is asked for a player under 18',
			body: (v) => [
				'Dear parent or guardian,',
				'',
				`The player "${v.name}" just created an account for the Học Vui Chess Season and named you as their parent or legal guardian. A player under 18 needs your consent, given on the website, before taking part.`,
				'',
				'Open the link below to read what you agree to and confirm it. The link works once, for 72 hours.',
				'',
				v.link,
				'',
				'If you do not know this player, ignore this message: nothing is confirmed.'
			]
		}
	}
};

/** The page that consumes each link kind; the token goes in the fragment. */
export const LINK_PAGES = {
	signup: '/signup',
	reset_password: '/reset',
	change_email: '/verify',
	guardian_consent: '/guardian'
} as const;

export type MailInput = {
	to: string;
	locale: Locale;
	origin: string;
	token?: string;
	email?: string;
	name?: string;
	methods?: readonly SignInMethod[];
};

/** Builds a message. `token` is required for the link kinds (`LINK_PAGES`). */
export function renderMail(kind: MailKind, input: MailInput): MailMessage {
	const page = (path: string) => `${input.origin}${localePath(path, input.locale)}`;
	const linkPage = kind in LINK_PAGES ? LINK_PAGES[kind as keyof typeof LINK_PAGES] : null;
	if (linkPage !== null && !input.token) throw new Error(`mail ${kind} needs a token`);
	const template = TEMPLATES[input.locale][kind];
	const vars: Vars = {
		link: linkPage === null ? '' : `${page(linkPage)}#${input.token}`,
		signin: page('/signin'),
		reset: page('/reset'),
		me: page('/me'),
		email: input.email ?? '',
		name: input.name ?? '',
		methods: (input.methods ?? []).map((method) => methodLine(input.locale, method))
	};
	return { to: input.to, subject: template.subject, text: template.body(vars).join('\n') };
}
