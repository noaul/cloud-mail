export function normalizeDomains(value) {
	const raw = value.trim();
	let domains;
	try {
		domains = JSON.parse(raw);
		if (typeof domains === 'string') domains = [domains];
	} catch {
		// Also accept lists copied without the enclosing JSON brackets.
		domains = raw.split(/\s*,\s*|\r?\n/).map(item => item.trim().replace(/^(['"])(.+)\1$/, '$2'));
	}
	const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
	if (!Array.isArray(domains) || !domains.length ||
		domains.some(d => typeof d !== 'string' || d.length > 253 || !hostname.test(d))) {
		throw new Error('Invalid DOMAIN list');
	}
	return domains;
}

if (import.meta.main) {
	console.log(JSON.stringify(normalizeDomains(process.env.DOMAIN ?? '')));
}
