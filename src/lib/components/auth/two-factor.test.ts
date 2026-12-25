// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

const twoFactor = vi.hoisted(() => ({
	enable: vi.fn(),
	disable: vi.fn(),
	verifyTotp: vi.fn(),
	verifyBackupCode: vi.fn(),
	generateBackupCodes: vi.fn()
}));
vi.mock('#lib/auth/client.js', () => ({ authClient: { twoFactor } }));

import TwoFactorChallenge from './TwoFactorChallenge.svelte';
import TwoFactorSection from './TwoFactorSection.svelte';

const ok = { data: {}, error: null };
const refuse = (code: string) => ({ data: null, error: { status: 401, code, message: code } });

const type = (input: HTMLElement, value: string) => fireEvent.input(input, { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
	vi.resetAllMocks();
	HTMLDialogElement.prototype.showModal ??= vi.fn();
	HTMLDialogElement.prototype.close ??= vi.fn();
});
afterEach(cleanup);

describe('TwoFactorSection', () => {
	const setup = (props = {}) => {
		const onChange = vi.fn(async () => {});
		render(TwoFactorSection, {
			enabled: false,
			hasPassword: true,
			username: 'owner',
			onChange,
			...props
		});
		return onChange;
	};

	it('shows the recovery codes only once the app gave a right code', async () => {
		twoFactor.enable.mockResolvedValue({
			data: {
				totpURI: 'otpauth://totp/Cinephage:x?secret=JBSWY3DPEHPK3PXP&issuer=Cinephage',
				backupCodes: ['aaaaa-bbbbb', 'ccccc-ddddd']
			},
			error: null
		});
		twoFactor.verifyTotp.mockResolvedValueOnce(refuse('INVALID_CODE')).mockResolvedValueOnce(ok);
		const onChange = setup();

		await click('Turn on two-factor');
		await type(screen.getByLabelText(/Current password/i), 'secret');
		await click('Next');
		expect(twoFactor.enable).toHaveBeenCalledWith({ password: 'secret' });
		expect(await screen.findByRole('img')).toBeTruthy();
		expect(screen.queryByText('aaaaa-bbbbb')).toBeNull();

		await type(screen.getByRole('textbox'), '111 111');
		await click('Next');
		expect(await screen.findByRole('alert')).toBeTruthy();
		expect(onChange).not.toHaveBeenCalled();

		await type(screen.getByRole('textbox'), '222 222');
		await click('Next');
		expect(await screen.findByText('aaaaa-bbbbb')).toBeTruthy();
		expect(twoFactor.verifyTotp).toHaveBeenLastCalledWith({ code: '222222' });
		expect(onChange).toHaveBeenCalledOnce();
	});

	it('is not offered to an account without a password', () => {
		setup({ hasPassword: false });
		expect(screen.queryByRole('button')).toBeNull();
	});
});

describe('TwoFactorChallenge', () => {
	const setup = () => {
		const props = { onVerified: vi.fn(), onRestart: vi.fn() };
		render(TwoFactorChallenge, props);
		return props;
	};

	it('lets in with a right code, and says when it is wrong', async () => {
		twoFactor.verifyTotp.mockResolvedValueOnce(refuse('INVALID_CODE')).mockResolvedValueOnce(ok);
		const { onVerified, onRestart } = setup();

		await type(screen.getByRole('textbox'), '000 000');
		await click('Sign In');
		expect(await screen.findByRole('alert')).toBeTruthy();
		expect(onVerified).not.toHaveBeenCalled();

		await type(screen.getByRole('textbox'), '123 456');
		await fireEvent.click(screen.getByRole('checkbox'));
		await click('Sign In');
		expect(twoFactor.verifyTotp).toHaveBeenLastCalledWith({ code: '123456', trustDevice: true });
		expect(onVerified).toHaveBeenCalledOnce();
		expect(onRestart).not.toHaveBeenCalled();
	});

	it('takes a recovery code, and goes back to the password when the time is over', async () => {
		twoFactor.verifyBackupCode.mockResolvedValue(refuse('INVALID_TWO_FACTOR_COOKIE'));
		const { onVerified, onRestart } = setup();

		await click(/recovery code/i);
		await type(screen.getByRole('textbox'), ' aaaaa-bbbbb ');
		await click('Sign In');
		expect(twoFactor.verifyBackupCode).toHaveBeenCalledWith({
			code: 'aaaaa-bbbbb',
			trustDevice: false
		});
		expect(onRestart).toHaveBeenCalledWith(expect.any(String));
		expect(onVerified).not.toHaveBeenCalled();
	});
});
