import * as crypto from 'node:crypto';
import jsonld from 'jsonld';
import { CONTEXTS } from './contexts.js';
import { getResponse } from '@/misc/fetch.js';
import { validateContentTypeSetAsJsonLD } from './validator.js';

// RsaSignature2017 based from https://github.com/transmute-industries/RsaSignature2017

export class LdSignature {
	public debug = false;
	public preLoad = true;
	public loderTimeout = 5000;
	private frozen = false;
	private cache = new Map<string, Promise<any>>();

	constructor() {
	}

	public async signRsaSignature2017(data: any, privateKey: string, creator: string, domain?: string, created?: Date): Promise<any> {
		const options = {
			type: 'RsaSignature2017',
			creator,
			domain,
			nonce: crypto.randomBytes(16).toString('hex'),
			created: (created || new Date()).toISOString(),
		} as {
			type: string;
			creator: string;
			domain?: string;
			nonce: string;
			created: string;
		};

		if (!domain) {
			delete options.domain;
		}

		const toBeSigned = await this.createVerifyData(data, options);

		const signer = crypto.createSign('sha256');
		signer.update(toBeSigned);
		signer.end();

		const signature = signer.sign(privateKey);

		return {
			...data,
			signature: {
				...options,
				signatureValue: signature.toString('base64'),
			},
		};
	}

	public async verifyRsaSignature2017(data: any, publicKey: string): Promise<boolean> {
		const toBeSigned = await this.createVerifyData(data, data.signature);
		const verifier = crypto.createVerify('sha256');
		verifier.update(toBeSigned);
		return verifier.verify(publicKey, data.signature.signatureValue, 'base64');
	}

	public async createVerifyData(data: any, options: any) {
		const transformedOptions = {
			...options,
			'@context': 'https://w3id.org/identity/v1',
		};
		delete transformedOptions['type'];
		delete transformedOptions['id'];
		delete transformedOptions['signatureValue'];
		const canonizedOptions = await this.normalize(transformedOptions);
		const optionsHash = this.sha256(canonizedOptions);
		const transformedData = { ...data };
		delete transformedData['signature'];
		const cannonidedData = await this.normalize(transformedData);
		if (this.debug) console.debug(`cannonidedData: ${cannonidedData}`);
		const documentHash = this.sha256(cannonidedData);
		const verifyData = `${optionsHash}${documentHash}`;
		return verifyData;
	}

	public async normalize(data: any) {
		const customLoader = this.getLoader();
		return await jsonld.normalize(data, {
			documentLoader: customLoader,
		});
	}

	public freeze(): void {
		this.frozen = true;
	}

	public checkForForbiddenDirectives(value: unknown): void {
		if (value == null || typeof value !== 'object') return;
		for (const [key, item] of Object.entries(value)) {
			if (['@graph', '@reverse', '@included'].includes(key)) throw new Error(`Forbidden directive: ${key}`);
			this.checkForForbiddenDirectives(item);
		}
	}

	public async compact(data: any, context: any): Promise<any> {
		return await jsonld.compact(data, context, { documentLoader: this.getLoader() });
	}

	private getLoader() {
		return async (url: string): Promise<any> => {
			if (!/^https?:\/\//.test(url)) throw new Error('Invalid context URL');
			if (this.preLoad && Object.hasOwn(CONTEXTS, url)) {
				return { contextUrl: null, document: CONTEXTS[url], documentUrl: url };
			}
			const cached = this.cache.get(url);
			if (cached) return cached;
			if (this.frozen || this.cache.size >= 256) throw new Error('Context cache is frozen or full');
			const document = this.fetchDocument(url).then(document => {
				this.checkForForbiddenDirectives(document);
				return { contextUrl: null, document, documentUrl: url };
			});
			this.cache.set(url, document);
			return document;
		};
	}

	private async fetchDocument(url: string) {
		const res = await getResponse({
			url,
			method: 'GET',
			headers: { Accept: 'application/ld+json, application/json' },
			timeout: this.loderTimeout,
			size: 1024 * 1024,
		});
		validateContentTypeSetAsJsonLD(res);
		return await res.json();
	}

	public sha256(data: string): string {
		const hash = crypto.createHash('sha256');
		hash.update(data);
		return hash.digest('hex');
	}
}
