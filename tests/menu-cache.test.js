'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, FakeElement, loadMenu } = require('./helpers');

test('three active tab levels remain in parent, child, grandchild order', () => {
	const container = new FakeElement('div', { id: 'tabmenu' });
	const document = {
		querySelector: (selector) => selector === '#tabmenu' ? container : null,
		documentElement: new FakeElement('html'),
		getElementById: () => null
	};
	const L = {
		env: { dispatchpath: ['admin', 'status', 'unused', 'parent', 'child', 'grandchild'], requestpath: [] },
		url: (...parts) => parts.join('/')
	};
	const api = loadMenu({ document, L });
	const tree = {
		children: [{
			name: 'parent', title: 'Parent', children: [{
				name: 'child', title: 'Child', children: [{
					name: 'grandchild', title: 'Grandchild', children: []
				}]
			}]
		}]
	};

	api.renderTabMenu(tree, 'admin/status');
	const tabs = container.children.filter((node) => node.tagName === 'ul');
	assert.equal(tabs.length, 3);
	assert.equal(new Set(tabs).size, 3, 'no list is duplicated');
	assert.deepEqual(tabs.map((ul) => ul.children[0].textContent), ['Parent', 'Child', 'Grandchild']);
});

function loadCacheHandler() {
	const filename = path.join(ROOT, 'root/usr/share/ucode/luci-round/round-cache.uc');
	let source = fs.readFileSync(filename, 'utf8');
	source = source.replace(/^\{%\s*$/m, '').replace(/^%\}\s*$/m, '');
	source = source.replace(
		"import { readfile, realpath, stat } from 'fs';",
		'const { readfile, realpath, stat } = fsMock;'
	);
	const files = {
		'/www/luci-static/round/cascade.css': { mtime: 100, content: 'old' }
	};
	const fsMock = {
		realpath(value) {
			if (value === '/www/luci-static/round' || files[value])
				return value;
			return null;
		},
		stat(value) {
			const file = files[value];
			return file ? { type: 'file', mtime: file.mtime, size: file.content.length } : null;
		},
		readfile(value) {
			return files[value] ? files[value].content : null;
		}
	};
	const context = {
		fsMock,
		substr: (value, start, count) => String(value).substr(start, count),
		length: (value) => value.length,
		index: (value, needle) => Array.isArray(value) ? value.indexOf(needle) : String(value).indexOf(needle),
		split: (value, separator) => String(value).split(separator),
		replace: (value, pattern, replacement) => String(value).replace(pattern, replacement),
		gmtime(timestamp) {
			const date = new Date(timestamp * 1000);
			return {
				wday: date.getUTCDay(),
				mday: date.getUTCDate(),
				mon: date.getUTCMonth() + 1,
				year: date.getUTCFullYear(),
				hour: date.getUTCHours(),
				min: date.getUTCMinutes(),
				sec: date.getUTCSeconds()
			};
		},
		sprintf(format, ...args) {
			let index = 0;
			return format.replace(/%0?(\d+)?([sd])/g, (match, width, kind) => {
				const value = args[index++];
				if (kind === 's')
					return String(value);
				const result = String(Math.trunc(Number(value)));
				return width ? result.padStart(Number(width), '0') : result;
			});
		}
	};
	context.global = context;
	vm.createContext(context);
	vm.runInContext(source, context, { filename });

	return {
		files,
		request({ query, headers = {}, method = 'GET' } = {}) {
			const output = [];
			context.uhttpd = { send: (value) => output.push(value) };
			context.handle_request({
				REQUEST_METHOD: method,
				DOCUMENT_ROOT: '/www',
				SCRIPT_NAME: '/luci-static/round',
				PATH_INFO: '/cascade.css',
				QUERY_STRING: query,
				headers
			});
			return output;
		}
	};
}

function header(output, name) {
	const match = String(output[0]).match(new RegExp(`\\r\\n${name}: ([^\\r]+)`));
	return match && match[1];
}

test('only versioned asset URLs receive immutable year-long caching', () => {
	const handler = loadCacheHandler();
	for (const query of [undefined, '', 'foo=1', 'v=', 'foo=v=1']) {
		const output = handler.request({ query });
		assert.match(output[0], /Status: 200 OK/);
		assert.equal(header(output, 'Cache-Control'), 'public, no-cache');
		assert.ok(header(output, 'ETag'));
		assert.ok(header(output, 'Last-Modified'));
	}
	for (const query of ['v=20', 'x=1&v=20&y=2', 'v=abc']) {
		const output = handler.request({ query });
		assert.equal(header(output, 'Cache-Control'), 'public, max-age=31536000, immutable');
	}
});

test('plain URLs revalidate with 304 and fetch changed content after an upgrade', () => {
	const handler = loadCacheHandler();
	const first = handler.request();
	const etag = header(first, 'ETag');
	const notModified = handler.request({ headers: { 'if-none-match': etag } });
	assert.match(notModified[0], /Status: 304 Not Modified/);
	assert.equal(header(notModified, 'Cache-Control'), 'public, no-cache');

	handler.files['/www/luci-static/round/cascade.css'] = { mtime: 200, content: 'new' };
	const upgraded = handler.request({ headers: { 'if-none-match': etag } });
	assert.match(upgraded[0], /Status: 200 OK/);
	assert.equal(header(upgraded, 'Cache-Control'), 'public, no-cache');
	assert.equal(upgraded[1], 'new');
	assert.notEqual(header(upgraded, 'ETag'), etag);
});
