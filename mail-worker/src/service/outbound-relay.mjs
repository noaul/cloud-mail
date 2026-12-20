// A single Worker secret holds the endpoint, token and enabled sender domains.
export function selectRelay(config, domain) {
	if (!config) return null;
	const { origin, token, domains } = JSON.parse(config);
	if (!Array.isArray(domains) || !domains.includes(domain.toLowerCase())) return null;
	if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin) || !/^[a-f0-9]{64}$/.test(token)) {
		throw new Error('Invalid outbound relay configuration');
	}
	return { origin, token };
}

export async function submitRelay(relay, params) {
	const response = await fetch(relay.origin + '/v1/send', {
		// Workers returns 3xx to the !response.ok check without forwarding credentials or mail.
		method: 'POST', redirect: 'manual',
		headers: { Authorization: 'Bearer ' + relay.token, 'Content-Type': 'application/json' },
		body: JSON.stringify(params),
		signal: AbortSignal.timeout(35000)
	});
	if (!response.ok) throw new Error('Mail relay HTTP ' + response.status);
	const data = await response.json();
	if (!data?.id || data.rejected !== 0) throw new Error('Check recipient status before resending');
	return { data };
}
