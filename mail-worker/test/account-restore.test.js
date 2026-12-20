import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import accountService from '../src/service/account-service';
import roleService from '../src/service/role-service';
import settingService from '../src/service/setting-service';
import turnstileService from '../src/service/turnstile-service';

vi.mock('../src/service/user-service', () => ({ default: { selectById: () => ({ email: 'owner@example.com', type: 1 }) } }));
vi.mock('../src/service/email-service', () => ({ default: {} }));
vi.mock('../src/service/role-service', () => ({ default: { selectById: vi.fn(), hasAvailDomainPerm: vi.fn() } }));
vi.mock('../src/service/setting-service', () => ({ default: { query: vi.fn() } }));
vi.mock('../src/service/turnstile-service', () => ({ default: { verify: vi.fn() } }));
vi.mock('../src/service/verify-record-service', () => ({ default: {} }));
vi.mock('../src/i18n/i18n', () => ({ t: key => key }));

let db, context;
const add = (userId = 7, email = 'alias@example.com') => accountService.add(context, { email }, userId);

beforeEach(() => {
	vi.resetAllMocks();
	db = new DatabaseSync(':memory:');
	db.exec(`CREATE TABLE account (
		account_id INTEGER PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE, name TEXT,
		status INTEGER, latest_email_time TEXT, create_time TEXT, user_id INTEGER,
		all_receive INTEGER, sort INTEGER, is_del INTEGER DEFAULT 0
	);
	INSERT INTO account (account_id, email, name, user_id, is_del)
	VALUES (41, 'Alias@example.com', 'Saved', 7, 1), (42, 'owner@example.com', 'Owner', 7, 0)`);
	// Use SQLite for the actual Drizzle queries, with the D1 prepared statement interface.
	context = { env: { domain: ['example.com'], db: {
		prepare(sql) {
			const stmt = db.prepare(sql);
			stmt.setReturnArrays(true);
			return { bind: (...args) => ({ raw: () => stmt.all(...args) }) };
		}
	} } };
	settingService.query.mockReturnValue({ addEmail: 0, manyEmail: 0, addEmailVerify: 1, minEmailPrefix: 1, emailPrefixFilter: [] });
	roleService.selectById.mockReturnValue({ accountCount: 2 });
	roleService.hasAvailDomainPerm.mockReturnValue(true);
});
afterEach(() => db.close());

test('owner reuses the same account and cannot add it twice', async () => {
	expect(await add()).toMatchObject({ accountId: 41, userId: 7, name: 'Saved', isDel: 0 });
	await expect(add()).rejects.toThrow('isRegAccount');
});

test('another user cannot claim a deleted address', async () => {
	await expect(add(8)).rejects.toThrow('isDelAccount');
	expect(db.prepare('SELECT is_del FROM account WHERE account_id = 41').get().is_del).toBe(1);
});

test('restoration still requires quota, domain access and verification', async () => {
	roleService.selectById.mockReturnValueOnce({ accountCount: 1 });
	await expect(add()).rejects.toThrow('accountLimit');
	roleService.hasAvailDomainPerm.mockReturnValueOnce(false);
	await expect(add()).rejects.toThrow('noDomainPermAdd');
	settingService.query.mockReturnValueOnce({ ...settingService.query(), addEmailVerify: 0 });
	turnstileService.verify.mockRejectedValueOnce(new Error('verification failed'));
	await expect(add()).rejects.toThrow('verification failed');
	expect(await accountService.countUserAccount(context, 7)).toBe(1);
});

test('new addresses are inserted normally', async () => {
	expect(await add(7, 'new@example.com')).toMatchObject({ accountId: 43, userId: 7, isDel: 0 });
});
