import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

	it('keeps lookalike hosts external and preserves local URL paths', async () => {
		const { maybeMakeRelative } = await vite.ssrLoadModule('/src/scripts/url.ts');
		const base = 'https://social.test';
		assert.equal(maybeMakeRelative(`${base}/notes/one?q=1#reply`, base), '/notes/one?q=1#reply');
		for (const url of ['https://social.test.evil.test/one', 'https://social.test@evil.test/one', 'http://social.test/one']) {
			assert.equal(maybeMakeRelative(url, base), url);
		}
		assert.equal(maybeMakeRelative('invalid URL', base), '');
	});

	it('does not turn remote image URLs into additional CSS declarations', async () => {
		const clientRequire = createRequire(new URL('../../client/package.json', import.meta.url));
		const vue = clientRequire('vue');
		const { parse } = clientRequire('@vue/compiler-sfc');
		const saved = new Map(['SVGElement', 'Element'].map(key => [key, (globalThis as any)[key]]));
		for (const key of saved.keys()) (globalThis as any)[key] = (dom.window as any)[key];
		try {
			for (const path of ['components/MkUrlPreview.vue', 'components/MkUserInfo.vue', 'components/MkUserPreview.vue', 'components/MkPagePreview.vue', 'widgets/photos.vue']) {
				const source = await readFile(new URL(`../../client/src/${path}`, import.meta.url), 'utf8');
				const { descriptor } = parse(source);
				const binding = descriptor.template.content.match(/:style="[^"]*background(?:Image|-image)[^"]*"/)?.[0];
				assert(binding, path);
				for (const url of ['https://images.test/image.png', "x'); color:red; background-image:url('x", 'x); color:red; background-image:url(x']) {
					const container = dom.window.document.createElement('div');
					const app = vue.createApp({
						data: () => ({ thumbnail: path === 'widgets/photos.vue' ? () => url : url, image: {}, user: { bannerUrl: url }, page: { eyeCatchingImage: { thumbnailUrl: url } } }),
						render: vue.compile(`<div ${binding}></div>`),
					});
					app.mount(container);
					const style = (container.firstElementChild as HTMLElement).style;
					assert.equal(style.color, '', `${path}: ${url}`);
					if (url.startsWith('https:')) assert.notEqual(style.backgroundImage, '', path);
					app.unmount();
				}
			}
		} finally {
			for (const [key, value] of saved) (globalThis as any)[key] = value;
		}
	});
});
