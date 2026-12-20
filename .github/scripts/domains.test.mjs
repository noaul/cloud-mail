import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDomains } from './domains.mjs';

test('accepts JSON arrays and lists with or without quotes', () => {
	for (const input of ['["abc.co", "def.com"]', '"abc.co","def.com"', 'abc.co, def.com', 'abc.co\ndef.com']) {
		assert.deepEqual(normalizeDomains(input), ['abc.co', 'def.com']);
	}
	assert.deepEqual(normalizeDomains('abc.co'), ['abc.co']);
});

test('rejects empty, partial and invalid configurations without exposing values', () => {
	for (const input of ['', '[]', '["abc.co", null]', 'abc.co,,def.com', 'https://abc.co', '[abc.co', 'abc.co|bad']) {
		assert.throws(() => normalizeDomains(input), { message: 'Invalid DOMAIN list' });
	}
});
