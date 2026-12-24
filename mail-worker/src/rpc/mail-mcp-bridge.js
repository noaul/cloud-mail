import { WorkerEntrypoint } from 'cloudflare:workers';
import { and, count, desc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';
import constant from '../const/constant';
import KvConst from '../const/kv-const';
import { attConst, emailConst, isDel, userConst } from '../const/entity-const';
import orm from '../entity/orm';
import account from '../entity/account';
import email from '../entity/email';
import { att } from '../entity/att';
import accountService from '../service/account-service';
import emailService from '../service/email-service';
import settingService from '../service/setting-service';
import starService from '../service/star-service';
import userService from '../service/user-service';
import emailUtils from '../utils/email-utils';
import jwtUtils from '../utils/jwt-utils';
import verifyUtils from '../utils/verify-utils';
import { attachmentName, download, outgoingAttachments } from './mail-attachments';

class InputError extends Error {}
function check(condition, message = '请求参数无效') {
	if (!condition) throw new InputError(message);
}

function id(value) {
	check(Number.isSafeInteger(value) && value > 0);
	return value;
}

function header(value) {
	return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value);
}

function address(value) {
	return header(value) && value.length <= 254 && verifyUtils.isEmail(value);
}

async function verify(c, token, user) {
	const invalid = '管理员登录已失效或无权限';
	check(c.env.jwt_secret && typeof token === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token), invalid);
	const session = await jwtUtils.verifyToken(c, token);
	check(session?.gen === constant.AUTH_GEN && session.userId === user.userId &&
		typeof session.token === 'string' && session.token, invalid);
	const auth = await c.env.kv.get(KvConst.AUTH_INFO + user.userId, { type: 'json' });
	// 网页权限中只有 env.admin 享有管理员豁免，角色权限不能替代该身份。
	check(auth?.user?.userId === user.userId && auth.user.email === c.env.admin &&
		Array.isArray(auth.tokens) && auth.tokens.includes(session.token), invalid);
	return { ok: true };
}

const accountFields = { id: account.accountId, email: account.email, name: account.name };
function active(userId) {
	return and(eq(account.userId, userId), eq(account.isDel, isDel.NORMAL), eq(account.status, 0));
}

async function accounts(c, userId, primaryId) {
	const rows = await orm(c).select({ ...accountFields, unread: count(email.emailId) })
		.from(account).leftJoin(email, and(eq(email.accountId, account.accountId),
			eq(email.userId, userId), eq(email.isDel, isDel.NORMAL),
			eq(email.type, emailConst.type.RECEIVE), eq(email.status, emailConst.status.RECEIVE),
			eq(email.unread, emailConst.unread.UNREAD)))
		.where(active(userId)).groupBy(account.accountId).orderBy(desc(account.sort), account.accountId).all();
	return rows.map(row => ({ ...row, primary: row.id === primaryId }));
}

// 所有邮件操作都以单个地址为界，不能继承网页的 allReceive 设置。
function scope({ accountId, userId }) {
	return and(eq(email.accountId, accountId), eq(email.userId, userId), eq(email.isDel, isDel.NORMAL),
		or(and(eq(email.type, emailConst.type.RECEIVE), eq(email.status, emailConst.status.RECEIVE)),
			and(eq(email.type, emailConst.type.SEND), ne(email.status, emailConst.status.SAVING))));
}

const fields = {
	id: email.emailId, subject: email.subject, from: email.sendEmail, recipient: email.recipient,
	toEmail: email.toEmail, time: email.createTime, unread: email.unread
};

function summary(row) {
	let to = row.toEmail;
	if (!to) {
		try {
			to = JSON.parse(row.recipient).map(item => item.address).filter(Boolean).join(', ');
		} catch {
			to = '';
		}
	}
	return { id: row.id, subject: row.subject ?? '', from: row.from ?? '', to,
		time: row.time, read: row.unread === emailConst.unread.READ };
}

async function list(c, owner, { folder = 'inbox', limit = 20, before, query = '', unread }) {
	check(folder === 'inbox' || folder === 'sent');
	check(typeof query === 'string' && query.length <= 500);
	check(unread === undefined || typeof unread === 'boolean');
	const term = query.trim();
	const search = [email.subject, email.sendEmail, email.name, email.toEmail, email.recipient, email.text, email.content];
	return (await orm(c).select(fields).from(email).where(and(scope(owner),
		eq(email.type, folder === 'inbox' ? emailConst.type.RECEIVE : emailConst.type.SEND),
		before === undefined ? undefined : lt(email.emailId, id(before)),
		unread === undefined ? undefined : eq(email.unread, unread ? emailConst.unread.UNREAD : emailConst.unread.READ),
		term ? or(...search.map(column => sql`instr(lower(${column}), lower(${term})) > 0`)) : undefined
	)).orderBy(desc(email.emailId)).limit(Math.min(id(limit), 100)).all()).map(summary);
}

async function message(c, owner, emailId, detail = false) {
	const columns = detail ? { ...fields, text: email.text, content: email.content } : { id: email.emailId, messageId: email.messageId };
	const row = await orm(c).select(columns).from(email)
		.where(and(scope(owner), eq(email.emailId, id(emailId)))).get();
	check(row, '邮件不存在或不可访问');
	return row;
}

async function organize(c, owner, emailId, action) {
	const { userId } = owner;
	if (action === 'star' || action === 'unstar') {
		await starService[action === 'star' ? 'add' : 'cancel'](c, { emailId }, userId);
	} else {
		check(action === 'read' || action === 'unread');
		await orm(c).update(email).set({ unread: action === 'read' ? emailConst.unread.READ : emailConst.unread.UNREAD })
			.where(and(scope(owner), eq(email.emailId, emailId))).run();
	}
	return { ok: true };
}

async function send(c, owner, { to, subject, text, html, replyToId, attachments }) {
	check(Array.isArray(to) && to.length && to.length <= 50 && [...to].every(address), '收件地址无效');
	check(header(subject) && header(owner.name) && typeof text === 'string');
	const reply = replyToId === undefined ? null : await message(c, owner, replyToId);
	check(!reply?.messageId || header(reply.messageId), '回复邮件标识无效');
	// Only the internal Mail Hub binding supplies allowlisted HTML. Never interpret plain text as markup.
	check(html === undefined || (typeof html === 'string' && html.trim() && html.length <= 400000 && text.trim()), '富文本正文无效');
	const content = html ?? '<pre>' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>';
	const [sent] = await emailService.send(c, {
		accountId: owner.accountId, name: owner.name, receiveEmail: to,
		ccEmail: [], bccEmail: [], manyType: 'together', sendType: reply ? 'reply' : '',
		emailId: reply?.id, subject, text, content, attachments: outgoingAttachments(attachments)
	}, owner.userId);
	return { id: id(sent.emailId) };
}

async function dispatch(c, action, args) {
	check(args && typeof args === 'object' && !Array.isArray(args));
	const { admin } = c.env;
	const unavailable = '管理员主账号不可用';
	check(address(admin), unavailable);
	const user = await userService.selectByEmail(c, admin);
	check(user?.email === admin && user.status === userConst.status.NORMAL && user.isDel === isDel.NORMAL, unavailable);
	const userId = id(user.userId);
	const main = await accountService.selectByEmailIncludeDel(c, admin);
	check(main?.userId === userId && main.isDel === isDel.NORMAL && main.status === 0, unavailable);
	c.set('user', user);
	switch (action) {
		case 'ticket': {
			const ticket = await jwtUtils.verifyToken(c, args.ticket);
			check(ticket?.purpose === 'mails.uov.me/admin/callback' && ticket.userId === userId &&
				ticket.exp && ticket.state === args.state && /^[a-f0-9]{64}$/.test(args.state), '登录请求无效或已过期');
			return { ok: true };
		}
		case 'verify': return verify(c, args.token, user);
		case 'domains': return (await settingService.query(c)).domainList.map(domain => domain.replace(/^@+/, ''));
		case 'accounts': return accounts(c, userId, main.accountId);
		case 'create': {
			check(address(args.email) && (args.token === undefined || typeof args.token === 'string'));
			const { domainList } = await settingService.query(c);
			check(domainList.includes('@' + emailUtils.getDomain(args.email)), '邮箱域名不可用');
			const row = await accountService.add(c, { email: args.email, token: args.token }, userId, { allowRestore: false });
			return { id: row.accountId, email: row.email, name: row.name };
		}
	}

	const accountId = id(args.accountId);
	const owner = await accountService.selectById(c, accountId);
	check(owner?.userId === userId && owner.status === 0 && owner.isDel === isDel.NORMAL, '地址不存在或不可用');
	switch (action) {
		case 'rename':
			check(header(args.name) && args.name.length <= 30, '名称无效或超过三十个字符');
			await accountService.setName(c, { accountId, name: args.name }, userId);
			return { ok: true };
		case 'delete': {
			check(Object.keys(args).every(key => ['accountId', 'email'].includes(key)), '只支持软删除');
			check(accountId !== main.accountId && owner.email.toLowerCase() !== admin.toLowerCase(), '不能删除主地址');
			check(owner.email === args.email, '地址确认不匹配');
			// accountService.delete 可能随 syncDelete 设置物理删除，RPC 永远只改标记。
			const deleted = await orm(c).update(account).set({ isDel: isDel.DELETE })
				.where(and(active(userId), eq(account.accountId, accountId), eq(account.email, args.email)))
				.returning({ id: account.accountId }).get();
			check(deleted, '地址不存在或不可用');
			return { ok: true };
		}
		case 'list': return list(c, owner, args);
		case 'send': return send(c, owner, args);
		case 'read': case 'attachment': case 'organize': break;
		default: throw new InputError('不支持的操作');
	}

	const row = await message(c, owner, args.emailId, action === 'read');
	if (action === 'organize') return organize(c, owner, row.id, args.action);
	const filter = and(eq(att.accountId, accountId), eq(att.userId, userId), eq(att.emailId, row.id),
		eq(att.status, String(attConst.status.NORMAL)), eq(att.type, attConst.type.ATT), isNull(att.contentId));
	const metadata = { id: att.attId, name: att.filename, size: att.size };
	if (action === 'attachment') {
		const file = await orm(c).select({ ...metadata, key: att.key }).from(att)
			.where(and(filter, eq(att.attId, id(args.attachmentId)))).get();
		check(file, '附件不存在或不可访问');
		return download(c, file);
	}
	const attachments = await orm(c).select(metadata).from(att).where(filter).all();
	return { ...summary(row), text: row.text || emailUtils.htmlToListText(row.content),
		attachments: attachments.map(file => ({ ...file, name: attachmentName(file.name) })) };
}

// 仅通过命名 Service Binding 调用，无 fetch 入口。
export class MailMcpBridge extends WorkerEntrypoint {
	async call(action, args = {}) {
		const state = new Map();
		const c = {
			env: this.env, executionCtx: this.ctx, req: { header: () => '' },
			get: key => state.get(key), set: (key, value) => state.set(key, value)
		};
		try {
			return await dispatch(c, action, args);
		} catch (error) {
			if (error instanceof InputError) throw new Error(error.message);
			if (action === 'create') throw new Error('创建失败，请检查地址、创建限制和人机验证');
			if (action === 'send') throw new Error('发送未确认，请检查附件和已发送邮件后再试');
			if (action === 'attachment') throw new Error('附件不可用或超过 1 MB');
			throw new Error('邮箱操作失败');
		}
	}
}
