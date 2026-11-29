import assert from 'node:assert/strict';
import { createServer, type Server, type IncomingMessage } from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fetch from 'node-fetch';
import speakeasy from 'speakeasy';
import Redis from 'ioredis';
import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { ProtectedHttpAgent, isBlockedAddress } from '../src/misc/protected-agent.js';
import { parseInboxSignature } from '../src/misc/verify-http-signature.js';
import { verifyTotp } from '../src/misc/verify-totp.js';
import { ZipFile } from '../src/misc/zip.js';
import { createSignedPost } from '../src/remote/activitypub/ap-request.js';
import { LdSignature } from '../src/remote/activitypub/misc/ld-signature.js';
import { assertActivityMatchesUrl, FetchAllowSoftFailMask } from '../src/remote/activitypub/misc/check-against-url.js';
import { validateContentTypeSetAsActivityPub } from '../src/remote/activitypub/misc/validator.js';
import { Response } from 'node-fetch';
import config from '../src/config/index.js';

async function listen(server: Server): Promise<number> {
	await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
	const address = server.address();
	assert(address && typeof address !== 'string');
	return address.port;
}

async function close(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
}

describe('Security backports', () => {
	describe('Outbound requests', () => {
		it('blocks private, mapped IPv4, and reserved addresses', () => {
			for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fc00::1', '::ffff:127.0.0.1']) {
				assert.equal(isBlockedAddress(address, []), true, address);
			}
			assert.equal(isBlockedAddress('8.8.8.8', []), false);
			assert.equal(isBlockedAddress('::ffff:127.0.0.1', ['127.0.0.1/32']), false);
		});

		it('sends no HTTP bytes to a blocked address, including after a redirect', async () => {
			let received = 0;
			const server = createServer((req, res) => {
				received++;
				if (req.url === '/redirect') {
					res.writeHead(302, { Location: `http://127.0.0.2:${port}/secret` });
				}
				res.end('ok');
			});
			const port = await listen(server);
			const blocked = new ProtectedHttpAgent([]);
			const allowed = new ProtectedHttpAgent(['127.0.0.1/32']);
			try {
				await assert.rejects(fetch(`http://127.0.0.1:${port}/secret`, { agent: blocked }), /Blocked private address/);
				assert.equal(received, 0);
				assert.equal(await (await fetch(`http://127.0.0.1:${port}/ok`, { agent: allowed })).text(), 'ok');
				assert.equal(received, 1);
				await assert.rejects(fetch(`http://127.0.0.1:${port}/redirect`, { agent: allowed }), /Blocked private address/);
				assert.equal(received, 2);
			} finally {
				blocked.destroy();
				allowed.destroy();
				await close(server);
			}
		});
	});

	describe('ActivityPub validation', () => {
		const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
		const body = JSON.stringify({ type: 'Create', content: 'original' });
		function signedRequest(): IncomingMessage {
			const { request } = createSignedPost({ url: 'https://example.test/inbox', body, additionalHeaders: {}, key: { privateKeyPem: key, keyId: 'https://remote.test/key' } });
			return { method: request.method, url: '/inbox', headers: { ...request.headers } } as IncomingMessage;
		}

		it('accepts the signed body and rejects tampering', () => {
			assert.doesNotThrow(() => parseInboxSignature(signedRequest(), body, 'example.test'));
			assert.throws(() => parseInboxSignature(signedRequest(), body + ' ', 'example.test'), /digest/);
			assert.throws(() => parseInboxSignature(signedRequest(), body, 'another.test'), /host/);
		});

		it('requires digest, host, date and request-target to be signed', () => {
			for (const header of ['digest', 'host', 'date', '(request-target)']) {
				const request = signedRequest();
				request.headers.signature = String(request.headers.signature).replace(/headers="([^"]+)"/, (_, headers) => `headers="${headers.split(' ').filter((h: string) => h !== header).join(' ')}"`);
				assert.throws(() => parseInboxSignature(request, body, 'example.test'));
			}
		});

		it('accepts ActivityPub media types and rejects HTML and plain JSON', () => {
			for (const type of ['application/activity+json', 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"']) {
				assert.doesNotThrow(() => validateContentTypeSetAsActivityPub(new Response('{}', { headers: { 'content-type': type } })));
			}
			for (const type of ['text/html', 'application/json', '']) {
				assert.throws(() => validateContentTypeSetAsActivityPub(new Response('{}', { headers: { 'content-type': type } })));
			}
		});

		it('checks the requested URL, final URL, and object ID together', () => {
			const flags = FetchAllowSoftFailMask.NonCanonicalId;
			const id = 'https://remote.test/users/alice';
			assert.doesNotThrow(() => assertActivityMatchesUrl('https://remote.test/@alice', { id }, id, flags));
			assert.throws(() => assertActivityMatchesUrl('https://evil.test/fake', { id, url: 'https://evil.test/fake' }, 'https://evil.test/fake', flags));
			assert.throws(() => assertActivityMatchesUrl(`https://evil.test/?url=${id}`, { id }, id, flags));
			assert.throws(() => assertActivityMatchesUrl(id, { id }, 'http://remote.test/users/alice', flags));
			assert.throws(() => assertActivityMatchesUrl(id, {}, id, flags));
		});

		it('rejects forbidden JSON-LD directives at any depth', () => {
			const ld = new LdSignature();
			for (const directive of ['@graph', '@reverse', '@included']) {
				assert.throws(() => ld.checkForForbiddenDirectives({ object: [{ [directive]: [] }] }));
			}
		});

		it('reuses loaded contexts and prevents new loads after freezing', async () => {
			let requests = 0;
			const server = createServer((_req, res) => {
				requests++;
				res.setHeader('Content-Type', 'application/ld+json');
				res.end(JSON.stringify({ '@context': { name: 'https://schema.org/name' } }));
			});
			const port = await listen(server);
			try {
				const ld = new LdSignature();
				const input = { '@context': `http://127.0.0.1:${port}/context`, name: 'Alice' };
				const first = await ld.normalize(input);
				ld.freeze();
				assert.equal(await ld.normalize(input), first);
				assert.equal(requests, 1);
				await assert.rejects(ld.normalize({ ...input, '@context': `http://127.0.0.1:${port}/other` }));
				assert.equal(requests, 1);
			} finally {
				await close(server);
			}
		});
	});

	describe('TOTP replay protection', () => {
		it('accepts a valid code only once, including simultaneous requests', async () => {
			assert.equal(config.redis.host, '127.0.0.1');
			const redis = new Redis({ host: config.redis.host, port: config.redis.port, keyPrefix: `test:${randomUUID()}:` });
			const secret = speakeasy.generateSecret().base32;
			const time = Math.floor(Date.now() / 1000);
			const token = speakeasy.totp({ secret, encoding: 'base32', time });
			try {
				assert.equal(await verifyTotp(redis, 'alice', secret, 'invalid', time), false);
				const attempts = await Promise.all(Array.from({ length: 16 }, () => verifyTotp(redis, 'alice', secret, token, time)));
				assert.equal(attempts.filter(Boolean).length, 1);
				assert.equal(await verifyTotp(redis, 'alice', secret, token, time + 30), false);
				assert.equal(await verifyTotp(redis, 'bob', secret, token, time), true);
			} finally {
				await redis.quit();
			}
		});
	});

	describe('ZIP extraction', () => {
		let dir: string;
		beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'misskey-zip-test-')); });
		afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
		async function archive(names: string[], body = 'emoji'): Promise<Buffer> {
			const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
			for (const name of names) await writer.add(name, new TextReader(body));
			return Buffer.from(await writer.close());
		}
		async function open(buffer: Buffer): Promise<ZipFile> {
			const path = join(dir, 'input.zip');
			await writeFile(path, buffer);
			return await ZipFile.open(path);
		}

		it('extracts valid files without overwriting an existing file', async () => {
			const zip = await open(await archive(['emoji.png']));
			try {
				for await (const entry of zip.entries()) {
					const path = join(dir, entry.filename);
					await zip.extractToFile(entry, path, { maxBytes: 1024 });
					assert.equal(await readFile(path, 'utf8'), 'emoji');
					await assert.rejects(zip.extractToFile(entry, path, { maxBytes: 1024 }));
					assert.equal(await readFile(path, 'utf8'), 'emoji');
				}
			} finally {
				await zip.close();
			}
		});

		it('rejects oversized entries and leaves no output', async () => {
			const zip = await open(await archive(['emoji.png'], 'x'.repeat(4096)));
			try {
				for await (const entry of zip.entries()) {
					await assert.rejects(zip.extractToFile(entry, join(dir, 'output'), { maxBytes: 1024 }), /too large/);
				}
				await assert.rejects(access(join(dir, 'output')));
			} finally {
				await zip.close();
			}
		});

		for (const [from, to] of [['xx/evil', '../evil'], ['one.png', 'two.png']]) {
			it(`rejects an archive containing ${to}`, async () => {
				const input = await archive(from === 'one.png' ? ['one.png', 'two.png'] : [from]);
				let offset = 0;
				while ((offset = input.indexOf(from, offset)) !== -1) { input.write(to, offset); offset += to.length; }
				const zip = await open(input);
				try {
					await assert.rejects(async () => { const names = []; for await (const entry of zip.entries()) names.push(entry.filename); });
				} finally {
					await zip.close();
				}
			});
		}
	});
});
