import speakeasy from 'speakeasy';
import type Redis from 'ioredis';

export async function verifyTotp(redis: Pick<Redis, 'set'>, userId: string, secret: string, token: string, time = Math.floor(Date.now() / 1000)): Promise<boolean> {
	token = token.trim();
	if (!/^\d{6}$/.test(token)) return false;
	const result = speakeasy.totp.verifyDelta({ secret, encoding: 'base32', token, time, window: 1 });
	if (result == null) return false;
	const step = Math.floor(time / 30) + result.delta;
	return await redis.set(`2fa:used:${userId}:${step}`, token, 'EX', 90, 'NX') === 'OK';
}
