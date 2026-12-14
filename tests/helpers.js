'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

if (!String.prototype.format) {
	Object.defineProperty(String.prototype, 'format', {
		configurable: true,
		value: function (...args) {
			let i = 0;
			return String(this).replace(/%(%|[sd])/g, (match, kind) => {
				if (kind === '%')
					return '%';
				return String(args[i++]);
			});
		}
	});
}

class FakeElement {
	constructor(tagName, attrs = {}) {
		this.tagName = String(tagName).toLowerCase();
		this.attributes = {};
		this.children = [];
		this.parentNode = null;
		this.style = {};
		this.clientWidth = 0;
		this.clientHeight = 0;
		this.offsetWidth = 150;
		this._textContent = '';
		this.value = '';
		if (this.tagName === 'select')
			this.options = this.children;
		for (const [key, value] of Object.entries(attrs || {}))
			this.setAttribute(key, value);
	}

	set textContent(value) {
		this._textContent = String(value);
		if (value === '') {
			for (const child of this.children)
				if (child.parentNode === this)
					child.parentNode = null;
			this.children.length = 0;
		}
	}

	get textContent() {
		return this._textContent + this.children.map((child) => child.textContent || '').join('');
	}

	setAttribute(name, value) {
		this.attributes[name] = String(value);
		if (name === 'value')
			this.value = String(value);
	}

	getAttribute(name) {
		return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
	}

	appendChild(child) {
		if (child == null)
			return child;
		if (typeof child !== 'object')
			child = { textContent: String(child), parentNode: null, tagName: '#text', children: [] };
		if (child.parentNode && Array.isArray(child.parentNode.children)) {
			const siblings = child.parentNode.children;
			const oldIndex = siblings.indexOf(child);
			if (oldIndex >= 0)
				siblings.splice(oldIndex, 1);
		}
		child.parentNode = this;
		this.children.push(child);
		return child;
	}

	matches(selector) {
		if (selector.startsWith('#'))
			return this.getAttribute('id') === selector.slice(1);
		if (selector.startsWith('.')) {
			const classes = (this.getAttribute('class') || '').split(/\s+/);
			return classes.includes(selector.slice(1));
		}
		const parts = selector.split('.');
		return this.tagName === parts[0] && parts.slice(1).every((name) =>
			(this.getAttribute('class') || '').split(/\s+/).includes(name));
	}

	querySelector(selector) {
		for (const child of this.children) {
			if (typeof child.matches !== 'function')
				continue;
			if (child.matches(selector))
				return child;
			const hit = child.querySelector(selector);
			if (hit)
				return hit;
		}
		return null;
	}

	getBoundingClientRect() {
		return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
	}

	addEventListener() {}
}

function E(tag, attrs = {}, children = []) {
	if (Array.isArray(tag))
		return new FakeElement('fragment');
	const el = new FakeElement(tag, attrs);
	for (const child of Array.isArray(children) ? children : [children])
		if (child != null)
			el.appendChild(child);
	return el;
}

function defaultRpcResult(declaration) {
	if (declaration.expect && Object.hasOwn(declaration.expect, 'result'))
		return declaration.expect.result;
	if (declaration.expect && Object.hasOwn(declaration.expect, ''))
		return declaration.expect[''];
	return {};
}

function loadDashboard(options = {}) {
	const source = fs.readFileSync(path.join(ROOT, 'htdocs/luci-static/resources/view/round/dashboard.js'), 'utf8');
	const rpcImplementations = options.rpc || {};
	const rpc = {
		declare(declaration) {
			const key = `${declaration.object}.${declaration.method}`;
			return (...args) => Promise.resolve().then(() => {
				if (Object.hasOwn(rpcImplementations, key)) {
					const implementation = rpcImplementations[key];
					return typeof implementation === 'function' ? implementation(...args) : implementation;
				}
				return defaultRpcResult(declaration);
			});
		}
	};
	const document = options.document || {
		createElementNS: (namespace, name) => new FakeElement(name),
		getElementById: () => null,
		querySelector: () => null
	};
	const L = {
		resolveDefault: (value, fallback) => Promise.resolve(value).then(
			(result) => result == null ? fallback : result,
			() => fallback
		)
	};
	const factory = new Function(
		'baseclass', 'rpc', 'fs', 'network', 'poll', 'document', 'E', 'L', '_',
		source
	);
	const api = factory(
		{ extend: (value) => value },
		rpc,
		options.fs || { read: () => Promise.resolve('') },
		options.network || {},
		{ add: () => {} },
		document,
		E,
		L,
		(value) => value
	);
	return api;
}

function dashboardInstance(api, overrides = {}) {
	return Object.assign(Object.create(api), {
		prevNet: null,
		prevAt: 0,
		history: [],
		iface: 'all',
		lastNames: []
	}, overrides);
}

function loadMenu(options = {}) {
	const source = fs.readFileSync(path.join(ROOT, 'htdocs/luci-static/resources/menu-round.js'), 'utf8');
	const factory = new Function('baseclass', 'ui', 'document', 'E', 'L', '_', 'window', 'localStorage', source);
	return factory(
		{ extend: (value) => value },
		options.ui || { menu: { getChildren: (node) => node.children || [] } },
		options.document,
		E,
		options.L || { env: { dispatchpath: [], requestpath: [] }, url: (...parts) => parts.join('/') },
		(value) => value,
		{ innerWidth: 1024 },
		{ getItem: () => null, setItem: () => {} }
	);
}

module.exports = {
	ROOT,
	FakeElement,
	E,
	loadDashboard,
	dashboardInstance,
	loadMenu
};
