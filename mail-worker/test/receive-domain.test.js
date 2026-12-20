import { expect, test, vi } from 'vitest';
import { email } from '../src/email/email';
import accountService from '../src/service/account-service';

vi.mock('../src/service/setting-service', () => ({ default: { query: () => ({
	domainList: ['@example.org'], receive: 0, noRecipient: 1, blackSubject: '', blackContent: '', blackFrom: ''
}) } }));
vi.mock('../src/service/account-service', () => ({ default: { selectByEmailIncludeDel: vi.fn() } }));
vi.mock('../src/service/email-service', () => ({ default: {} }));
vi.mock('../src/service/user-service', () => ({ default: {} }));
vi.mock('../src/service/role-service', () => ({ default: {} }));
vi.mock('../src/service/att-service', () => ({ default: {} }));
vi.mock('../src/service/telegram-service', () => ({ default: {} }));
vi.mock('../src/service/webhook-service', () => ({ default: {} }));
vi.mock('../src/service/ai-service', () => ({ default: {} }));
vi.mock('../src/service/verify-record-service', () => ({ default: {} }));

test('a retired address is rejected before reading contents or looking up a mailbox', async () => {
	const message = { to: 'name+tag@retired.example.org', setReject: vi.fn(), raw: { getReader: vi.fn() } };
	await email(message, {}, {});
	expect(message.setReject).toHaveBeenCalledWith('Recipient domain not served');
	expect(message.raw.getReader).not.toHaveBeenCalled();
	expect(accountService.selectByEmailIncludeDel).not.toHaveBeenCalled();
});
test('the active domain check is case-insensitive', async () => {
	const message = {
		to: 'test@EXAMPLE.ORG', setReject: vi.fn(),
		raw: { getReader: vi.fn(() => ({ read: async () => ({ done: true }) })) }
	};
	await email(message, {}, {});
	expect(message.raw.getReader).toHaveBeenCalledOnce();
	expect(message.setReject).toHaveBeenCalledWith('Recipient not found');
});
