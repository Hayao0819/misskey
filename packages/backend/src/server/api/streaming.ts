import * as http from 'node:http';
import { EventEmitter } from 'events';
import * as websocket from 'websocket';

import qs from 'qs';
import { Users } from '@/models/index.js';
import { subsdcriber as redisClient } from '../../db/redis.js';
import MainStreamConnection from './stream/index.js';
import authenticate from './authenticate.js';

export const initializeStreamingServer = (server: http.Server) => {
	// Init websocket server
	const ws = new websocket.server({
		httpServer: server,
	});

	ws.on('request', async (request) => {
		const q = qs.parse(request.resourceURL.query as string);

		let user: Awaited<ReturnType<typeof authenticate>>[0];
		let app: Awaited<ReturnType<typeof authenticate>>[1];
		try {
			[user, app] = await authenticate(q.i as string);
		} catch {
			request.reject(401);
			return;
		}
		if (app && !app.permission.includes('read:account')) {
			request.reject(403);
			return;
		}

		if (user?.isSuspended) {
			request.reject(400);
			return;
		}

		const connection = request.accept();

		const ev = new EventEmitter();

		async function onRedisMessage(_: string, data: string) {
			const parsed = JSON.parse(data);
			ev.emit(parsed.channel, parsed.message);
		}

		redisClient.on('message', onRedisMessage);

		const main = new MainStreamConnection(connection, ev, user, app);

		const intervalId = user ? setInterval(() => {
			Users.update(user!.id, {
				lastActiveDate: new Date(),
			});
		}, 1000 * 60 * 5) : null;
		if (user) {
			Users.update(user!.id, {
				lastActiveDate: new Date(),
			});
		}

		connection.once('close', () => {
			ev.removeAllListeners();
			main.dispose();
			redisClient.off('message', onRedisMessage);
			if (intervalId) clearInterval(intervalId);
		});

		connection.on('message', async (data) => {
			if (data.type === 'utf8' && data.utf8Data === 'ping') {
				connection.send('pong');
			}
		});
	});
};
