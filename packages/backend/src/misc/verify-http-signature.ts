import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import httpSignature from '@peertube/http-signature';

export function parseInboxSignature(request: IncomingMessage, body: string, host: string) {
	const signature = httpSignature.parseRequest(request, {
		headers: ['(request-target)', 'host', 'date', 'digest'],
		authorizationHeaderName: 'signature',
	});
	if (request.headers.host !== host) throw new Error('Invalid host');
	const expected = createHash('sha256').update(body).digest('base64');
	if (typeof request.headers.digest !== 'string' || request.headers.digest.replace(/^sha-256=/i, 'SHA-256=') !== `SHA-256=${expected}`) throw new Error('Invalid digest');
	return signature;
}
