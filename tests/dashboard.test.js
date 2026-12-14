'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
	FakeElement,
	E,
	loadDashboard,
	dashboardInstance
} = require('./helpers');

function device(rx, tx = rx, extra = {}) {
	return { type: 'Network device', present: true, statistics: { rx_bytes: rx, tx_bytes: tx }, ...extra };
}

function networkInterface({ name = 'wan', up = true, metric = 0, v4 = [], v6 = [] } = {}) {
	return {
		getName: () => name,
		isUp: () => up,
		getMetric: () => metric,
		getIPAddrs: () => v4,
		getIP6Addrs: () => v6
	};
}

function selectWith(names) {
	const select = new FakeElement('select');
	for (const name of names)
		select.appendChild(E('option', { value: name }, name));
	select.value = names[0] || 'all';
	return select;
}

function refreshHarness({ rpc = {}, network = {}, interfaces = ['all'] } = {}) {
	const api = loadDashboard({ rpc, network });
	const select = selectWith(interfaces);
	const dash = {
		querySelector: (selector) => selector === '#round-dash-iface' ? select : null
	};
	const instance = dashboardInstance(api, { dash });
	const gauges = {};
	const overviews = {};
	const traffic = [];
	instance.readCpu = async () => ({ pct: 0, cores: 1 });
	instance.readDisk = async () => ({ total: 0, used: 0 });
	instance.readWifi = async () => ({ ssid: '—', count: '—' });
	instance.setGauge = (key, label, value, sub, pct) => {
		gauges[key] = { label, value, sub, pct };
	};
	instance.setOverview = (key, value, sub) => {
		overviews[key] = { value, sub };
	};
	instance.renderTraffic = (value) => traffic.push(value);
	return { instance, select, gauges, overviews, traffic };
}

test('fallback getNetworkDevices counts a bridge only once', async () => {
	const fallback = {
		'br-lan': device(100, 200, { bridge: true, ports: ['eth0', 'wlan0'] }),
		eth0: device(1000, 2000),
		wlan0: device(3000, 4000)
	};
	const api = loadDashboard({
		rpc: {
			'network.device.status': () => Promise.reject(new Error('primary unavailable')),
			'luci-rpc.getNetworkDevices': fallback
		}
	});
	const instance = dashboardInstance(api);
	const devs = await instance.readDevs();
	const counted = instance.countable(devs);

	assert.deepEqual(Object.keys(counted.all), ['br-lan']);
	assert.deepEqual(counted.listed, ['br-lan', 'eth0', 'wlan0']);
	assert.deepEqual(instance.pickStats(devs, 'all'), {
		rx: 100,
		tx: 200,
		listed: ['br-lan', 'eth0', 'wlan0']
	});
});

test('device RPC failure invalidates the rate baseline without adding a zero sample', async (t) => {
	let stage = 'first';
	let rx = 1000;
	const rpc = {
		'network.device.status': () => stage === 'failed'
			? Promise.reject(new Error('temporary failure'))
			: ({ eth0: device(rx, rx / 2) }),
		'luci-rpc.getNetworkDevices': () => Promise.reject(new Error('fallback unavailable'))
	};
	const { instance, traffic } = refreshHarness({ rpc });
	let now = 10000;
	t.mock.method(Date, 'now', () => now);

	await instance.refresh();
	assert.equal(instance.history.length, 1);
	assert.equal(instance.history[0].rx, 0);

	stage = 'failed';
	now += 5000;
	await instance.refresh();
	assert.equal(instance.prevNet, null);
	assert.equal(instance.prevAt, 0);
	assert.equal(instance.history.length, 1, 'failed rounds must not append history');
	assert.equal(traffic.length, 1, 'failed rounds leave the last valid traffic display intact');

	stage = 'recovered';
	rx = 2000;
	now += 5000;
	await instance.refresh();
	assert.equal(instance.history.length, 2);
	assert.equal(instance.history[1].rx, 0, 'recovery establishes a fresh baseline');
	assert.equal(traffic[1].rxRate, 0, 'cumulative bytes must not become an instantaneous spike');

	rx = 3000;
	now += 5000;
	await instance.refresh();
	assert.equal(traffic[2].rxRate, 200);
	assert.equal(traffic[2].txRate, 100);
});

test('an interface disappearing resets history before falling back to all', async (t) => {
	let devs = {
		eth0: device(100),
		eth1: device(10000)
	};
	const rpc = { 'network.device.status': () => devs };
	const { instance, select, traffic } = refreshHarness({
		rpc,
		interfaces: ['all', 'eth0', 'eth1']
	});
	instance.iface = 'eth0';
	select.value = 'eth0';
	let now = 20000;
	t.mock.method(Date, 'now', () => now);

	await instance.refresh();
	assert.equal(instance.prevNet.rx, 100);

	devs = { eth1: device(10200) };
	now += 5000;
	await instance.refresh();
	assert.equal(instance.iface, 'all');
	assert.equal(select.value, 'all');
	assert.equal(instance.history.length, 1, 'old-interface history is discarded');
	assert.equal(traffic[1].rxRate, 0, 'aggregate traffic cannot use the old eth0 baseline');
	assert.equal(traffic[1].rxTotal, 10200);

	devs = { eth1: device(10300) };
	now += 5000;
	await instance.refresh();
	assert.equal(traffic[2].rxRate, 20);
});

test('WAN and LAN overview support IPv4, IPv6, dual stack and metrics', async (t) => {
	const cases = [
		{
			name: 'IPv4 only',
			wan4: [networkInterface({ v4: ['192.0.2.1/24'] })],
			wan6: [],
			lan: networkInterface({ name: 'lan', v4: ['192.168.1.1/24'] }),
			wanAddress: '192.0.2.1/24',
			lanAddress: '192.168.1.1/24'
		},
		{
			name: 'IPv6 only, including LAN',
			wan4: [],
			wan6: [networkInterface({ v6: ['2001:db8::1/64'] })],
			lan: networkInterface({ name: 'lan', v6: ['fd00::1/64'] }),
			wanAddress: '2001:db8::1/64',
			lanAddress: 'fd00::1/64'
		},
		{
			name: 'dual stack',
			wan4: [networkInterface({ v4: ['192.0.2.2/24'], v6: ['2001:db8::2/64'] })],
			wan6: [],
			lan: networkInterface({ name: 'lan', v4: ['192.168.1.1/24'], v6: ['fd00::1/64'] }),
			wanAddress: '192.0.2.2/24, 2001:db8::2/64',
			lanAddress: '192.168.1.1/24, fd00::1/64'
		},
		{
			name: 'online state outranks metric, then lowest metric wins',
			wan4: [
				networkInterface({ name: 'down', up: false, metric: 0, v4: ['192.0.2.3/24'] }),
				networkInterface({ name: 'wan4', metric: 30, v4: ['192.0.2.4/24'] })
			],
			wan6: [networkInterface({ name: 'wan6', metric: 5, v6: ['2001:db8::5/64'] })],
			lan: networkInterface({ name: 'lan', v6: ['fd00::1/64'] }),
			wanAddress: '2001:db8::5/64',
			lanAddress: 'fd00::1/64'
		}
	];

	for (const item of cases) {
		await t.test(item.name, async () => {
			const network = {
				getWANNetworks: () => item.wan4,
				getWAN6Networks: () => item.wan6,
				getNetwork: () => item.lan
			};
			const { instance, overviews } = refreshHarness({ network });
			await instance.refresh();
			assert.equal(overviews.wan.value, 'Connected');
			assert.equal(overviews.wan.sub, item.wanAddress);
			assert.equal(overviews.lan.value, item.lanAddress);
		});
	}
});

test('disk fallback accepts only an explicit root mount', async (t) => {
	const cases = [
		{ name: 'no root mount', mounts: [{ mount: '/tmp', size: 100, free: 50 }], expected: { total: 0, used: 0 } },
		{ name: 'empty mounts', mounts: [], expected: { total: 0, used: 0 } },
		{ name: 'overlay is not relabelled as root', mounts: [{ mount: '/overlay', size: 100, free: 50 }], expected: { total: 0, used: 0 } },
		{ name: 'explicit root', mounts: [{ mount: '/tmp', size: 500, free: 400 }, { mount: '/', size: 100, free: 40 }], expected: { total: 100, used: 60 } }
	];

	for (const item of cases) {
		await t.test(item.name, async () => {
			const api = loadDashboard({ rpc: { 'luci.getMountPoints': item.mounts } });
			const instance = dashboardInstance(api);
			assert.deepEqual(await instance.readDisk({}), item.expected);
		});
	}
});

test('unknown root capacity is rendered as unknown', async () => {
	const { instance, gauges } = refreshHarness();
	await instance.refresh();
	assert.equal(gauges.disk.value, '—');
	assert.equal(gauges.disk.pct, 0);
});

function chartHarness(width) {
	const api = loadDashboard();
	const chart = new FakeElement('svg');
	chart.clientWidth = width;
	chart.clientHeight = 220;
	const host = new FakeElement('div');
	host.clientWidth = width;
	host.clientHeight = 220;
	const tip = new FakeElement('div');
	const parts = {
		grid: new FakeElement('g', { class: 'grid' }),
		yaxis: new FakeElement('g', { class: 'yaxis' }),
		lineRx: new FakeElement('polyline', { class: 'line rx' }),
		lineTx: new FakeElement('polyline', { class: 'line tx' }),
		fillRx: new FakeElement('path', { class: 'fill rx' }),
		fillTx: new FakeElement('path', { class: 'fill tx' })
	};
	const hover = new FakeElement('g', { class: 'hover' });
	const cross = new FakeElement('line', { class: 'cross' });
	const dotRx = new FakeElement('circle', { class: 'dot rx' });
	const dotTx = new FakeElement('circle', { class: 'dot tx' });
	hover.appendChild(cross);
	hover.appendChild(dotRx);
	hover.appendChild(dotTx);
	chart.appendChild(hover);

	const history = Array.from({ length: 60 }, (_, i) => ({
		t: 1700000000000 + i * 5000,
		rx: i * 10,
		tx: (59 - i) * 10
	}));
	const instance = dashboardInstance(api, {
		chartEl: chart,
		tipEl: tip,
		parts,
		history,
		lastW: 0,
		lastH: 0,
		yLabels: [],
		dash: { querySelector: () => host }
	});
	instance.setText = () => {};
	instance.syncIfaceSelect = () => {};
	instance.renderTraffic({ rxRate: 0, txRate: 0, rxTotal: 0, txTotal: 0, names: [] });
	return { instance, chart, tip, cross, dotRx };
}

test('hover samples and tooltip coordinates agree at narrow and wide widths', async (t) => {
	for (const width of [240, 320, 640]) {
		await t.test(`${width}px`, () => {
			const { instance, chart, tip, cross, dotRx } = chartHarness(width);
			assert.equal(chart.getAttribute('viewBox'), `0 0 ${width} 220`);
			const padL = 58, padT = 12, padR = 12, padB = 18;
			const innerW = width - padL - padR;
			const innerH = 220 - padT - padB;
			const step = innerW / 59;

			for (const index of [0, 59]) {
				const x = padL + innerW - (59 - index) * step;
				instance.positionHover(x);
				assert.equal(cross.getAttribute('x1'), x.toFixed(1));
				const expectedY = padT + innerH * (1 - Math.min(index * 10, instance.geom.max) / instance.geom.max);
				assert.equal(dotRx.getAttribute('cy'), expectedY.toFixed(1));

				let expectedLeft = x + 14;
				if (expectedLeft + 150 > width - 4)
					expectedLeft = x - 150 - 14;
				if (expectedLeft < 4)
					expectedLeft = 4;
				assert.equal(tip.style.left, `${expectedLeft.toFixed(0)}px`);
			}
		});
	}
});
