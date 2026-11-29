import Parser from 'rss-parser';
import { getResponse } from '@/misc/fetch.js';
import config from '@/config/index.js';
import define from '../define.js';
import { ApiError } from '../error.js';

const pending = new Map<string, Promise<Awaited<ReturnType<Parser['parseString']>>>>();

export const meta = {
	tags: ['meta'],

	requireCredential: false,
	allowGet: true,
	cacheSec: 60 * 3,
	limit: { duration: 60 * 1000, max: 300 },
	errors: {
		invalidUrl: { message: 'Invalid URL.', code: 'INVALID_URL', id: '89b7ee05-ccfc-4bdd-9b13-61172fd1e06c' },
		unavailable: { message: 'RSS fetching is temporarily unavailable.', code: 'FETCH_RSS_UNAVAILABLE', id: '91e6ff44-c63f-4725-9ad0-b7a40d7f7655', httpStatusCode: 503 },
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		url: { type: 'string', minLength: 1, maxLength: 8192 },
	},
	required: ['url'],
} as const;

// eslint-disable-next-line import/no-default-export
export default define(meta, paramDef, async (ps) => {
	let url: URL;
	try {
		url = new URL(ps.url);
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
	} catch {
		throw new ApiError(meta.errors.invalidUrl);
	}
	url.hash = '';
	const existing = pending.get(url.href);
	if (existing) return existing;
	if (pending.size >= 32) throw new ApiError(meta.errors.unavailable);
	const request = fetchRss(url.href).finally(() => pending.delete(url.href));
	pending.set(url.href, request);
	return await request;
});

async function fetchRss(url: string) {
	const res = await getResponse({
		url,
		method: 'GET',
		headers: Object.assign({
			'User-Agent': config.userAgent,
			Accept: 'application/rss+xml, */*',
		}),
		timeout: 5000,
		size: 1024 * 1024,
	});

	const text = await res.text();

	return new Parser({ xml2js: { async: true } }).parseString(text);
}
