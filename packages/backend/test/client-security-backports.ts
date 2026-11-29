import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

describe('Client security backports', () => {
	let vite: any;
	let theme: any;
	let dom: JSDOM;
	const originalWindow = (globalThis as any).window;
	const originalDocument = (globalThis as any).document;

	before(async () => {
		const clientRequire = createRequire(new URL('../../client/package.json', import.meta.url));
		const { createServer } = clientRequire('vite');
		const root = fileURLToPath(new URL('../../client', import.meta.url));
		vite = await createServer({ root, configFile: `${root}/vite.config.ts`, server: { middlewareMode: true }, logLevel: 'error' });
		dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
		(globalThis as any).window = dom.window;
		(globalThis as any).document = dom.window.document;
		theme = await vite.ssrLoadModule('/src/scripts/theme.ts');
	});

	after(async () => {
		await vite?.close();
		dom?.window.close();
		(globalThis as any).window = originalWindow;
		(globalThis as any).document = originalDocument;
	});

	it('applies every built-in theme including v12 internal color properties', async () => {
		for (const value of await theme.getBuiltinThemes()) {
			theme.applyTheme(value, false);
			assert.notEqual(dom.window.document.documentElement.style.getPropertyValue('--bg'), '', value.name);
			assert.notEqual(dom.window.document.documentElement.style.getPropertyValue('--X2'), '', value.name);
		}
	});

	it('rejects cyclic and excessively deep references', () => {
		for (const props of [{ bg: '@fg', fg: '@bg' }, { bg: ':alpha<0.5<@bg' }, { bg: ':alpha<0.5<'.repeat(20) + '#fff' }]) {
			assert.throws(() => theme.applyTheme({ id: 'test', name: 'test', author: 'test', props }, false), /reference/i);
		}
	});

	it('does not install arbitrary CSS property names from a theme', () => {
		theme.applyTheme({ id: 'test', name: 'test', author: 'test', props: { bg: '#fff', unexpected: '#000' } }, false);
		assert.equal(dom.window.document.documentElement.style.getPropertyValue('--unexpected'), '');
	});
});
