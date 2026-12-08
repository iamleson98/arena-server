// Accounts: sign-in, sign-up, email links, password reset, the account part of /me and the
// sign-in error page. Keys are flat and unique across files.
export const authVi = {
	'auth.signIn': 'Đăng nhập',
	'auth.signUp': 'Đăng ký',
	'auth.google': 'Tiếp tục với Google',
	'auth.or': 'hoặc',
	'auth.form.problem': 'Có vấn đề cần xem lại:',
	'auth.loading': 'Đang tải',

	'auth.f.email': 'Email',
	'auth.f.password': 'Mật khẩu',
	'auth.f.newPassword': 'Mật khẩu mới',
	'auth.f.confirm': 'Nhập lại mật khẩu',
	'auth.f.currentPassword': 'Mật khẩu hiện tại',
	'auth.f.newEmail': 'Email mới',
	'auth.f.displayName': 'Tên hiển thị',
	'auth.f.displayNameHint':
		'1 đến 20 ký tự: chữ cái Latinh (có dấu tiếng Việt), số, dấu cách, _ - . Tên này công khai trên bảng xếp hạng và trong ván cờ, và không đổi được sau này. Tên trông giống một tên đã có (như Lê và Le, rn và m, 0 và o) bị coi là trùng.',
	'auth.f.passwordHint': 'Ít nhất 10 ký tự. Một cụm vài từ dễ nhớ là lựa chọn tốt.',
	'auth.f.birthDate': 'Ngày sinh',
	'auth.f.birthDateHint': 'Bạn cần từ 16 tuổi. Ngày sinh không hiển thị công khai.',
	'auth.f.guardianTitle': 'Cha mẹ hoặc người giám hộ',
	'auth.f.guardianIntro':
		'Chỉ dành cho người chơi dưới 18 tuổi. Chúng tôi gửi thư để cha mẹ hoặc người giám hộ hợp pháp xác nhận đồng ý trên trang web; cần có sự đồng ý này trước khi tham gia mùa giải hoặc nhận giải.',
	'auth.f.guardianName': 'Họ tên cha mẹ hoặc người giám hộ',
	'auth.f.guardianEmail': 'Email của cha mẹ hoặc người giám hộ',
	'auth.f.rules': 'Tôi đã đọc và đồng ý với thể lệ',
	'auth.f.rulesLink': 'Đọc thể lệ',

	'auth.v.email': 'Nhập một địa chỉ email hợp lệ.',
	'auth.v.passwordRequired': 'Nhập mật khẩu.',
	'auth.v.passwordShort': 'Mật khẩu cần ít nhất 10 ký tự.',
	'auth.v.passwordLong': 'Mật khẩu dài tối đa 128 ký tự.',
	'auth.v.mismatch': 'Hai mật khẩu không khớp.',
	'auth.v.name':
		'Tên gồm 1 đến 20 ký tự: chữ cái Latinh (có dấu tiếng Việt), số và _ - . cùng dấu cách (không ở đầu, cuối, không hai dấu liền nhau).',
	'auth.v.birthDate': 'Nhập một ngày sinh hợp lệ.',
	'auth.v.tooYoung': 'Bạn cần từ 16 tuổi trở lên để tham gia.',
	'auth.v.guardianName': 'Người chơi dưới 18 tuổi: nhập họ tên cha mẹ hoặc người giám hộ.',
	'auth.v.guardianEmail': 'Người chơi dưới 18 tuổi: nhập email của cha mẹ hoặc người giám hộ.',
	'auth.v.rules': 'Bạn cần đồng ý với thể lệ.',

	'auth.err.invalid_credentials': 'Email hoặc mật khẩu không đúng.',
	'auth.err.locked': 'Quá nhiều lần thử sai. Thử lại sau {seconds} giây.',
	'auth.err.disabled':
		'Tài khoản này đã bị khoá. Liên hệ ban tổ chức nếu bạn cho rằng có nhầm lẫn.',
	'auth.err.rate_limited': 'Bạn thao tác quá nhanh. Chờ một lát rồi thử lại.',
	'auth.err.token_invalid': 'Liên kết đã hết hạn hoặc đã được dùng. Hãy yêu cầu liên kết mới.',
	'auth.err.name_taken': 'Tên này đã có người dùng. Chọn tên khác.',
	'auth.err.common': 'Mật khẩu này quá phổ biến. Chọn mật khẩu khác.',
	'auth.err.contains_identity': 'Mật khẩu không được chứa email hoặc tên hiển thị của bạn.',
	'auth.err.wrong_password': 'Mật khẩu hiện tại không đúng.',
	'auth.err.same_email': 'Đây đã là email đăng nhập của bạn.',
	'auth.err.email_taken': 'Địa chỉ này đã gắn với một tài khoản khác.',
	'auth.err.guardian_self':
		'Nhập email của chính cha mẹ hoặc người giám hộ, không phải email của bạn.',
	'auth.err.guardian_own_address':
		'Địa chỉ này là của chính người chơi nên không thể thay người giám hộ đồng ý. Hãy nhờ người chơi liên hệ với chúng tôi.',
	'auth.err.last_method':
		'Google là cách đăng nhập duy nhất của tài khoản này, nên không thể gỡ liên kết.',
	'auth.err.not_linked': 'Chưa có tài khoản Google nào được liên kết.',
	'auth.err.no_password': 'Tài khoản này đăng nhập bằng Google và không có mật khẩu.',
	'auth.err.session_gone': 'Phiên đăng nhập đã kết thúc. Hãy đăng nhập lại.',
	'auth.err.unavailable': 'Dịch vụ tạm thời chưa khả dụng. Thử lại sau.',

	'auth.signin.title': 'Đăng nhập',
	'auth.signin.intro': 'Đăng nhập để tham gia mùa giải, thi đấu và theo dõi kết quả của bạn.',
	'auth.signin.forgot': 'Quên mật khẩu?',
	'auth.signin.noAccount': 'Chưa có tài khoản?',
	'auth.signin.signedIn': 'Bạn đang đăng nhập với tên {name}.',
	'auth.signin.toMe': 'Đến trang tài khoản',

	'auth.signup.title': 'Tạo tài khoản',
	'auth.signup.intro':
		'Nhập email của bạn. Chúng tôi gửi một liên kết để chọn tên hiển thị và mật khẩu.',
	'auth.signup.submit': 'Gửi liên kết',
	'auth.signup.sentTitle': 'Kiểm tra hộp thư',
	'auth.signup.sentBody':
		'Nếu {email} dùng được để đăng ký, một liên kết (hiệu lực 24 giờ) đang trên đường tới. Hãy xem cả thư mục spam.',
	'auth.signup.haveAccount': 'Đã có tài khoản?',
	'auth.signup.finishTitle': 'Hoàn tất tài khoản',
	'auth.signup.finishIntro':
		'Chọn tên hiển thị và mật khẩu. Tên hiển thị là tên công khai của bạn trong giải.',
	'auth.signup.finishSubmit': 'Tạo tài khoản',
	'auth.signup.restart': 'Đăng ký lại',
	'auth.signup.googleTitle': 'Hoàn tất đăng ký bằng Google',
	'auth.signup.googleIntro':
		'Tài khoản Google của bạn đã được xác minh. Chọn một tên hiển thị (không dùng tên Google) để hoàn tất.',
	'auth.signup.googleExpired':
		'Phiên đăng ký bằng Google đã hết hạn (30 phút) hoặc đã được dùng. Hãy bắt đầu lại.',

	'auth.verify.title': 'Xác nhận email',
	'auth.verify.intro': 'Xác nhận để dùng địa chỉ này đăng nhập từ nay.',
	'auth.verify.submit': 'Xác nhận email',
	'auth.verify.done': 'Email đăng nhập đã được cập nhật.',
	'auth.verify.missing':
		'Liên kết không đầy đủ. Hãy mở lại liên kết trong thư, hoặc yêu cầu thư mới từ trang tài khoản.',

	'auth.guardian.title': 'Sự đồng ý của cha mẹ hoặc người giám hộ',
	'auth.guardian.intro':
		'Một người chơi dưới 18 tuổi đã cho biết bạn là cha, mẹ hoặc người giám hộ hợp pháp của họ. Hãy đọc nội dung dưới đây và chỉ xác nhận nếu đúng như vậy.',
	'auth.guardian.consentText':
		'Tôi là cha, mẹ hoặc người giám hộ hợp pháp của người chơi này. Tôi đồng ý cho người chơi tham gia Giải cờ vua Học Vui theo thể lệ chính thức, và mọi giải thưởng người chơi giành được sẽ được trả cho tôi.',
	'auth.guardian.submit': 'Tôi đồng ý',
	'auth.guardian.done': 'Cảm ơn bạn. Sự đồng ý của bạn đã được ghi nhận.',
	'auth.guardian.missing':
		'Liên kết không đầy đủ hoặc đã hết hạn. Hãy mở lại liên kết trong thư, hoặc nhờ người chơi gửi lại thư từ trang tài khoản.',

	'auth.reset.title': 'Đặt lại mật khẩu',
	'auth.reset.intro':
		'Nhập email đăng nhập. Chúng tôi gửi một liên kết để đặt mật khẩu mới (hiệu lực 30 phút).',
	'auth.reset.submit': 'Gửi liên kết',
	'auth.reset.sentBody':
		'Nếu {email} là email đăng nhập của một tài khoản, liên kết đang trên đường tới. Hãy xem cả thư mục spam.',
	'auth.reset.newTitle': 'Chọn mật khẩu mới',
	'auth.reset.newIntro': 'Sau khi đổi, mọi thiết bị đang đăng nhập sẽ bị đăng xuất.',
	'auth.reset.newSubmit': 'Đổi mật khẩu',
	'auth.reset.done': 'Đã đổi mật khẩu. Mọi thiết bị đã được đăng xuất; hãy đăng nhập lại.',

	'auth.me.title': 'Tài khoản',
	'auth.me.name': 'Tên hiển thị',
	'auth.me.nameNote': 'Tên hiển thị được chọn khi đăng ký và không đổi được.',
	'auth.me.email': 'Email đăng nhập',
	'auth.me.verified': 'Đã xác minh',
	'auth.me.changeEmail': 'Đổi email đăng nhập',
	'auth.me.changeEmailSubmit': 'Gửi liên kết xác nhận',
	'auth.me.changeEmailSent':
		'Nếu {email} dùng được, một liên kết xác nhận đang trên đường tới. Email cũ vẫn dùng để đăng nhập cho tới khi bạn xác nhận.',
	'auth.me.password': 'Mật khẩu',
	'auth.me.changePassword': 'Đổi mật khẩu',
	'auth.me.passwordChanged': 'Đã đổi mật khẩu. Các thiết bị khác đã được đăng xuất.',
	'auth.me.google': 'Google',
	'auth.me.googleLinked': 'Đã liên kết với {email}.',
	'auth.me.googleNone': 'Chưa liên kết. Liên kết để đăng nhập bằng Google.',
	'auth.me.googleLink': 'Liên kết Google',
	'auth.me.reauthNote': 'Để liên kết Google, hãy nhập lại mật khẩu trước.',
	'auth.me.reauthSubmit': 'Xác nhận mật khẩu',
	'auth.me.reauthDone': 'Đã xác nhận mật khẩu. Hãy liên kết Google trong vòng 5 phút.',
	'auth.me.googleUnlink': 'Gỡ liên kết Google',
	'auth.me.googleUnlinkNote': 'Nhập mật khẩu để gỡ liên kết. Các thiết bị khác sẽ bị đăng xuất.',
	'auth.me.googleUnlinked': 'Đã gỡ liên kết Google. Các thiết bị khác đã được đăng xuất.',
	'auth.me.googleOnlyMethod':
		'Google là cách đăng nhập duy nhất của tài khoản này, nên không thể gỡ liên kết.',
	'auth.me.guardian': 'Cha mẹ hoặc người giám hộ',
	'auth.me.guardianBadgePending': 'Đang chờ đồng ý',
	'auth.me.guardianPending':
		'Đang chờ {name} xác nhận đồng ý qua thư gửi tới {email}. Bạn cần sự đồng ý này trước khi tham gia mùa giải.',
	'auth.me.guardianDone': '{name} đã xác nhận đồng ý.',
	'auth.me.guardianResend': 'Gửi lại thư',
	'auth.me.guardianSent':
		'Nếu vẫn chưa có sự đồng ý, một liên kết mới đang được gửi tới {email}.',
	'auth.me.googleOnly': 'Bạn đăng nhập bằng Google, tài khoản không có mật khẩu.',
	'auth.me.sessions': 'Thiết bị đăng nhập',
	'auth.me.sessionsNote':
		'Đăng xuất mọi thiết bị nếu bạn đã đăng nhập trên máy không phải của mình.',
	'auth.me.error': 'Không tải được thông tin tài khoản.',

	'auth.error.retry': 'Thử lại',
	'auth.error.home': 'Trang chủ',
	'auth.error.invalid_request.title': 'Yêu cầu đăng nhập không hợp lệ',
	'auth.error.invalid_request.body': 'Hãy bắt đầu lại việc đăng nhập.',
	'auth.error.state_invalid.title': 'Phiên đăng nhập đã hết hạn',
	'auth.error.state_invalid.body':
		'Một lần đăng nhập bằng Google chỉ dùng được một lần trong 10 phút, trên cùng một trình duyệt. Hãy thử lại.',
	'auth.error.access_denied.title': 'Bạn đã huỷ đăng nhập bằng Google',
	'auth.error.access_denied.body':
		'Không có gì thay đổi. Bạn có thể đăng nhập lại bất cứ lúc nào.',
	'auth.error.provider_unavailable.title': 'Không kết nối được với Google',
	'auth.error.provider_unavailable.body': 'Google chưa trả lời. Hãy thử lại sau vài phút.',
	'auth.error.token_invalid.title': 'Không xác minh được đăng nhập Google',
	'auth.error.token_invalid.body': 'Thông tin đăng nhập nhận được không hợp lệ. Hãy thử lại.',
	'auth.error.email_unverified.title': 'Email Google chưa được xác minh',
	'auth.error.email_unverified.body':
		'Hãy xác minh địa chỉ email của tài khoản Google, hoặc đăng ký bằng email và mật khẩu.',
	'auth.error.account_refused.title': 'Tài khoản này không thể đăng nhập',
	'auth.error.account_refused.body':
		'Tài khoản đã bị khoá. Liên hệ ban tổ chức nếu bạn cho rằng có nhầm lẫn.',
	'auth.error.identity_in_use.title': 'Tài khoản Google này đã được dùng',
	'auth.error.identity_in_use.body':
		'Tài khoản Google này đã đăng nhập vào một tài khoản khác, nên không thể liên kết.',
	'auth.error.already_linked.title': 'Đã có tài khoản Google được liên kết',
	'auth.error.already_linked.body': 'Mỗi tài khoản chỉ liên kết được một tài khoản Google.',
	'auth.error.email_in_use.title': 'Email này đã có tài khoản',
	'auth.error.email_in_use.body':
		'Hãy đăng nhập bằng email và mật khẩu, rồi liên kết Google tại trang tài khoản.',
	'auth.error.reauth_required.title': 'Hãy xác nhận mật khẩu trước',
	'auth.error.reauth_required.body':
		'Để liên kết Google, hãy nhập lại mật khẩu tại trang tài khoản, rồi liên kết trong vòng 5 phút.',
	'auth.error.not_configured.title': 'Đăng nhập tạm thời chưa khả dụng',
	'auth.error.not_configured.body': 'Hãy thử lại sau.'
} as const;
