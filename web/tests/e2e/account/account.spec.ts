import {
	checkTargets,
	createPlayer,
	expect,
	scanBothThemes,
	setParticipation,
	shot,
	signIn,
	test
} from './support';

// Join flow, account, rules and appeal pages against the production build with the demo season.

test.describe('signed out', () => {
	test('/me asks for a sign-in that comes back to the page', async ({ page }, info) => {
		await page.goto('/en/me');
		await expect(page.getByTestId('me-signed-out')).toBeVisible();
		const link = page
			.getByTestId('me-signed-out')
			.getByRole('link', { name: 'Sign in', exact: true });
		await expect(link).toHaveAttribute('href', '/en/signin?returnTo=%2Fen%2Fme');
		await expect(page.getByTestId('account-settings')).toHaveCount(0);
		await scanBothThemes(page);
		await shot(page, 'me-signed-out', info.project.name);
	});

	test('/appeal explains it needs a sign-in', async ({ page }, info) => {
		await page.goto('/en/appeal');
		await expect(page.getByTestId('appeal-signed-out')).toBeVisible();
		await scanBothThemes(page);
		await shot(page, 'appeal-signed-out', info.project.name);
	});

	test('/rules shows the version in force, JSON-LD, the changelog and a print layout', async ({
		page
	}, info) => {
		await page.goto('/en/rules');
		await expect(page.getByRole('heading', { level: 1, name: 'Official Rules' })).toBeVisible();
		await expect(page.getByTestId('rules-version')).toContainText('1.0');
		const ld = JSON.parse(
			(await page.locator('script[type="application/ld+json"]').textContent()) ?? '{}'
		) as { '@type': string; inLanguage: string };
		expect(ld).toMatchObject({ '@type': 'Article', inLanguage: 'en' });
		// a click that lands before hydration does nothing: retry until the panel opens
		await expect(async () => {
			await page.getByRole('button', { name: /1\.0/ }).click();
			await expect(page.getByText('Phiên bản đầu tiên')).toBeVisible({ timeout: 1000 });
		}).toPass();
		await scanBothThemes(page);
		await shot(page, 'rules', info.project.name);
		await page.emulateMedia({ media: 'print' });
		await expect(page.locator('header').first()).toBeHidden();
		await expect(page.getByRole('heading', { level: 1, name: 'Official Rules' })).toBeVisible();
	});

	test('/rules is bilingual and tells an unknown version from the current one', async ({
		page
	}) => {
		await page.goto('/rules');
		await expect(
			page.getByRole('heading', { level: 1, name: 'Thể lệ chính thức' })
		).toBeVisible();
		await expect(page.getByText('Thể lệ mùa giải')).toBeVisible();
		await page.goto('/en/rules?v=v99');
		await expect(page.getByText('The version you asked for was not found')).toBeVisible();
	});

	test('/join signed out starts at the sign-in step', async ({ page }, info) => {
		await page.goto('/en/join');
		const sheet = page.getByTestId('join-sheet');
		await expect(sheet).toBeVisible();
		await expect(sheet.getByRole('listitem').filter({ hasText: '1. Sign in' })).toHaveAttribute(
			'aria-current',
			'step'
		);
		await expect(sheet.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute(
			'href',
			'/en/signin?returnTo=%2Fen%2Fjoin'
		);
		await expect(sheet.getByRole('link', { name: 'Create a free account' })).toHaveAttribute(
			'href',
			'/en/signup'
		);
		await scanBothThemes(page, '[data-testid=join-sheet]');
		await checkTargets(page, '[data-testid=join-sheet]');
		await shot(page, 'join-signed-out', info.project.name);
		await page.keyboard.press('Escape');
		await expect(page).toHaveURL(/\/en\/?$/);
	});

	test('an invitation link keeps the code out of the address and sends no referrer', async ({
		page
	}) => {
		const code = 'AbCdEf12_-GhIjKl';
		await page.goto(`/en/join/${code}`);
		await expect(page).toHaveURL(/\/en\/join$/);
		expect(page.url()).not.toContain(code);
		expect(await page.evaluate(() => sessionStorage.getItem('arena.invite'))).toBe(code);
		await page.goto('/en/join/bad');
		await expect(page.getByRole('alert')).toContainText('not in the right format');
		await expect(page.locator('meta[name="referrer"]')).toHaveAttribute(
			'content',
			'no-referrer'
		);
	});
});

test.describe('join flow as a new player', () => {
	test('walks the steps to a finished join and the account page', async ({ page }, info) => {
		test.setTimeout(90_000);
		const name = info.project.name;
		const player = createPlayer(`e2e_${name}`);
		await page.goto('/en');
		await signIn(page, player);
		await page.goto('/en/join');
		const sheet = page.getByTestId('join-sheet');

		// step 2: the checklist ticks in
		await expect(sheet.getByRole('heading', { name: 'Checking the conditions' })).toBeVisible();
		await expect(sheet.getByText('Your account is in good standing.')).toBeVisible();
		await page.waitForTimeout(900);
		await shot(page, 'join-2-checklist', name);
		const box = (await sheet.boundingBox())!;
		const viewport = page.viewportSize()!;
		if (viewport.width < 640) {
			expect(Math.round(box.x + box.width)).toBe(viewport.width);
			expect(Math.round(box.y + box.height)).toBe(viewport.height);
		} else {
			expect(box.x).toBeGreaterThan(50);
			expect(box.y).toBeGreaterThan(20);
		}
		for (const button of await sheet.getByRole('button').all()) {
			expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
		}
		await scanBothThemes(page, '[data-testid=join-sheet]');
		await checkTargets(page, '[data-testid=join-sheet]');
		await sheet.getByRole('button', { name: 'Continue' }).click();

		// step 3: the rules; the box is locked until they were read
		await expect(sheet.getByRole('heading', { name: 'Accept the rules' })).toBeVisible();
		await expect(sheet.getByText('Rules 1.0, in force from')).toBeVisible();
		const accept = sheet.getByRole('checkbox');
		await expect(sheet.getByText('You have read the whole text.')).toBeVisible();
		await scanBothThemes(page, '[data-testid=join-sheet]');
		await shot(page, 'join-3-rules', name);
		await accept.click();
		await sheet.getByRole('button', { name: 'Accept and join' }).click();

		// the demo season is open: accepting the rules is the last step
		await expect(
			sheet.getByRole('heading', { name: 'You have joined the season' })
		).toBeVisible();
		await expect(sheet.getByRole('link', { name: 'Play now' })).toHaveAttribute(
			'href',
			'/en/play'
		);
		await scanBothThemes(page, '[data-testid=join-sheet]');
		await shot(page, 'join-5-done', name);

		// the account page now knows
		await sheet.getByRole('link', { name: 'See my account' }).click();
		await expect(page.getByTestId('me-signed-in')).toBeVisible();
		await expect(page.getByText('Playing', { exact: true })).toBeVisible();
		await expect(page.getByTestId('me-next')).toContainText('You are ready');
		await expect(page.getByText('You have no official rank yet')).toBeVisible();
		await expect(page.getByText('No trophies yet')).toBeVisible();
		await scanBothThemes(page);
		await shot(page, 'me-joined', name);

		// not in review: the appeal page explains and offers nothing to send
		await page.goto('/en/appeal');
		await expect(page.getByTestId('appeal-closed')).toContainText('not in review yet');
	});

	test('a disabled account is signed out and starts again at the sign-in step', async ({
		page
	}, info) => {
		const player = createPlayer(`e2e_off_${info.project.name}`, { disabled: true });
		await page.goto('/en');
		await signIn(page, player);
		await page.goto('/en/join');
		const sheet = page.getByTestId('join-sheet');
		await expect(sheet.getByRole('listitem').filter({ hasText: '1. Sign in' })).toHaveAttribute(
			'aria-current',
			'step'
		);
		await expect(sheet.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
		await scanBothThemes(page, '[data-testid=join-sheet]');
		await shot(page, 'join-disabled', info.project.name);
	});

	test('a signed-in player who has not joined sees the invitation to join', async ({
		page
	}, info) => {
		const player = createPlayer(`e2e_fresh_${info.project.name}`);
		await page.goto('/en');
		await signIn(page, player);
		await page.goto('/en/me');
		await expect(page.getByText('You have not joined this season.')).toBeVisible();
		await expect(page.getByRole('link', { name: 'Join the season' })).toBeVisible();
		await page.getByRole('button', { name: 'Sign out', exact: true }).click();
		await expect(page).toHaveURL(/\/en\/?$/);
		await page.goto('/en/me');
		await expect(page.getByTestId('me-signed-out')).toBeVisible();
	});
});

test.describe('account states and served HTML', () => {
	test('the rules page serves its JSON-LD as a data block in the HTML', async ({ request }) => {
		const html = await (await request.get('/en/rules')).text();
		const match = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html);
		expect(match).not.toBeNull();
		const ld = JSON.parse(match![1]!) as { '@type': string; headline: string };
		expect(ld).toMatchObject({ '@type': 'Article' });
		expect(ld.headline).toContain('Official Rules');
	});

	test('a removed player gets calm copy and the appeal path', async ({ page }, info) => {
		const player = createPlayer(`e2e_out_${info.project.name}`);
		setParticipation(player.id, 'dq');
		await page.goto('/en');
		await signIn(page, player);
		await page.goto('/en/me');
		await expect(page.getByTestId('me-next')).toContainText('disqualified');
		await expect(page.getByTestId('me-appeal-path')).toBeVisible();
		await scanBothThemes(page);
		await shot(page, 'me-dq', info.project.name);
	});

	test('leaving the season says it is done, and the page follows', async ({ page }, info) => {
		const player = createPlayer(`e2e_leave_${info.project.name}`);
		setParticipation(player.id, 'active');
		await page.goto('/en');
		await signIn(page, player);
		await page.goto('/en/me');
		await expect(page.getByTestId('me-signed-in')).toBeVisible();
		await page.getByText('Leave the season', { exact: true }).first().click();
		await page.getByRole('checkbox', { name: 'I want to leave the season' }).click();
		await page.getByRole('button', { name: 'Leave the season' }).click();
		await expect(page.getByTestId('me-left')).toContainText('You left the season.');
		await expect(page.getByTestId('me-next')).toContainText('no longer in this season');
	});
});
