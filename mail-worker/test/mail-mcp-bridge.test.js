import { DatabaseSync } from 'node:sqlite';
import { getTableName, getTableColumns } from 'drizzle-orm';
import { beforeEach, afterEach, test, expect, vi } from 'vitest';
import { MailMcpBridge } from '../src/index';
import verifyRecord from '../src/entity/verify-record';
import constant from '../src/const/constant';
import jwtUtils from '../src/utils/jwt-utils';
import user from '../src/entity/user';
import account from '../src/entity/account';
import email from '../src/entity/email';
import { att } from '../src/entity/att';
import { star } from '../src/entity/star';
import settingService from '../src/service/setting-service';
import turnstileService from '../src/service/turnstile-service';
import emailService from '../src/service/email-service';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {
	constructor(ctx, env) { this.ctx = ctx; this.env = env; }
} }));
vi.mock('../src/service/setting-service', () => ({ default: { query: vi.fn() } }));
vi.mock('../src/service/role-service', () => ({ default: { selectById: () => ({ sendCount: 0 }) } }));
vi.mock('../src/service/turnstile-service', () => ({ default: { verify: vi.fn() } }));

let db, env, call, settings;
const key = 'attachments/' + 'a'.repeat(32) + '.txt';
const target = { accountId: 1, emailId: 11 };
const draft = { accountId: 1, to: ['x@example.org'], text: '<img src="bad">', subject: '标题' };

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(() => { throw new Error('禁止联网'); }));
	db = new DatabaseSync(':memory:');
	// Match the D1 raw() column order while exercising real service SQL and SQLite filtering.
	for (const table of [user, account, email, att, star, verifyRecord]) {
		const columns = Object.values(getTableColumns(table)).map(col => {
			const type = col.getSQLType() === 'integer' ? 'INTEGER' : 'TEXT';
			const suffix = col.primary ? ' PRIMARY KEY' : typeof col.default === 'number' ? ' DEFAULT ' + col.default : '';
			return col.name + ' ' + type + suffix;
		});
		db.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
	}
	db.exec(`
		INSERT INTO user(user_id,email) VALUES(7,'admin@example.com');
		INSERT INTO account(account_id,email,name,user_id,all_receive,is_del,status) VALUES
			(1,'admin@example.com','管理员',7,1,0,0),(2,'alias@example.com','别名',7,0,0,0),
			(3,'other@example.com','其他',8,0,0,0),(4,'gone@example.com','已删',7,0,1,0),
			(5,'off@example.com','禁用',7,0,0,1);
		INSERT INTO email(email_id,account_id,user_id,subject,type,is_del,message_id) VALUES
			(11,1,7,'Hello',0,0,'<reply@example.org>'),(12,2,7,'alias',0,0,''),
			(13,1,8,'foreign',0,0,''),(14,1,7,'deleted',0,1,''),(15,1,7,'sent',1,0,'');
		UPDATE email SET content='<p>正文</p>',send_email='x@example.org',to_email='admin@example.com' WHERE email_id=11;
		INSERT INTO attachments(att_id,account_id,user_id,email_id,key,filename,size,status) VALUES
			(21,1,7,11,'${key}','a.txt',3,0),(22,1,8,11,'${key}','foreign',3,0),
			(23,2,7,11,'${key}','alias',3,0),(24,1,7,15,'${key}','sent',3,0);
	`);
	env = {
		admin: 'admin@example.com', domain: ['example.com'], jwt_secret: 'local-test',
		db: { prepare(sql) {
			const stmt = db.prepare(sql);
			stmt.setReturnArrays(true);
			return { bind: (...args) => ({ raw: () => stmt.all(...args), run: () => stmt.run(...args) }) };
		} },
		kv: { get: vi.fn(), put: vi.fn() },
		email: { send: vi.fn(async () => ({ messageId: 'local' })) },
		r2: { get: vi.fn(async () => new Response('abc')), put: vi.fn() }
	};
	settings = { domainList: ['@example.com'], addEmail: 0, manyEmail: 0, addEmailVerify: 0,
		minEmailPrefix: 1, emailPrefixFilter: [], syncDelete: 0, send: 0, resendTokens: {} };
	settingService.query.mockReturnValue(settings);
	const bridge = new MailMcpBridge({}, env);
	call = bridge.call.bind(bridge);
});

afterEach(() => {
	db.close();
	expect(fetch).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test('网页登录必须同时满足签名、代次、会话及管理员身份', async () => {
	const jwt = (overrides = {}, expires) => jwtUtils.generateToken({ env },
		{ userId: 7, token: 'session', gen: constant.AUTH_GEN, ...overrides }, expires);
	const token = await jwt();
	const auth = { tokens: ['session'], user: { userId: 7, email: env.admin } };
	env.kv.get.mockResolvedValue(auth);
	expect(await call('verify', { token })).toEqual({ ok: true });
	expect(env.kv.get).toHaveBeenCalledWith('auth-uid:7', { type: 'json' });
	for (const invalid of [token + '.extra', 'bad.' + token.slice(token.indexOf('.') + 1),
		await jwt({ gen: -1 }), await jwt({ userId: 8 }), await jwt({}, -10), await jwt({ token: 'revoked' })]) {
		await expect(call('verify', { token: invalid })).rejects.toThrow('无权限');
	}
	auth.user.email = 'other@example.com';
	await expect(call('verify', { token })).rejects.toThrow('无权限');
	env.kv.get.mockResolvedValue(null);
	await expect(call('verify', { token })).rejects.toThrow('无权限');
});

test('每次检查主用户和主地址，排除禁用和已删除地址', async () => {
	expect(await call('domains')).toEqual(['example.com']);
	expect(await call('accounts')).toEqual([
		{ id: 1, primary: true, email: env.admin, name: '管理员', unread: 1 },
		{ id: 2, primary: false, email: 'alias@example.com', name: '别名', unread: 1 }
	]);
	for (const accountId of [3, 4, 5, '1', 0]) await expect(call('list', { accountId })).rejects.toThrow();
	for (const table of ['user', 'account']) {
		for (const column of ['status', 'is_del']) {
			db.exec('UPDATE ' + table + ' SET ' + column + '=1');
			await expect(call('accounts')).rejects.toThrow('主账号');
			db.exec('UPDATE ' + table + ' SET ' + column + '=0');
		}
	}
});

test('创建沿用验证，禁止恢复，删除只改标记', async () => {
	turnstileService.verify.mockRejectedValueOnce(new Error('private'));
	await expect(call('create', { email: 'new@example.com' })).rejects.toThrow('人机验证');
	expect(await call('create', { email: 'new@example.com', token: 'test' })).toEqual({ id: 6, email: 'new@example.com', name: 'new' });
	expect(turnstileService.verify).toHaveBeenCalledWith(expect.anything(), 'test');
	await call('rename', { accountId: 2, name: '新名称' });
	const args = { accountId: 2, email: 'alias@example.com' };
	for (const invalid of [{ accountId: 1, email: env.admin }, { ...args, email: env.admin }, { ...args, permanent: true }]) {
		await expect(call('delete', invalid)).rejects.toThrow();
	}
	await call('delete', args);
	await expect(call('create', { email: 'Alias@example.com', allowRestore: true })).rejects.toThrow();
	expect(db.prepare('SELECT name,is_del FROM account WHERE account_id=2').get()).toMatchObject({ name: '新名称', is_del: 1 });
	expect(db.prepare('SELECT email_id FROM email WHERE account_id=2').get().email_id).toBe(12);
});

test('绑定调用共享创建验证次数，不能用参数伪造来源', async () => {
	settings.addEmailVerify = 2;
	settings.addVerifyCount = 1;
	turnstileService.verify.mockClear();
	await call('create', { email: 'first@example.com' });
	expect(turnstileService.verify).not.toHaveBeenCalled();
	turnstileService.verify.mockRejectedValueOnce(new Error('missing token'));
	await expect(call('create', { email: 'second@example.com', ip: '192.0.2.1' })).rejects.toThrow('人机验证');
	expect(turnstileService.verify).toHaveBeenCalledTimes(1);
});

test('allReceive 无法扩展权限，查询支持游标、状态和文件夹', async () => {
	expect(await call('list', { accountId: 1, allReceive: 1, query: 'hello', unread: true, limit: 1 })).toMatchObject([{ id: 11, read: false }]);
	expect(await call('list', { accountId: 1, before: 11 })).toEqual([]);
	expect(await call('list', { accountId: 1, folder: 'sent' })).toMatchObject([{ id: 15 }]);
	for (const emailId of [12, 13, 14]) {
		for (const operation of ['read', 'organize', 'attachment']) {
			await expect(call(operation, { accountId: 1, emailId, attachmentId: 21, action: 'star' })).rejects.toThrow('邮件不存在');
		}
		await expect(call('send', { ...draft, replyToId: emailId })).rejects.toThrow('邮件不存在');
	}
	expect(env.email.send).not.toHaveBeenCalled();
	expect(env.r2.get).not.toHaveBeenCalled();
});

test('读取不改变状态，显式整理可逆', async () => {
	expect(await call('read', target)).toMatchObject({ id: 11, text: '正文', read: false,
		attachments: [{ id: 21, name: 'a.txt', size: 3 }] });
	for (const action of ['read', 'unread', 'star', 'unstar']) {
		await call('organize', { ...target, action });
		expect((await call('read', target)).read).toBe(action === 'read');
		expect(db.prepare('SELECT * FROM star').all()).toHaveLength(action === 'star' ? 1 : 0);
	}
});

test('附件同时核对归属、存储键、声明及实际字节数', async () => {
	const get = attachmentId => call('attachment', { ...target, attachmentId });
	for (const id of [22, 23, 24]) await expect(get(id)).rejects.toThrow();
	expect(env.r2.get).not.toHaveBeenCalled();
	expect(await get(21)).toEqual({ name: 'a.txt', base64: 'YWJj' });
	env.r2.get.mockResolvedValueOnce(new Response(new Uint8Array(1048577)));
	await expect(get(21)).rejects.toThrow('1 MB');
	db.exec('UPDATE attachments SET size=1048577');
	await expect(get(21)).rejects.toThrow('1 MB');
	db.exec("UPDATE attachments SET size=3,key='auth-uid:7'");
	await expect(get(21)).rejects.toThrow();
	expect(env.r2.get).toHaveBeenCalledTimes(2);
});

test('恰好 1 MiB 的附件可以读取，不安全的文件名使用统一占位名', async () => {
	db.exec("UPDATE attachments SET size=1048576,filename='../file.txt' WHERE att_id=21");
	env.r2.get.mockResolvedValueOnce(new Response(new Uint8Array(1048576)));
	const file = await call('attachment', { ...target, attachmentId: 21 });
	expect(file.name).toBe('附件');
	expect(atob(file.base64)).toHaveLength(1048576);
	expect((await call('read', target)).attachments[0].name).toBe(file.name);
});

test('真实发信服务使用模拟渠道，回复及附件参数与保存结果一致', async () => {
	const spy = vi.spyOn(emailService, 'send');
	const sent = await call('send', { ...draft, replyToId: 11, attachments: [{ name: 'a.txt', base64: 'YWJj' }] });
	expect(sent).toEqual({ id: 16 });
	expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
		accountId: 1, emailId: 11, sendType: 'reply', receiveEmail: draft.to, text: draft.text
	}), 7);
	expect(env.email.send).toHaveBeenCalledWith(expect.objectContaining({
		html: expect.stringContaining('&lt;img'), to: draft.to, headers: expect.objectContaining({ 'in-reply-to': '<reply@example.org>' }),
		attachments: [expect.objectContaining({ filename: 'a.txt', content: new TextEncoder().encode('abc').buffer })]
	}));
	expect((await call('read', { accountId: 1, emailId: sent.id })).to).toBe('x@example.org');
});

test('非法附件及头部被拒绝，渠道错误不透传', async () => {
	for (const file of [{ name: '../a', base64: 'YWJj' }, { name: 'a', base64: '***' },
		{ name: 'a', base64: btoa('a'.repeat(1048577)) }]) {
		await expect(call('send', { ...draft, attachments: [file] })).rejects.toThrow();
	}
	await expect(call('send', { ...draft, subject: 'a\r\nb' })).rejects.toThrow();
	expect(env.email.send).not.toHaveBeenCalled();
	env.email.send.mockRejectedValueOnce(new Error('secret'));
	await expect(call('send', draft)).rejects.toThrow(/^发送未确认/);
	expect(env.email.send).toHaveBeenCalledTimes(1);
});

test('管理台登录交接凭证限定用途、主账号和浏览器状态', async () => {
  const state = 'a'.repeat(64);
  const ticket = await jwtUtils.generateToken({ env }, {purpose:'mails.uov.me/admin/callback', userId:7, state}, 120);
  expect(await call('ticket', {ticket, state})).toEqual({ok:true});
  await expect(call('ticket', {ticket, state:'b'.repeat(64)})).rejects.toThrow();
  await expect(call('verify', {token:ticket})).rejects.toThrow();
});

test('富文本和纯文本同时交给中继，发件记录保留排版', async () => {
	env.OUTBOUND_RELAY = JSON.stringify({ origin: 'https://relay.example.org', token: 'a'.repeat(64), domains: ['example.com'] });
	const html = '<div><h1 style="font-size:24px">标题</h1><p style="font-size:18px">正文</p></div>';
	const text = '标题\n\n正文';
	vi.mocked(fetch).mockResolvedValueOnce(Response.json({ id: 'offline', rejected: 0 }));
	const sent = await call('send', { ...draft, text, html });
	expect(fetch).toHaveBeenCalledTimes(1);
	const [url, request] = vi.mocked(fetch).mock.calls[0];
	expect(url).toBe('https://relay.example.org/v1/send');
	expect(JSON.parse(request.body)).toMatchObject({ text, html });
	vi.mocked(fetch).mockClear();
	expect(db.prepare('select text,content from email where email_id=?').get(sent.id)).toMatchObject({ text, content: html });
});

test('格式错误时不尝试投递', async () => {
	for (const html of [true, ' ', 'a'.repeat(400001)]) {
		await expect(call('send', { ...draft, html })).rejects.toThrow();
	}
	expect(env.email.send).not.toHaveBeenCalled();
});
