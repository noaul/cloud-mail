import app from '../hono/hono';
import userService from '../service/user-service';
import result from '../model/result';
import userContext from '../security/user-context';
import jwtUtils from '../utils/jwt-utils';

// Issue a browser-bound, two-minute handoff without sharing the mailbox login token.
app.post('/my/mcp-ticket', async (c) => {
	const user = userContext.getUser(c);
	const { state } = await c.req.json();
	if (c.req.header('Origin') !== 'https://mail.uov.me' || !c.env.admin ||
		user.email !== c.env.admin || typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state)) {
		return c.json(result.fail('仅主账号可登录', 403), 403);
	}
	const ticket = await jwtUtils.generateToken(c, {
		purpose: 'mails.uov.me/admin/callback', state, userId: user.userId
	}, 120);
	c.header('Cache-Control', 'no-store');
	return c.json(result.ok({ticket}));
});

app.get('/my/loginUserInfo', async (c) => {
	const user = await userService.loginUserInfo(c, userContext.getUserId(c));
	return c.json(result.ok(user));
});

app.put('/my/resetPassword', async (c) => {
	await userService.resetPassword(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.delete('/my/delete', async (c) => {
	await userService.delete(c, userContext.getUserId(c));
	return c.json(result.ok());
});


