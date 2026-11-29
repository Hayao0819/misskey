import * as http from 'node:http';
import * as https from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import ipaddr from 'ipaddr.js';

declare module 'node:http' {
	interface Agent {
		createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): Socket;
	}
}

export function isBlockedAddress(address: string, allowedNetworks: string[]): boolean {
	const ip = ipaddr.process(address);
	for (const network of allowedNetworks) {
		const cidr = ipaddr.parseCIDR(network);
		if (ip.kind() === cidr[0].kind() && ip.match(cidr)) return false;
	}
	return ip.range() !== 'unicast';
}

function protect(socket: Socket, allowedNetworks: string[]): Socket {
	socket.prependOnceListener('connect', () => {
		if (!socket.remoteAddress || isBlockedAddress(socket.remoteAddress, allowedNetworks)) {
			socket.destroy(new Error('Blocked private address'));
		}
	});
	return socket;
}

export class ProtectedHttpAgent extends http.Agent {
	constructor(private allowedNetworks: string[], options?: http.AgentOptions) {
		super(options);
	}

	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): Socket {
		return protect(super.createConnection(options, callback), this.allowedNetworks);
	}
}

export class ProtectedHttpsAgent extends https.Agent {
	constructor(private allowedNetworks: string[], options?: https.AgentOptions) {
		super(options);
	}

	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): Socket {
		return protect(super.createConnection(options, callback), this.allowedNetworks);
	}
}
