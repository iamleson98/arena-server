import type { AuthFailure } from '#lib/server/auth/oauth.js';

type Message = { title: string; body: string };

/**
 * The sign-in error copy. The page lives outside the `[[lang]]` routes (it is served from
 * `/auth/*`, which is never cached), so it shows both languages; the strings move into
 * `i18n/locales` when the account UI lands.
 */
export const AUTH_ERROR_MESSAGES: Record<AuthFailure, { vi: Message; en: Message }> = {
	invalid_request: {
		vi: { title: 'Yêu cầu đăng nhập không hợp lệ', body: 'Hãy bắt đầu lại việc đăng nhập.' },
		en: { title: 'Invalid sign-in request', body: 'Please start the sign-in again.' }
	},
	state_invalid: {
		vi: {
			title: 'Phiên đăng nhập đã hết hạn',
			body: 'Liên kết đăng nhập chỉ dùng được một lần trong 10 phút, trên cùng một trình duyệt. Hãy thử lại.'
		},
		en: {
			title: 'The sign-in expired',
			body: 'A sign-in link works once, within 10 minutes, in the same browser. Please try again.'
		}
	},
	access_denied: {
		vi: {
			title: 'Bạn đã từ chối cấp quyền',
			body: 'Không có gì thay đổi. Bạn có thể đăng nhập lại bất cứ lúc nào.'
		},
		en: {
			title: 'Sign-in was cancelled',
			body: 'Nothing changed. You can sign in again at any time.'
		}
	},
	lichess_unavailable: {
		vi: {
			title: 'Không kết nối được Lichess',
			body: 'Lichess chưa phản hồi. Hãy thử lại sau ít phút.'
		},
		en: {
			title: 'Could not reach Lichess',
			body: 'Lichess did not answer. Please try again in a few minutes.'
		}
	},
	account_refused: {
		vi: {
			title: 'Tài khoản Lichess này không thể đăng nhập',
			body: 'Tài khoản đã bị đóng hoặc bị Lichess gắn cờ vi phạm điều khoản, nên không thể dùng để tham gia.'
		},
		en: {
			title: 'This Lichess account cannot sign in',
			body: 'The account is closed or flagged by Lichess for a terms violation, so it cannot be used here.'
		}
	},
	not_configured: {
		vi: { title: 'Đăng nhập tạm thời chưa khả dụng', body: 'Hãy thử lại sau.' },
		en: { title: 'Sign-in is temporarily unavailable', body: 'Please try again later.' }
	}
};

export const AUTH_ERROR_ACTIONS = {
	retry: 'Thử lại · Try again',
	home: 'Trang chủ · Home'
} as const;
