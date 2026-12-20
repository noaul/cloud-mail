import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import emailService from '../src/service/email-service';
import settingService from '../src/service/setting-service';
import { selectRelay } from '../src/service/outbound-relay.mjs';

vi.mock('../src/service/setting-service', () => ({ default: { query: () => ({
	send: 0, domainList: ['@example.org'], resendTokens: { 'example.org': 'unused' }
}) } }));
vi.mock('../src/service/user-service', () => ({ default: { selectById: () => ({ email: 'me@example.org' }) } }));
vi.mock('../src/service/role-service', () => ({ default: { selectById: () => ({}), hasAvailDomainPerm: () => true } }));
vi.mock('../src/service/account-service', () => ({ default: { selectById: () => ({ userId: 7, email: 'me@example.org' }) } }));
vi.mock('../src/service/att-service', () => ({ default: { toImageUrlHtml: () => ({ imageDataList: [], html: 'Hello' }) } }));
vi.mock('../src/service/proxy-service', () => ({ default: { restoreHtml: x => x } }));
vi.mock('../src/service/telegram-service', () => ({ default: {} }));
vi.mock('../src/service/webhook-service', () => ({ default: {} }));
vi.mock('../src/service/verify-record-service', () => ({ default: {} }));
vi.mock('../src/i18n/i18n', () => ({ t: key => key }));

const config = JSON.stringify({ origin: 'https://smtp.example.org', domains: ['example.org'], token: 'a'.repeat(64) });
const send = (params = {}, userId = 7) => emailService.send({ env: { OUTBOUND_RELAY: config } }, {
	receiveEmail: ['receiver@example.net'], subject: 'test', ...params
}, userId);

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'queued', rejected: 0 })));
	vi.spyOn(emailService, 'saveSentEmail').mockImplementation(async (_, values) => values);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test('unlisted domains keep their existing transport and only HTTPS is allowed', () => {
	expect(selectRelay(config, 'other.example.org')).toBeNull();
	expect(selectRelay(undefined, 'example.org')).toBeNull();
	expect(() => selectRelay(config.replace('https:', 'http:'), 'example.org')).toThrow();
});
test('a submitted message retains the authorized sender, CC and attachment', async () => {
	const result = await send({ ccEmail: ['copy@example.net'], attachments: [{ filename: 'a', content: 'YWJj' }] });
	expect(result[0]).toMatchObject({ providerId: 'queued', useCloudflareEmail: false });
	expect(fetch).toHaveBeenCalledTimes(1);
	const [url, request] = fetch.mock.calls[0];
	expect(url).toBe('https://smtp.example.org/v1/send');
	expect(request.redirect).toBe('manual');
	expect(JSON.parse(request.body)).toMatchObject({
		accountEmail: 'me@example.org', ccEmail: ['copy@example.net'], attachments: [{ content: 'YWJj' }]
	});
});
test('an unowned sender is rejected before submission', async () => {
	await expect(send({}, 8)).rejects.toThrow('sendEmailNotCurUser');
	expect(fetch).not.toHaveBeenCalled();
});
test.each([307, 502])('relay HTTP %i stops delivery without retrying or saving a sent record', async status => {
	fetch.mockResolvedValueOnce(new Response(null, {
		status, headers: status === 307 ? { Location: 'https://redirect.example.net/' } : {}
	}));
	await expect(send()).rejects.toThrow(`Mail relay HTTP ${status}`);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(emailService.saveSentEmail).not.toHaveBeenCalled();
});
test('internal recipients remain local', async () => {
	vi.spyOn(emailService, 'HandleOnSiteEmail').mockResolvedValue([]);
	vi.spyOn(emailService, 'forwardOnSiteEmail').mockResolvedValue();
	await send({ receiveEmail: ['other@example.org'] });
	expect(fetch).not.toHaveBeenCalled();
	expect(emailService.HandleOnSiteEmail).toHaveBeenCalledOnce();
});

test('an existing mailbox cannot send from a retired domain', async () => {
	vi.spyOn(settingService, 'query').mockResolvedValueOnce({
		send: 0, domainList: ['@other.example.org'], resendTokens: {}
	});
	await expect(send()).rejects.toThrow('notExistDomain');
	expect(fetch).not.toHaveBeenCalled();
});
