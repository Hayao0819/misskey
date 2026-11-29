import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import bcrypt from 'bcryptjs';
import Koa from 'koa';
import fetch, { FormData, File } from 'node-fetch';
import WebSocket from 'ws';
import config from '../src/config/index.js';
import { db, initDb } from '../src/db/postgre.js';
import { Users, UserProfiles, Notes, Polls, PollVotes, NoteFavorites, DriveFiles, Antennas, UserSecurityKeys, AttestationChallenges, AccessTokens, Followings, RegistrationTickets, UserPendings, Metas } from '../src/models/index.js';
import { genId } from '../src/misc/gen-id.js';
import type { CacheableLocalUser } from '../src/models/entities/user.js';
import type { AccessToken } from '../src/models/entities/access-token.js';
import Connection from '../src/server/api/stream/index.js';
import AntennaChannel from '../src/server/api/stream/channels/antenna.js';
import HashtagChannel from '../src/server/api/stream/channels/hashtag.js';
import LocalTimelineChannel from '../src/server/api/stream/channels/local-timeline.js';
import call from '../src/server/api/call.js';
import api from '../src/server/api/index.js';
import reactions from '../src/server/api/endpoints/notes/reactions.js';
import vote from '../src/server/api/endpoints/notes/polls/vote.js';
import favorite from '../src/server/api/endpoints/notes/favorites/create.js';
import importFollowing from '../src/server/api/endpoints/i/import-following.js';
import importMuting from '../src/server/api/endpoints/i/import-muting.js';
import importBlocking from '../src/server/api/endpoints/i/import-blocking.js';
import importLists from '../src/server/api/endpoints/i/import-user-lists.js';
import { updateQuestion } from '../src/remote/activitypub/models/question.js';
import { MockResolver } from './misc/mock-resolver.js';
import TestUniqueChart from '../src/services/chart/charts/test-unique.js';
import signin from '../src/server/api/private/signin.js';
import { initializeStreamingServer } from '../src/server/api/streaming.js';
import rss from '../src/server/api/endpoints/fetch-rss.js';
import federationFollowers from '../src/server/api/endpoints/federation/followers.js';
import federationFollowing from '../src/server/api/endpoints/federation/following.js';
import hashtagUsers from '../src/server/api/endpoints/hashtags/users.js';
import hashtagShow from '../src/server/api/endpoints/hashtags/show.js';
import searchByTag from '../src/server/api/endpoints/notes/search-by-tag.js';
import { fetchMeta } from '../src/misc/fetch-meta.js';
import { normalizeTag } from '../src/misc/normalize-tag.js';
import { normalizeForSearch } from '../src/misc/normalize-for-search.js';
import { proxyMedia } from '../src/server/proxy/proxy-media.js';
import { urlPreviewHandler } from '../src/server/web/url-preview.js';
import { createPerson, updatePerson } from '../src/remote/activitypub/models/person.js';
import { createNote } from '../src/remote/activitypub/models/note.js';

describe('Security backports with PostgreSQL and Redis', () => {
	let owner: CacheableLocalUser;
	let other: CacheableLocalUser;
	let recipient: CacheableLocalUser;
	let privateNote: any;
	let publicNote: any;
	let server: Server;
	let baseUrl: string;

	before(async () => {
		assert.equal(process.env.NODE_ENV, 'test');
		assert.equal(config.db.host, '127.0.0.1');
		assert.match(config.db.db, /_test$/);
		await initDb(true);
		for (const username of ['owner', 'other', 'recipient']) {
			const id = genId();
			await Users.insert({ id, username, usernameLower: username, createdAt: new Date(), token: username.padEnd(16, '0') });
			await UserProfiles.insert({ userId: id, password: await bcrypt.hash('test-password', 4) });
		}
		owner = await Users.findOneByOrFail({ username: 'owner' }) as CacheableLocalUser;
		other = await Users.findOneByOrFail({ username: 'other' }) as CacheableLocalUser;
		recipient = await Users.findOneByOrFail({ username: 'recipient' }) as CacheableLocalUser;
		for (const visibility of ['specified', 'public'] as const) {
			const id = genId();
			await Notes.insert({ id, createdAt: new Date(), userId: owner.id, visibility, visibleUserIds: [recipient.id], text: 'test note', hasPoll: true });
			await Polls.insert({ noteId: id, userId: owner.id, noteVisibility: visibility, multiple: false, choices: ['yes', 'no'], votes: [0, 0] });
			if (visibility === 'specified') privateNote = await Notes.findOneByOrFail({ id });
			else publicNote = await Notes.findOneByOrFail({ id });
		}
		server = createServer(api.callback());
		initializeStreamingServer(server);
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		assert(address && typeof address !== 'string');
		baseUrl = `http://127.0.0.1:${address.port}`;
	});

	after(async () => {
		if (server) {
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
		if (db.isInitialized) await db.destroy();
	});

	it('checks note visibility for reactions, polls, and favorites', async () => {
		for (const user of [null, other]) {
			await assert.rejects(reactions({ noteId: privateNote.id }, user, null), { code: 'NO_SUCH_NOTE' });
		}
		assert.deepEqual(await reactions({ noteId: privateNote.id }, owner, null), []);
		assert.deepEqual(await reactions({ noteId: privateNote.id }, recipient, null), []);
		assert.deepEqual(await reactions({ noteId: publicNote.id }, null, null), []);
		await assert.rejects(vote({ noteId: privateNote.id, choice: 0 }, other, null), { code: 'NO_SUCH_NOTE' });
		await assert.rejects(favorite({ noteId: privateNote.id }, other, null), { code: 'NO_SUCH_NOTE' });
		assert.equal(await PollVotes.countBy({ noteId: privateNote.id }), 0);
		assert.equal(await NoteFavorites.countBy({ noteId: privateNote.id }), 0);
		await favorite({ noteId: privateNote.id }, recipient, null);
		assert.equal(await NoteFavorites.countBy({ noteId: privateNote.id, userId: recipient.id }), 1);
	});

	it('checks reply visibility without requiring the reply relation to be loaded', async () => {
		assert.equal(await Notes.isVisibleForMe({ ...privateNote, visibility: 'followers', replyUserId: other.id, reply: null }, other.id), true);
		assert.equal(await Notes.isVisibleForMe({ ...privateNote, visibility: 'followers', replyUserId: null, reply: null }, other.id), false);
	});

	it('rejects another user’s import file in every user import endpoint', async () => {
		const id = genId();
		await DriveFiles.insert({ id, createdAt: new Date(), userId: owner.id, md5: '0'.repeat(32), name: 'import.csv', type: 'text/csv', size: 10, storedInternal: false, url: 'https://files.test/import.csv' });
		for (const endpoint of [importFollowing, importMuting, importBlocking, importLists]) {
			await assert.rejects(endpoint({ fileId: id }, other, null), { code: 'NO_SUCH_FILE' });
		}
	});

	it('denies unprivileged app tokens even when their owner is an administrator', async () => {
		const admin = { ...owner, isAdmin: true };
		const token = { permission: [] } as unknown as AccessToken;
		for (const endpoint of ['admin/admin/add', 'admin/admin/remove', 'admin/meta']) {
			await assert.rejects(call(endpoint, admin, token, { userId: other.id }), error => ['PERMISSION_DENIED', 'ACCESS_DENIED'].includes((error as any).code));
		}
		await assert.rejects(call('i', owner, token, {}), { code: 'PERMISSION_DENIED' });
		const result = await call('i', owner, { permission: ['read:account'] } as AccessToken, {});
		assert.equal((result as any).id, owner.id);
		assert.equal((result as any).token, undefined);
		assert.equal((await Users.findOneByOrFail({ id: other.id })).isAdmin, false);
		await assert.rejects(call('ap/get', other, null, { uri: `${config.url}/notes/${privateNote.id}` }), { code: 'ACCESS_DENIED' });
	});

	it('removes multipart files after authentication failure', async () => {
		const before = new Set(await readdir(tmpdir()));
		const form = new FormData();
		form.set('i', 'not-a-valid-token');
		form.set('file', new File(['test upload'], 'test.txt', { type: 'text/plain' }));
		const response = await fetch(`${baseUrl}/drive/files/create`, { method: 'POST', body: form });
		assert.equal(response.status, 403);
		await response.text();
		const leaked = (await readdir(tmpdir())).filter(name => !before.has(name) && /^[a-f0-9]{32}$/.test(name));
		assert.deepEqual(leaked, []);
	});

	it('deduplicates RSS fetches, rejects oversized feeds, and recovers after failure', async () => {
		let requests = 0;
		const feedServer = createServer((req, res) => {
			requests++;
			res.setHeader('Content-Type', 'application/rss+xml');
			res.end(req.url === '/large' ? 'x'.repeat(1024 * 1024 + 1) : '<rss version="2.0"><channel><title>Feed</title><link>https://feed.test/</link><description>Test</description></channel></rss>');
		});
		await new Promise<void>(resolve => feedServer.listen(0, '127.0.0.1', resolve));
		const address = feedServer.address();
		assert(address && typeof address !== 'string');
		const url = `http://127.0.0.1:${address.port}`;
		try {
			const responses = await Promise.all(Array.from({ length: 10 }, () => rss({ url }, null, null)));
			assert.equal(requests, 1);
			assert.equal((responses[0] as any).title, 'Feed');
			await assert.rejects(rss({ url: `${url}/large` }, null, null));
			assert.equal((await rss({ url }, null, null) as any).title, 'Feed');
			await assert.rejects(rss({ url: 'file:///etc/passwd' }, null, null), { code: 'INVALID_URL' });
		} finally {
			feedServer.closeAllConnections();
			await new Promise<void>(resolve => feedServer.close(() => resolve()));
		}
	});

	it('keeps chart aggregation values as data, including quotes and backslashes', async () => {
		const chart = new TestUniqueChart();
		const values = ["x'); SELECT 1; --", 'back\\slash', '"comma,value"', 'normal'];
		for (const value of [...values, values[0]]) await chart.uniqueIncrement(value);
		await chart.save();
		const data = await chart.getChart('hour', 1, null);
		assert.equal(data.foo[0], values.length);
		assert.equal(await Users.count(), 3);
	});

	it('rejects spoofed remote poll updates and accepts the owner', async () => {
		const remoteId = genId();
		const uri = 'https://remote.test/users/poller';
		await Users.insert({ id: remoteId, username: 'poller', usernameLower: 'poller', createdAt: new Date(), host: 'remote.test', uri });
		const noteId = genId();
		const noteUri = 'https://remote.test/notes/poll';
		await Notes.insert({ id: noteId, createdAt: new Date(), userId: remoteId, visibility: 'public', uri: noteUri, hasPoll: true });
		await Polls.insert({ noteId, userId: remoteId, noteVisibility: 'public', multiple: false, choices: ['yes'], votes: [0] });
		const resolver = new MockResolver();
		const question = { id: noteUri, type: 'Question', attributedTo: uri, oneOf: [{ name: 'yes', replies: { type: 'Collection', totalItems: 2 } }] };
		await assert.rejects(updateQuestion(question, { uri: 'https://evil.test/users/evil' } as any, resolver), /different user/);
		await assert.rejects(updateQuestion({ ...question, attributedTo: 'https://evil.test/users/evil' }, { uri: 'https://evil.test/users/evil' } as any, resolver), /different user/);
		assert.deepEqual((await Polls.findOneByOrFail({ noteId })).votes, [0]);
		assert.equal(await updateQuestion(question, { uri } as any, resolver), true);
		assert.deepEqual((await Polls.findOneByOrFail({ noteId })).votes, [2]);
	});

	it('rejects a valid assertion signed with another user’s registered security key', async () => {
		await UserProfiles.update({ userId: owner.id }, { twoFactorEnabled: true, usePasswordLessLogin: true });
		const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
		const rawKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
		const credential = Buffer.from('foreign-key');
		await UserSecurityKeys.insert({ id: credential.toString('hex'), userId: other.id, publicKey: rawKey.toString('hex'), name: 'other key', lastUsed: new Date() });
		const challengeId = genId();
		const clientData = { type: 'webauthn.get', origin: config.url, challenge: 'test-challenge' };
		const clientDataJSON = Buffer.from(JSON.stringify(clientData));
		const challenge = createHash('sha256').update(clientData.challenge).digest('hex');
		await AttestationChallenges.insert({ id: challengeId, userId: owner.id, challenge, createdAt: new Date(), registrationChallenge: false });
		const authenticatorData = Buffer.alloc(37);
		const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]), privateKey);
		const ctx = { set() {}, ip: '192.0.2.10', headers: {}, request: { body: { username: owner.username, password: '', credentialId: credential.toString('base64url'), challengeId, clientDataJSON: clientDataJSON.toString('hex'), authenticatorData: authenticatorData.toString('hex'), signature: signature.toString('hex') } }, status: 0, body: undefined as any };
		await signin(ctx as any);
		assert.equal(ctx.status, 403);
		assert.equal(ctx.body.error.id, '66269679-aeaf-4474-862b-eb761197e046');
		await UserProfiles.update({ userId: other.id }, { twoFactorEnabled: true, usePasswordLessLogin: true });
		await AttestationChallenges.insert({ id: challengeId, userId: other.id, challenge, createdAt: new Date(), registrationChallenge: false });
		ctx.request.body.username = other.username;
		ctx.ip = '192.0.2.11';
		await signin(ctx as any);
		assert.equal(ctx.status, 200);
		assert.equal(ctx.body.id, other.id);
	});

	describe('Streaming', () => {
		it('rejects application connections without read:account and accepts authorized ones', async () => {
			for (const allowed of [false, true]) {
				const token = `stream-token-${allowed}`;
				await AccessTokens.insert({ id: genId(), createdAt: new Date(), userId: owner.id, token, hash: token, permission: allowed ? ['read:account'] : [] });
				const socket = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/streaming?i=${token}`);
				const status = await new Promise<number>((resolve, reject) => {
					socket.once('open', () => { socket.close(); resolve(101); });
					socket.once('unexpected-response', (req, res) => { res.resume(); req.destroy(); resolve(res.statusCode!); });
					socket.once('error', reject);
				});
				assert.equal(status, allowed ? 101 : 403);
			}
		});

		function connection(user?: CacheableLocalUser) {
			const messages: any[] = [];
			const subscriber = new EventEmitter();
			const ws = new EventEmitter();
			(ws as any).send = (data: string) => messages.push(JSON.parse(data));
			const conn = new Connection(ws as any, subscriber, null, null);
			conn.user = user;
			return { conn, messages, subscriber };
		}

		it('filters private note updates while allowing owners and recipients', async () => {
			for (const [user, expected] of [[undefined, 0], [other, 0], [owner, 1], [recipient, 1]] as const) {
				const { conn, messages } = connection(user);
				await (conn as any).onNoteStreamMessage({ type: 'reacted', body: { ...privateNote, body: { userId: other.id } } });
				assert.equal(messages.length, expected);
				conn.dispose();
			}
		});

		it('requires an antenna owner and checks app channel permissions', async () => {
			const id = genId();
			await Antennas.insert({ id, createdAt: new Date(), userId: owner.id, name: 'private', src: 'all', withFile: false, notify: false });
			for (const [user, expected] of [[undefined, 0], [other, 0], [owner, 1]] as const) {
				const { conn, subscriber } = connection(user);
				const channel = new AntennaChannel('antenna', conn);
				await channel.init({ antennaId: id });
				assert.equal(subscriber.listenerCount(`antennaStream:${id}`), expected);
				channel.dispose();
				conn.token = { permission: [] } as unknown as AccessToken;
				conn.connectChannel('home', {}, 'homeTimeline');
				assert.equal((conn as any).channels.length, 0);
				conn.dispose();
			}
		});

		it('caps subscriptions and removes them on disconnect', () => {
			const { conn, subscriber } = connection();
			for (let i = 0; i < 1600; i++) (conn as any).onSubscribeNote({ id: String(i) });
			assert.equal((conn as any).subscribingNotes.size, 1536);
			assert.equal(subscriber.listenerCount('noteStream:0'), 0);
			conn.dispose();
			assert.equal(subscriber.listenerCount('noteStream:1599'), 0);
		});

		it('cleans up a channel whose initialization finishes after disconnect', async () => {
			const { conn, subscriber } = connection(owner);
			conn.connectChannel('late', {}, 'localTimeline');
			conn.dispose();
			await new Promise(resolve => setTimeout(resolve, 50));
			assert.equal(subscriber.listenerCount('notesStream'), 0);
		});

		it('does not send private hashtag matches or leak private reply text', async () => {
			const { conn, messages } = connection();
			const channel = new HashtagChannel('tag', conn);
			await channel.init({ q: [['test']] });
			await (channel as any).onNote({ ...privateNote, tags: ['test'] });
			assert.equal(messages.length, 0);
			const note = await Notes.pack(publicNote.id, null, { detail: true });
			await (channel as any).onNote({ ...note, tags: ['test'], replyId: privateNote.id, reply: { text: 'secret' } });
			assert.equal(messages.length, 1);
			assert.equal(messages[0].body.body.reply.text, null);
			channel.dispose();
			conn.dispose();
		});

		it('handles replies on an anonymous local timeline', async () => {
			const { conn } = connection();
			const channel = new LocalTimelineChannel('local', conn);
			const note = await Notes.pack(publicNote.id, null, { detail: true });
			await (channel as any).onNote({ ...note, reply: { userId: other.id } });
			channel.dispose();
			conn.dispose();
		});
	});

	it('requires a string confirmation code and preserves pending registrations on failure', async () => {
		const code = 'pending-confirmation-code';
		const username = 'pendingvictim';
		await UserPendings.insert({ id: genId(), createdAt: new Date(), code, username, email: 'pending@example.test', password: await bcrypt.hash('test-password', 4) });
		for (const body of [{}, { code: null }, { code: 123 }, { code: {} }, { code: '' }, { code: 'wrong-code' }]) {
			const response = await fetch(`${baseUrl}/signup-pending`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
			assert.equal(response.status, 400);
			await response.text();
			assert.equal(await Users.countBy({ username }), 0);
			assert.equal(await UserPendings.countBy({ code }), 1);
		}
		const response = await fetch(`${baseUrl}/signup-pending`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
		assert.equal(response.status, 200);
		await response.text();
		const user = await Users.findOneByOrFail({ username });
		assert.equal((await UserProfiles.findOneByOrFail({ userId: user.id })).emailVerified, true);
	});

	it('allows only one concurrent signup per invitation code', async () => {
		const meta = await fetchMeta(true);
		await Metas.update(meta.id, { disableRegistration: true, emailRequiredForSignup: false });
		const invitationCode = 'single-use-invitation';
		await RegistrationTickets.insert({ id: genId(), createdAt: new Date(), code: invitationCode });
		const before = await Users.count();
		try {
			const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(`${baseUrl}/signup`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username: `invited${i}`, password: 'test-password', invitationCode }),
			})));
			assert.deepEqual(responses.map(r => r.status).sort(), [200, 400, 400, 400, 400, 400, 400, 400]);
			await Promise.all(responses.map(r => r.text()));
			assert.equal(await Users.count(), before + 1);
			assert.equal(await RegistrationTickets.countBy({ code: invitationCode }), 0);
		} finally {
			await Metas.update(meta.id, { disableRegistration: meta.disableRegistration, emailRequiredForSignup: meta.emailRequiredForSignup });
			await fetchMeta(true);
		}
	});

	it('filters federation follow lists by visibility before pagination', async () => {
		const host = 'follow-visibility.test';
		const remoteId = genId();
		await Users.insert({ id: remoteId, createdAt: new Date(), username: 'remote', usernameLower: 'remote', host });
		await UserProfiles.insert({ userId: remoteId });
		const followingId = genId();
		const followersId = genId();
		await Followings.insert([
			{ id: followingId, createdAt: new Date(), followerId: owner.id, followeeId: remoteId, followerHost: host },
			{ id: followersId, createdAt: new Date(), followerId: remoteId, followeeId: owner.id, followeeHost: host },
			{ id: genId(), createdAt: new Date(), followerId: recipient.id, followeeId: owner.id },
		]);
		try {
			for (const visibility of ['public', 'followers', 'private'] as const) {
				await UserProfiles.update({ userId: owner.id }, { ffVisibility: visibility });
				for (const [endpoint, id] of [[federationFollowing, followingId], [federationFollowers, followersId]] as const) {
					for (const viewer of [null, other, owner, recipient, { ...other, isModerator: true }, { ...other, isAdmin: true }]) {
						const allowed = visibility === 'public' || viewer?.id === owner.id || viewer?.isModerator || viewer?.isAdmin || (visibility === 'followers' && viewer?.id === recipient.id);
						const result = await endpoint({ host, limit: 1 }, viewer, null);
						assert.deepEqual(result.map((r: any) => r.id), allowed ? [id] : [], `${visibility}, ${viewer?.username}`);
					}
				}
			}
			const publicId = genId(new Date(Date.now() - 1000));
			await Followings.insert({ id: publicId, createdAt: new Date(), followerId: other.id, followeeId: remoteId, followerHost: host });
			const result = await federationFollowing({ host, limit: 1 }, null, null);
			assert.deepEqual(result.map((r: any) => r.id), [publicId]);
		} finally {
			await UserProfiles.update({ userId: owner.id }, { ffVisibility: 'public' });
			await Followings.delete({ followerId: recipient.id, followeeId: owner.id });
			await Users.delete(remoteId);
		}
	});

	it('bounds hashtag normalization without changing full-text normalization', async () => {
		assert.equal(normalizeTag('Ｍｉｓｓｋｅｙ'), 'misskey');
		assert.equal(normalizeTag('Ａ'.repeat(257)), 'ａ'.repeat(257));
		assert.equal(normalizeForSearch('Ａ'.repeat(257)), 'a'.repeat(257));
		const tag = 'x'.repeat(129);
		for (const endpoint of [hashtagUsers, hashtagShow, searchByTag]) {
			await assert.rejects(endpoint({ tag }, null, null), { code: 'INVALID_PARAM' });
		}
		await assert.rejects(searchByTag({ query: [[tag]] }, null, null), { code: 'INVALID_PARAM' });
		await Notes.update(publicNote.id, { tags: ['misskey'] });
		assert.deepEqual((await searchByTag({ tag: 'Ｍｉｓｓｋｅｙ' }, null, null)).map((n: any) => n.id), [publicNote.id]);
		const subscriber = new EventEmitter();
		const sent: any[] = [];
		const connection = { subscriber, user: null, muting: new Set(), blocking: new Set(), cacheNote() {}, sendMessageToWs: (...args: any[]) => sent.push(args) };
		const invalid = new HashtagChannel('invalid', connection as any);
		await invalid.init({ q: [[tag]] });
		assert.equal(subscriber.listenerCount('notesStream'), 0);
		const valid = new HashtagChannel('valid', connection as any);
		await valid.init({ q: [['Ｍｉｓｓｋｅｙ']] });
		await (valid as any).onNote({ ...publicNote, tags: ['misskey'] });
		assert.equal(sent.length, 1);
		valid.dispose();
	});

	it('rejects recursive media requests before downloading while serving normal images', async () => {
		const image = await readFile(new URL('./resources/with-alpha.png', import.meta.url));
		let downloads = 0;
		const origin = createServer((_req, res) => { downloads++; res.setHeader('Content-Type', 'image/png'); res.end(image); });
		await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
		const address = origin.address();
		assert(address && typeof address !== 'string');
		const app = new Koa();
		app.use(proxyMedia);
		const proxy = createServer(app.callback());
		await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
		const proxyAddress = proxy.address();
		assert(proxyAddress && typeof proxyAddress !== 'string');
		const url = `http://127.0.0.1:${proxyAddress.port}/?url=${encodeURIComponent(`http://127.0.0.1:${address.port}/image.png`)}`;
		try {
			for (const [agent, status] of [['', 400], ['Misskey/12.119.2', 403], ['mIsSkEy/2026', 403]] as const) {
				const response = await fetch(url, { headers: { 'User-Agent': agent } });
				assert.equal(response.status, status);
				await response.text();
			}
			assert.equal(downloads, 0);
			const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
			assert.equal(response.status, 200);
			assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
			assert.equal(downloads, 1);
		} finally {
			for (const server of [proxy, origin]) {
				server.closeAllConnections();
				await new Promise<void>(resolve => server.close(() => resolve()));
			}
		}
	});

	it('wraps every preview image URL, including non-HTTP schemes', async () => {
		const thumbnail = "data:'); color:red;/*";
		const icon = 'gemini://preview.test/icon';
		const origin = createServer((_req, res) => {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ url: 'https://preview.test/', title: 'Preview', thumbnail, icon, player: { url: null } }));
		});
		await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
		const address = origin.address();
		assert(address && typeof address !== 'string');
		const meta = await fetchMeta(true);
		await Metas.update(meta.id, { summalyProxy: `http://127.0.0.1:${address.port}/` });
		await fetchMeta(true);
		try {
			const ctx = { query: { url: 'https://preview.test/' }, set() {}, body: undefined as any };
			await urlPreviewHandler(ctx as any);
			for (const [name, value] of [['thumbnail', thumbnail], ['icon', icon]]) {
				const url = new URL(ctx.body[name]);
				assert.equal(url.origin, config.url);
				assert.equal(url.pathname, '/proxy/preview.webp');
				assert.equal(url.searchParams.get('url'), value);
			}
		} finally {
			await Metas.update(meta.id, { summalyProxy: meta.summalyProxy });
			await fetchMeta(true);
			origin.closeAllConnections();
			await new Promise<void>(resolve => origin.close(() => resolve()));
		}
	});

	it('rejects spoofed original links on remote profiles and notes', async () => {
		const resolver = new MockResolver();
		const id = 'https://original-link.test/users/alice';
		const actor = { id, type: 'Person', preferredUsername: 'alice', inbox: `${id}/inbox`, outbox: `${id}/outbox`, url: 'https://unrelated.test/@alice' };
		await resolver._register(id, actor);
		await assert.rejects(createPerson(id, resolver), /host mismatch/);
		assert.equal(await Users.countBy({ uri: id }), 0);
		actor.url = 'https://original-link.test/@alice';
		await resolver._register(id, actor);
		const person = await createPerson(id, resolver);
		await assert.rejects(updatePerson(id, resolver, { ...actor, url: 'https://unrelated.test/@alice' }), /host mismatch/);
		assert.equal((await UserProfiles.findOneByOrFail({ userId: person.id })).url, actor.url);
		const post = { id: 'https://original-link.test/notes/one', type: 'Note', attributedTo: id, to: 'https://www.w3.org/ns/activitystreams#Public', content: 'test', url: 'https://unrelated.test/notes/one' };
		await assert.rejects(createNote(post, resolver, true), /host mismatch/);
		assert.equal(await Notes.countBy({ uri: post.id }), 0);
		post.url = 'https://original-link.test/@alice/one';
		assert.equal((await createNote(post, resolver, true))?.url, post.url);
	});
});
