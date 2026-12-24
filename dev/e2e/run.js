#!/usr/bin/env node
'use strict';
/* Cross-browser E2E & visual-geometry test runner for Vantage.
   Runs against dev/e2e/harness.js (real shipped theme + app files with
   RFC documentation fixtures) or an already-running replay URL (--url).

   Backends:
   1. Playwright (chromium, firefox, webkit) when playwright / playwright-core
      is available in NODE_PATH, $PLAYWRIGHT_DIR, or local resolution (CI).
   2. Built-in zero-dependency Chromium CDP driver (Node built-in WebSocket +
      local chromium binary) when Playwright is not installed locally. */
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('./harness');

function loadPlaywright() {
	const candidates = [ 'playwright', 'playwright-core' ];
	if (process.env.PLAYWRIGHT_DIR) {
		candidates.unshift(
			path.join(process.env.PLAYWRIGHT_DIR, 'node_modules', 'playwright'),
			path.join(process.env.PLAYWRIGHT_DIR, 'node_modules', 'playwright-core')
		);
	}
	for (const id of candidates) {
		try { return require(id); } catch (e) {}
	}
	return null;
}

function findChromium() {
	for (const p of [ process.env.CHROMIUM_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome' ]) {
		if (p && fs.existsSync(p)) return p;
	}
	return null;
}

/* ------------------------------------------- Built-in Chromium CDP driver */

async function launchCdpChromium(bin) {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vantage-e2e-chrome-'));
	const args = [
		'--headless=new',
		'--disable-gpu',
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-background-networking',
		'--disable-extensions',
		'--remote-debugging-port=0',
		'--user-data-dir=' + profile,
		'about:blank'
	];
	if (process.env.CI || process.env.E2E_NO_SANDBOX === '1') args.unshift('--no-sandbox');
	const proc = spawn(bin, args, {
		stdio: [ 'ignore', 'pipe', 'pipe' ],
		env: Object.assign({}, process.env, { XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile })
	});
	let stderr = '';
	const wsUrl = await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Chromium startup timeout:\n' + stderr)), 15000);
		proc.on('exit', code => { clearTimeout(timer); reject(new Error('Chromium exited early (' + code + '):\n' + stderr)); });
		proc.stderr.on('data', chunk => {
			stderr += chunk.toString();
			const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
			if (m) { clearTimeout(timer); resolve(m[1]); }
		});
	});

	async function connect(url) {
		const ws = new WebSocket(url);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', reject, { once: true });
		});
		let seq = 1;
		const pending = new Map();
		const listeners = new Map();
		ws.addEventListener('message', ev => {
			const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
			if (msg.id && pending.has(msg.id)) {
				const { resolve, reject } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				else resolve(msg.result);
			} else if (msg.method && listeners.has(msg.method)) {
				for (const fn of listeners.get(msg.method)) fn(msg.params);
			}
		});
		return {
			send(method, params) {
				const id = seq++;
				return new Promise((resolve, reject) => {
					pending.set(id, { resolve, reject });
					ws.send(JSON.stringify({ id, method, params: params || {} }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() { try { ws.close(); } catch (e) {} }
		};
	}

	const browserCdp = await connect(wsUrl);
	return {
		name: 'chromium-cdp',
		async newPage(opts) {
			opts = opts || {};
			const vp = opts.viewport || { width: 1440, height: 900 };
			const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
			const baseHttp = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
			const targets = await (await fetch(baseHttp + '/json/list')).json();
			const tgt = targets.find(t => t.id === targetId);
			if (!tgt || !tgt.webSocketDebuggerUrl) throw new Error('Target WS URL not found');
			const cdp = await connect(tgt.webSocketDebuggerUrl);
			const consoleErrors = [], pageErrors = [];
			await cdp.send('Page.enable');
			await cdp.send('Runtime.enable');
			await cdp.send('Log.enable');
			cdp.on('Runtime.consoleAPICalled', p => {
				if (p.type === 'error') consoleErrors.push((p.args || []).map(a => a.value || a.description || '').join(' '));
			});
			cdp.on('Runtime.exceptionThrown', p => {
				const d = p.exceptionDetails || {};
				pageErrors.push(d.text + (d.exception && d.exception.description ? ': ' + d.exception.description : ''));
			});
			cdp.on('Log.entryAdded', p => {
				if (p.entry && p.entry.level === 'error') consoleErrors.push(p.entry.text);
			});

			const setViewport = async (w, h, mobile) => {
				await cdp.send('Emulation.setDeviceMetricsOverride', {
					width: Math.round(w), height: Math.round(h), deviceScaleFactor: w % 1 ? 2 : 1, mobile: !!mobile
				});
				if (mobile) {
					await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
					await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: true });
				}
			};
			await setViewport(vp.width, vp.height, !!opts.hasTouch);

			return {
				consoleErrors,
				pageErrors,
				async goto(url) {
					const loaded = new Promise(resolve => cdp.on('Page.loadEventFired', resolve));
					await cdp.send('Page.navigate', { url });
					await loaded;
				},
				async setViewport(w, h) {
					await setViewport(w, h, !!opts.hasTouch);
				},
				async forcedColors(on) {
					await cdp.send('Emulation.setEmulatedMedia', { features: [ { name: 'forced-colors', value: on ? 'active' : 'none' } ] });
				},
				async evaluate(fn, arg) {
					const expr = arg === undefined
						? `(${fn.toString()})()`
						: `(${fn.toString()})(${JSON.stringify(arg)})`;
					const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
					if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ': ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
					return r.result ? r.result.value : undefined;
				},
				async close() {
					cdp.close();
					try { await browserCdp.send('Target.closeTarget', { targetId }); } catch (e) {}
				}
			};
		},
		async close() {
			browserCdp.close();
			proc.kill('SIGTERM');
			await new Promise(r => proc.once('exit', r));
			fs.rmSync(profile, { recursive: true, force: true });
		}
	};
}

/* ------------------------------------------------ Playwright adapter */

async function launchPlaywrightBrowser(pw, name) {
	const browser = await pw[name].launch({ headless: true });
	return {
		name,
		async newPage(opts) {
			opts = opts || {};
			const vp = opts.viewport || { width: 1440, height: 900 };
			const ctx = await browser.newContext({
				viewport: { width: Math.round(vp.width), height: Math.round(vp.height) },
				deviceScaleFactor: vp.width % 1 ? 2 : 1,
				hasTouch: !!opts.hasTouch,
				isMobile: !!opts.hasTouch && name !== 'firefox'
			});
			const page = await ctx.newPage();
			const consoleErrors = [], pageErrors = [];
			page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
			page.on('pageerror', e => pageErrors.push(e.message));
			return {
				consoleErrors,
				pageErrors,
				async goto(url) { await page.goto(url, { waitUntil: 'load' }); },
				async setViewport(w, h) { await page.setViewportSize({ width: Math.round(w), height: Math.round(h) }); },
				async forcedColors(on) { await page.emulateMedia({ forcedColors: on ? 'active' : 'none' }); },
				async evaluate(fn, arg) { return arg === undefined ? page.evaluate(fn) : page.evaluate(fn, arg); },
				async close() { await ctx.close(); }
			};
		},
		async close() { await browser.close(); }
	};
}

/* ------------------------------------------- Shared browser geometry helpers */

async function waitReady(page) {
	await page.evaluate(async () => {
		await window.__vantageReady;
		if (document.fonts && document.fonts.ready) await document.fonts.ready;
		await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
	});
}

async function waitLayout(page) {
	await page.evaluate(async () => {
		if (window.__vantageView && typeof window.__vantageView.doLayout === 'function') window.__vantageView.doLayout();
		if (window.__vantageView && typeof window.__vantageView.drawWires === 'function') window.__vantageView.drawWires();
		await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
	});
}

async function checkGeometry(page, label) {
	const res = await page.evaluate(() => {
		const overflow = document.documentElement.scrollWidth - window.innerWidth;
		/* Chart time axis: no visible .vt-mx labels may overlap */
		const mx = Array.from(document.querySelectorAll('.vt-mult-x .vt-mx'))
			.map(n => ({ text: n.textContent, vis: getComputedStyle(n).visibility, disp: getComputedStyle(n).display, r: n.getBoundingClientRect() }))
			.filter(x => x.vis !== 'hidden' && x.disp !== 'none' && x.r.width > 0)
			.sort((a, b) => a.r.left - b.r.left);
		const axisOverlaps = [];
		for (let i = 1; i < mx.length; i++) {
			if (mx[i].r.left < mx[i - 1].r.right - 0.5)
				axisOverlaps.push(`${mx[i - 1].text} (${mx[i - 1].r.right.toFixed(1)}) overlaps ${mx[i].text} (${mx[i].r.left.toFixed(1)})`);
		}
		/* Top talkers: no visible row may overflow the tile inner bottom */
		const talkTile = document.querySelector('.vt-talk');
		const talkOverflows = [];
		if (talkTile && talkTile.getBoundingClientRect().height > 0) {
			const cs = getComputedStyle(talkTile);
			const end = talkTile.getBoundingClientRect().bottom - (parseFloat(cs.paddingBottom) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
			for (const row of talkTile.querySelectorAll('.vt-talk-row:not(.vt-talk-slot)')) {
				if (row.hidden) continue;
				const b = row.getBoundingClientRect().bottom;
				if (b > end + 1.5) talkOverflows.push(`${row.textContent.trim().slice(0, 24)} bottom=${b.toFixed(1)} > end=${end.toFixed(1)}`);
			}
		}
		return { overflow, mxCount: mx.length, axisOverlaps, talkOverflows };
	});
	assert.ok(res.overflow <= 1, `${label}: horizontal overflow ${res.overflow}px`);
	assert.ok(res.mxCount >= 2, `${label}: chart axis has at least start and end labels (got ${res.mxCount})`);
	assert.deepEqual(res.axisOverlaps, [], `${label}: chart axis label overlaps`);
	assert.deepEqual(res.talkOverflows, [], `${label}: Top talkers row overflow`);
}

/* ---------------------------------------------------------- E2E Test Suite */

async function runSuite(driver, baseUrl) {
	const results = [];
	async function run(name, fn) {
		const t0 = Date.now();
		await fn();
		results.push({ name, ms: Date.now() - t0 });
		console.log(`  ✔ [${driver.name}] ${name} (${Date.now() - t0}ms)`);
	}

	await run('clients: a row focused from the keyboard draws a ring of its own', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const ring = await page.evaluate(() => {
				const tr = document.querySelector('#vt-clients tbody tr.vt-row');
				tr.focus();
				const cs = getComputedStyle(tr);
				return { focused: document.activeElement === tr, visible: tr.matches(':focus-visible'), style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
			});
			assert.deepEqual(ring, { focused: true, visible: true, style: 'solid', width: 2 });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Software: the disk meter fills its row and a long title wraps only on a narrow screen (#205)', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			await page.evaluate(() => {
				/* LuCI's package-manager.js gives the disk meter a full row. */
				const title = '5% 已使用 (102.40 MiB 已使用，总共 2.00 GiB，剩余 1.90 GiB)';
				const bar = E('div', { 'class': 'cbi-progressbar', title, style: '--fs-micro: 16px' }, E('div', { style: 'width: 5%' }));
				const row = E('div', { style: 'display: flex; flex-wrap: wrap; white-space: nowrap' }, [
					E('label', { id: 'disk-space-label', style: 'flex-basis: 100%' }, [ 'Disk space' ]), bar
				]);
				document.body.appendChild(E('div', { id: 'view' }, [ E('div', { 'class': 'controls' }, [ row ]), bar.cloneNode(true) ]));
			});
			const measure = () => page.evaluate(() => {
				const bar = document.querySelector('#disk-space-label + .cbi-progressbar');
				const line = parseFloat(getComputedStyle(bar, '::before').lineHeight);
				return {
					row: bar.parentElement.clientWidth, width: bar.clientWidth, content: bar.scrollWidth,
					lines: Math.round(parseFloat(getComputedStyle(bar).gridTemplateRows) / line),
					other: document.querySelector('#view > .cbi-progressbar').clientWidth
				};
			});
			const wide = await measure();
			assert.ok(wide.row > 1000);
			assert.equal(wide.width, wide.row);
			assert.equal(wide.content, wide.width);
			assert.equal(wide.lines, 1);
			assert.equal(wide.other, 520, 'ordinary progress bars keep their cap');
			await page.setViewport(390, 850);
			await waitReady(page);
			const phone = await measure();
			assert.ok(phone.row <= 390 && phone.lines > 1);
			assert.equal(phone.width, phone.row);
			assert.equal(phone.content, phone.width);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('PassWall: component updates align with form fields and stack on phones (#335)', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			await page.evaluate(() => {
				/* PassWall loads its flex rule after the theme. */
				document.head.appendChild(E('style', {}, [
					'#app_version > .cbi-value { display:flex; flex-wrap:wrap; align-items:center }' +
					'#app_version .app-update-actions { display:flex; flex-wrap:wrap; gap:.5rem }'
				]));
				const row = name => E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, [ name + ' Version' ]),
					E('div', { 'class': 'cbi-value-field' }, [
						E('div', { 'class': 'app-update-actions' }, [
							E('input', { type: 'button', 'class': 'btn cbi-button cbi-button-apply', value: 'Check update' })
						])
					])
				]);
				document.body.appendChild(E('div', { 'class': 'cbi-section', id: 'updates' }, [
					row('Reference'),
					E('div', { id: 'app_version' }, [ 'Passwall', 'Geoview', 'ChinaDNS-NG', 'Xray', 'Sing-Box', 'Hysteria' ].map(row))
				]));
			});
			const measure = () => page.evaluate(() => Array.from(document.querySelectorAll('#updates .cbi-value'), row => {
				const label = row.querySelector('label').getBoundingClientRect();
				const button = row.querySelector('input').getBoundingClientRect();
				return { left: button.left, stacked: button.top >= label.bottom, fits: button.right <= row.getBoundingClientRect().right + 1 };
			}));
			for (const width of [ 1440, 390 ]) {
				await page.setViewport(width, 900);
				await waitReady(page);
				const rows = await measure();
				assert.equal(rows.length, 7);
				for (const row of rows) {
					assert.equal(row.left, rows[0].left, 'use the same field column as a standard LuCI row');
					assert.equal(row.stacked, width === 390);
					assert.ok(row.fits);
				}
			}
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	/* forced colours drop box-shadow and keep one border colour: a field whose focus is a border and a ring
	   needs an outline (Chromium emulates it; the other engines' emulation is not relied on) */
	if (/^chromium/.test(driver.name)) await run('forced colours: a focused filter, form field and LuCI dropdown keep an outline', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			await page.forcedColors(true);
			const outline = await page.evaluate(() => {
				const probe = el => { el.focus(); const cs = getComputedStyle(el); return { focused: document.activeElement === el, style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) }; };
				const filter = document.querySelector('.vt-filter'), input = document.querySelector('.vt-filter-input');
				const field = document.body.appendChild(Object.assign(document.createElement('input'), { type: 'text' }));
				const drop = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'cbi-dropdown', tabIndex: 0 }));
				const r = { matches: matchMedia('(forced-colors: active)').matches };
				input.focus();
				const f = getComputedStyle(filter);
				r.filter = { focused: document.activeElement === input, style: f.outlineStyle, width: parseFloat(f.outlineWidth) };
				r.field = probe(field);
				r.dropdown = probe(drop);
				field.remove(); drop.remove();
				return r;
			});
			const ring = { focused: true, style: 'solid', width: 2 };
			assert.deepEqual(outline, { matches: true, filter: ring, field: ring, dropdown: ring });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	/* the SSID cards of the path at a laptop's 1280 px are 30em wide: with the address column they left a client
	   name about 11 characters ("doc-speaker" came out "doc-s..."). Roomier cards keep the address. */
	await run('network path: at 1280 px a client name is not cut by the address column, at 1600 px the address stays', async () => {
		const count = async width => {
			const page = await driver.newPage({ viewport: { width, height: 900 } });
			try {
				await page.goto(baseUrl + '/?scenario=router');
				await waitReady(page);
				const r = await page.evaluate(async () => {
					await window.__vantageTriggerPoll();
					await window.__vantageTriggerPoll();
					await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
					const names = Array.from(document.querySelectorAll('.vt-path-mesh .vt-branch-ssids .vt-leaf-name'));
					const ip = document.querySelector('.vt-path-mesh .vt-branch-ssids .vt-leaf-ip');
					return { names: names.length, cut: names.filter(e => e.scrollWidth > e.clientWidth + 1).length, ip: !!ip && getComputedStyle(ip).display !== 'none' };
				});
				assert.deepEqual(page.pageErrors, []);
				return r;
			} finally { await page.close(); }
		};
		const laptop = await count(1280), wide = await count(1600);
		assert.ok(laptop.names >= 8, 'client rows are drawn');
		assert.deepEqual([ laptop.cut, wide.cut, wide.ip ], [ 0, 0, true ], JSON.stringify({ laptop, wide }));
	});

	await run('desktop 1440x900: zero errors, keyed Clients DOM & selection survive live polls, axis untouched, talkers focus kept', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			await checkGeometry(page, 'desktop 1440x900');

			/* Snapshot DOM references across 2 live polls (1st gives baseline rates, 2nd updates live rates) */
			const check = await page.evaluate(async () => {
				const tr = document.querySelector('#vt-clients tbody tr.vt-row');
				const tds = Array.from(tr.children);
				const liveTotal = tr.querySelector('.vt-live-total');
				const sigSvg = tr.querySelector('.vt-sig');
				const whoLabel = tr.querySelector('.vt-who-label');
				const axisNodes = Array.from(document.querySelectorAll('.vt-mult-x .vt-mx'));

				/* Select the device name text inside the row */
				const range = document.createRange();
				range.selectNodeContents(whoLabel);
				const sel = window.getSelection();
				sel.removeAllRanges();
				sel.addRange(range);
				const beforeSel = sel.toString();

				await window.__vantageTriggerPoll();
				await window.__vantageTriggerPoll();
				await new Promise(r => requestAnimationFrame(r));

				const afterSel = window.getSelection().toString();
				const sameTds = tds.every((td, i) => tr.children[i] === td);
				const sameLive = tr.querySelector('.vt-live-total') === liveTotal;
				const sameSig = tr.querySelector('.vt-sig') === sigSvg;
				const sameAxis = Array.from(document.querySelectorAll('.vt-mult-x .vt-mx')).every((n, i) => n === axisNodes[i]);
				const liveText = liveTotal.textContent;

				/* Focus a visible talker row and trigger a poll */
				const firstTalk = document.querySelector('.vt-talk-row:not(.vt-talk-slot):not([hidden])');
				let focusVisibleAfterPoll = true;
				if (firstTalk) {
					firstTalk.focus();
					await window.__vantageTriggerPoll();
					await new Promise(r => requestAnimationFrame(r));
					const active = document.activeElement;
					focusVisibleAfterPoll = !!(active && active.classList && active.classList.contains('vt-talk-row') && !active.hidden);
				}

				return { sameTds, sameLive, sameSig, sameAxis, beforeSel, afterSel, liveText, focusVisibleAfterPoll };
			});

			assert.equal(check.sameTds, true, 'every <td> keeps DOM identity across live polls');
			assert.equal(check.sameLive, true, '.vt-live-total element keeps DOM identity');
			assert.equal(check.sameSig, true, '.vt-sig SVG keeps DOM identity');
			assert.equal(check.sameAxis, true, 'chart axis .vt-mx nodes stay untouched across polls');
			assert.ok(check.beforeSel.length > 0 && check.afterSel === check.beforeSel, `selection survived poll (${check.beforeSel} -> ${check.afterSel})`);
			assert.notEqual(check.liveText, '—', 'live throughput populated after polls');
			assert.equal(check.focusVisibleAfterPoll, true, 'keyboard focus stays on visible Top talkers row across poll');
			assert.deepEqual(page.consoleErrors, [], 'no console errors');
			assert.deepEqual(page.pageErrors, [], 'no page errors');
		} finally { await page.close(); }
	});

	await run('clients: Wired tab and "vlan 3" filter match VLAN 3 and vlan_3 without matching VLAN 30', async () => {
		const page = await driver.newPage({ viewport: { width: 1280, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const names = await page.evaluate(async () => {
				const wiredBtn = Array.from(document.querySelectorAll('.vt-kind')).find(b => /Wired/.test(b.textContent));
				wiredBtn.click();
				const input = document.querySelector('.vt-filter-input');
				input.value = 'vlan 3';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				await new Promise(r => requestAnimationFrame(r));
				return Array.from(document.querySelectorAll('#vt-clients tbody tr.vt-row .vt-who-label')).map(n => n.textContent);
			});
			assert.ok(names.includes('doc-iot-hub'), 'matches VLAN 3 host: ' + JSON.stringify(names));
			assert.ok(names.includes('vlan_3-bridge'), 'matches vlan_3 named host: ' + JSON.stringify(names));
			assert.ok(!names.includes('doc-lab-node'), 'does not match VLAN 30 host: ' + JSON.stringify(names));
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('path selection is exact and can reveal a hidden Clients tile without saving it', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const result = await page.evaluate(() => {
				const v = window.__vantageView;
				const visible = () => document.querySelectorAll('.vt-clients tbody tr.vt-row').length;
				const branch = Array.from(document.querySelectorAll('.vt-node-ssid')).find(n => n.querySelector('.vt-ssid-name')?.textContent === 'DocNet');
				const before = visible();
				v.setLayout(v.lay.list.map(e => [ 'clients', 'chart' ].includes(e.id) ? { ...e, hide: true } : e));
				const hidden = !v.el.clients.offsetWidth;
				let updates = 0;
				const update = v.updateClientRow;
				v.updateClientRow = function(...args) { updates++; return update.apply(this, args); };
				const plot = v.el.chartRows.firstChild;
				v.paintRates();
				v.paintChart();
				const skipped = updates === 0 && v.el.chartRows.firstChild === plot;
				branch.click();
				const exact = visible(), shown = !!v.el.clients.offsetWidth;
				const stored = v.lay.list.find(e => e.id === 'clients').hide;
				v.setEditing(true);
				const restored = !v.el.clients.offsetWidth;
				v.setLayout(v.lay.list.map(e => ({ ...e, hide: false })));
				return { before, hidden, skipped, exact, shown, stored, restored, redrawn: updates > 0 && v.el.chartRows.firstChild !== plot };
			});
			assert.ok(result.before > 2);
			assert.deepEqual({ ...result, before: 0 }, { before: 0, hidden: true, skipped: true, exact: 2, shown: true, stored: true, restored: true, redrawn: true });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	/* a detail card's value is as wide as a rate reads ("866 Mbit/s", bold, in half of a phone's drawer): at a
	   large Text size it used to spill out of its card (white-space: nowrap), now it breaks */
	await run('client drawer on a 320 px phone at Text size 150: a long value stays inside its card', async () => {
		const page = await driver.newPage({ viewport: { width: 320, height: 800 } });
		try {
			await page.goto(baseUrl + '/?scenario=router&text=150');
			await waitReady(page);
			const cards = await page.evaluate(async () => {
				const v = window.__vantageView, c = v.m.clients.filter(x => !x.ap && x.signal != null)[0];
				v.openDrawer('client', c.mac);
				await new Promise(r => setTimeout(r, 500));
				const values = Array.from(document.querySelectorAll('.vt-drawer .vt-dcard-value'));
				values.forEach(el => { el.textContent = '866 Mbit/s'; });
				return values.map(el => ({ spill: el.scrollWidth - el.clientWidth, inside: el.getBoundingClientRect().right <= el.closest('.vt-dcard').getBoundingClientRect().right + 1 }));
			});
			assert.ok(cards.length >= 2);
			assert.deepEqual(cards.map(c => c.inside), cards.map(() => true), 'inside the card');
			assert.ok(cards.every(c => c.spill <= 1), 'no spill: ' + JSON.stringify(cards));
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('health keeps native roles and a quickly reopened drawer is visible and focused', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const result = await page.evaluate(async () => {
				const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
				const waitFor = async (fn, ms) => {
					const end = Date.now() + ms;
					while (Date.now() < end) {
						if (fn()) return true;
						await delay(25);
					}
					return fn();
				};
				const root = document.querySelector('.vt-app');
				const radio = document.querySelector('button.vt-node-radio');
				const drawer = document.querySelector('.vt-drawer'), back = document.querySelector('.vt-drawer-back'), close = document.querySelector('.vt-drawer-close');
				const health = document.querySelector('.vt-health');
				const roles = health.querySelectorAll('a[href]:not([role]), button:not([role])').length;
				radio.focus();
				radio.click();
				await waitFor(() => root.classList.contains('vt-drawer-open'), 1000);
				close.click();
				await delay(80);
				radio.click();
				/* wait past the original 260 ms close timer, then let the 280 ms slide transition finish */
				await delay(300);
				await waitFor(() => !drawer.hidden && root.classList.contains('vt-drawer-open') && drawer.getBoundingClientRect().right <= innerWidth + 1 && document.activeElement === close, 1500);
				const visible = !drawer.hidden;
				const openClass = root.classList.contains('vt-drawer-open');
				const onScreen = drawer.getBoundingClientRect().right <= innerWidth + 1;
				const focused = document.activeElement === close;
				close.click();
				await waitFor(() => drawer.hidden && back.hidden && document.activeElement === radio, 1500);
				return { roles, visible, openClass, onScreen, focused, closed: drawer.hidden && back.hidden && document.activeElement === radio };
			});
			assert.deepEqual(result, { roles: 6, visible: true, openClass: true, onScreen: true, focused: true, closed: true });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	/* with paired access points the path's gateway, link and device columns gave up room to the branches: at a
	   laptop's 1280 px the address broke in two lines and the link's and the device's labels were cut */
	await run('network path: at 1280 px the gateway address stays on one line and the link and device labels are not cut', async () => {
		const page = await driver.newPage({ viewport: { width: 1280, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const r = await page.evaluate(async () => {
				await window.__vantageTriggerPoll();
				await window.__vantageTriggerPoll();
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				const mesh = document.querySelector('.vt-path-mesh');
				const gw = mesh && mesh.querySelector('.vt-node-gw .vt-node-title');
				const cut = sel => Array.from(mesh.querySelectorAll(sel)).filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.trim());
				return { mesh: !!mesh, lines: gw ? Math.round(gw.getBoundingClientRect().height / parseFloat(getComputedStyle(gw).lineHeight)) : 0,
					link: cut('.vt-link-meta'), kicker: cut('.vt-node-kicker') };
			});
			assert.deepEqual(r, { mesh: true, lines: 1, link: [], kicker: [] });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('large text on phones preserves health values and radio labels', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 844 } });
		try {
			await page.goto(baseUrl + '/?scenario=router&text=200');
			await waitReady(page);
			for (const width of [ 390, 320 ]) {
				await page.setViewport(width, 844);
				await waitLayout(page);
				const clipped = await page.evaluate(() => Array.from(document.querySelectorAll('.vt-chip-value, .vt-chip-radios, .vt-chip'))
					.filter(e => e.offsetWidth && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent));
				assert.deepEqual(clipped, [], 'at ' + width);
			}
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('chart fold/unfold + responsive viewport sweep (320, 700, 700.5, 1024)', async () => {
		const page = await driver.newPage({ viewport: { width: 1024, height: 768 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			/* Fold and unfold Throughput chart */
			await page.evaluate(async () => {
				const btn = document.querySelector('.vt-chart .vt-fold-btn');
				btn.click();
				await new Promise(r => requestAnimationFrame(r));
				btn.click();
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
			});
			await checkGeometry(page, 'after chart fold/unfold 1024x768');

			for (const [ w, h ] of [ [ 700, 900 ], [ 700.5, 900 ], [ 320, 667 ], [ 1024, 768 ] ]) {
				await page.setViewport(w, h);
				await waitLayout(page);
				await checkGeometry(page, `viewport ${w}x${h}`);
			}
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('1.5x text size (?text=150): zero overflow and zero chart axis overlap', async () => {
		const page = await driver.newPage({ viewport: { width: 1024, height: 800 } });
		try {
			await page.goto(baseUrl + '/?scenario=router&text=150');
			await waitReady(page);
			await checkGeometry(page, '1.5x text size');
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('sibling AP .vt-peers: mixed-root AP wires use distinct non-overlapping horizontal bus lanes', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=sibling');
			await waitReady(page);
			await checkGeometry(page, 'sibling AP desktop');
			const wires = await page.evaluate(() => {
				const peerCards = document.querySelectorAll('.vt-peers > .vt-branch > .vt-node').length;
				const paths = Array.from(document.querySelectorAll('.vt-wires path.vt-wire')).map(p => p.getAttribute('d') || '');
				/* Extract all horizontal segments Lx y after the first Q corner in each AP wire */
				const apPaths = paths.filter(d => /Q/.test(d));
				const busYs = apPaths.map(d => {
					const m = /Q[\d.]+ [\d.]+ [\d.]+ ([\d.]+)L/.exec(d);
					return m ? parseFloat(m[1]) : null;
				}).filter(y => y != null);
				return { peerCards, pathCount: paths.length, uniqueBusYs: Array.from(new Set(busYs)) };
			});
			assert.equal(wires.peerCards, 3, 'all 3 paired AP cards rendered in .vt-peers');
			assert.ok(wires.uniqueBusYs.length >= 2, 'mixed-root AP wires occupy distinct horizontal bus lanes: ' + JSON.stringify(wires.uniqueBusYs));
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('coarse-pointer touch device: interactive .vt-peers nodes meet 44px touch target floor', async () => {
		const page = await driver.newPage({ viewport: { width: 900, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=sibling');
			await waitReady(page);
			const heights = await page.evaluate(() => {
				const coarse = window.matchMedia('(pointer: coarse)').matches;
				const nodes = Array.from(document.querySelectorAll('.vt-peers .vt-node')).map(n => n.getBoundingClientRect().height);
				return { coarse, nodes };
			});
			assert.ok(heights.nodes.length >= 3, 'peer cards rendered');
			if (heights.coarse) {
				for (const h of heights.nodes) assert.ok(h >= 43.5, `coarse-pointer .vt-peers .vt-node height ${h}px < 44px`);
			}
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('UPnP late answer (?upnp_hold): Reading placeholder paints live maps on arrival', async () => {
		const page = await driver.newPage({ viewport: { width: 1280, height: 900 } });
		try {
			const hold = 'late-' + driver.name;
			await page.goto(baseUrl + '/?scenario=router&upnp_hold=' + hold);
			await waitReady(page);
			const before = await page.evaluate(() => {
				const el = document.querySelector('.vt-upnp-tile');
				return el ? el.textContent : '';
			});
			assert.match(before, /Reading the port maps…/, 'shows Reading placeholder before late UPnP reply (got: ' + JSON.stringify(before) + ')');
			const after = await page.evaluate(async id => {
				await fetch('/upnp-release?id=' + id, { method: 'POST' });
				for (let i = 0; i < 40; i++) {
					const t = (document.querySelector('.vt-upnp-tile') || {}).textContent || '';
					if (t.includes('8443')) return t;
					await new Promise(r => setTimeout(r, 100));
				}
				return (document.querySelector('.vt-upnp-tile') || {}).textContent || '';
			}, hold);
			assert.match(after, /8443/, 'late UPnP answer live-painted port 8443');
			assert.match(after, /51413/, 'late UPnP answer live-painted port 51413');
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('radios: wide MLO channels without center_chan1 paint spectrum blocks, and disabled/unknown radios omit empty bars and stay complete', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=mlo');
			await waitReady(page);
			await checkGeometry(page, 'MLO desktop 1440x900');
			const info = await page.evaluate(() => {
				const cards = Array.from(document.querySelectorAll('.vt-radio')).map(card => {
					const sp = card.querySelector('.vt-spectrum');
					const blk = sp ? sp.querySelector('.vt-spectrum-blk') : null;
					return {
						id: card.getAttribute('data-radio'),
						hasSpec: !!sp,
						title: sp ? sp.getAttribute('title') : null,
						blkWidth: blk ? blk.getBoundingClientRect().width : 0,
						lo: sp && sp.querySelector('.vt-spectrum-lo') ? sp.querySelector('.vt-spectrum-lo').textContent : null,
						hi: sp && sp.querySelector('.vt-spectrum-hi') ? sp.querySelector('.vt-spectrum-hi').textContent : null
					};
				});
				const headline = (document.querySelector('.vt-headline') || {}).textContent || '';
				return { cards, headline };
			});
			const byId = Object.fromEntries(info.cards.map(c => [ c.id, c ]));
			assert.ok(byId.radio0 && byId.radio0.blkWidth > 5, '2.4 GHz radio paints spectrum block');
			assert.ok(byId.radio1 && byId.radio1.blkWidth > 10, '5 GHz 160 MHz MLO radio paints spectrum block');
			assert.match(byId.radio1.title || '', /5170–5330 MHz/);
			assert.ok(byId.radio2 && byId.radio2.blkWidth > 10, '6 GHz 320 MHz MLO radio paints spectrum block');
			assert.match(byId.radio2.title || '', /5945–6265 MHz/);
			assert.equal(byId.radio3 && byId.radio3.hasSpec, false, 'disabled radio with unknown channel omits empty .vt-spectrum');
			assert.doesNotMatch(info.headline, /Client list incomplete/, 'disabled radio assoclist error does not mark client list incomplete');
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('wired-only router (?scenario=wired, payload-free [0] wireless reply): shows wired layout, lan + wg0 on path, and no incomplete warning (#265, #271)', async () => {
		const page = await driver.newPage({ viewport: { width: 1280, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=wired');
			await waitReady(page);
			const info = await page.evaluate(() => ({
				headline: (document.querySelector('.vt-headline') || {}).textContent || '',
				kinds: document.querySelectorAll('.vt-kind').length,
				rows: document.querySelectorAll('#vt-clients tbody tr.vt-row').length,
				nets: Array.from(document.querySelectorAll('.vt-node-net .vt-node-title')).map(n => n.textContent.trim())
			}));
			assert.doesNotMatch(info.headline, /Client list incomplete/);
			assert.equal(info.kinds, 0, 'wired-only device hides Wi-Fi/Wired tabs');
			assert.ok(info.rows >= 5, 'wired hosts listed (' + info.rows + ')');
			assert.ok(info.nets.includes('lan'), 'wired-only path shows lan network: ' + JSON.stringify(info.nets));
			assert.ok(info.nets.includes('wg0'), 'wired-only path shows wg0 interface: ' + JSON.stringify(info.nets));
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	/* the covered elements and the tiles where they are, with the setting
	   off, on, and on again after a reload: the same boxes, each covered */
	async function hideDetails(query, label) {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?' + query);
			await waitReady(page);
			await page.evaluate(() => { try { localStorage.removeItem('vantage.private.v1'); } catch (e) {} });
			const boxes = () => page.evaluate(() => {
				/* laid-out sizes and places, whatever the page's scroll */
				const size = el => { const b = el.getBoundingClientRect(); return [ Math.round(b.width * 2) / 2, Math.round(b.height * 2) / 2 ]; };
				const place = el => [ el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight ];
				const sens = Array.from(document.querySelectorAll('.vt-app .vt-sens')).filter(el => el.getClientRects().length && el.textContent.trim());
				return {
					on: document.querySelector('.vt-app').classList.contains('vt-private'),
					pressed: document.querySelector('.vt-private-btn').getAttribute('aria-pressed'),
					sens: sens.map(size), tiles: Array.from(document.querySelectorAll('.vt-grid > .vt-cell')).map(place),
					/* covered: no text to see, a block where it was */
					shown: sens.filter(el => { const s = getComputedStyle(el); return s.color !== 'rgba(0, 0, 0, 0)' || s.backgroundColor === 'rgba(0, 0, 0, 0)'; }).map(el => el.textContent.trim()).slice(0, 5),
					tips: Array.from(document.querySelectorAll('.vt-app .vt-sens[title], .vt-app [data-vt-tip="sens"][title]')).length
				};
			});
			const off = await boxes();
			assert.equal(off.on, false, label + ': off by default');
			assert.ok(off.sens.length >= 20, label + ': names and addresses are marked (' + off.sens.length + ')');
			assert.ok(off.tips > 0, label + ': tooltips that name things, off');
			await page.evaluate(() => document.querySelector('.vt-private-btn').click());
			await waitLayout(page);
			const on = await boxes();
			assert.equal(on.on, true, label + ': on');
			assert.equal(on.pressed, 'true');
			assert.deepEqual(on.sens, off.sens, label + ': every covered element keeps its size');
			assert.deepEqual(on.tiles, off.tiles, label + ': no tile moves');
			assert.deepEqual(on.shown, [], label + ': each one covered');
			assert.equal(on.tips, 0, label + ': no tooltip names anything');
			await page.goto(baseUrl + '/?' + query);
			await waitReady(page);
			const again = await boxes();
			assert.equal(again.on, true, label + ': kept across a reload');
			assert.deepEqual(again.shown, []);
			await page.evaluate(() => document.querySelector('.vt-private-btn').click());
			await waitLayout(page);
			const back = await boxes();
			assert.equal(back.on, false, label + ': off again');
			assert.ok(back.tips > 0, label + ': the tooltips are back');
			/* Free text can repeat an address even when the host itself is covered. */
			const fields = await page.evaluate(async () => {
				const input = document.querySelector('.vt-filter-input');
				input.value = '192.0.2.33';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				const read = () => [ input, document.querySelector('.vt-upnp-desc') ].map(el => {
					const s = getComputedStyle(el);
					return [ el.value || el.textContent, !!el.getClientRects().length, s.color === 'rgba(0, 0, 0, 0)' &&
						(!s.webkitTextFillColor || s.webkitTextFillColor === 'rgba(0, 0, 0, 0)') ];
				});
				const before = read();
				document.querySelector('.vt-private-btn').click();
				await window.__vantageTriggerPoll();
				const hidden = read();
				document.querySelector('.vt-private-btn').click();
				return [ before, hidden, read() ];
			});
			const expected = hidden => [ [ '192.0.2.33', true, hidden ], [ 'doc-nas @ 192.0.2.33', true, hidden ] ];
			assert.deepEqual(fields, [ expected(false), expected(true), expected(false) ], label + ': search and UPnP text masked across poll and restored');
			assert.deepEqual(page.consoleErrors.filter(e => !/404 \(Not Found\)/.test(e)), []);
			assert.deepEqual(page.pageErrors, []);
		} finally {
			await page.evaluate(() => { try { localStorage.removeItem('vantage.private.v1'); } catch (e) {} }).catch(() => {});
			await page.close();
		}
	}

	await run('hide details: covered names and addresses keep their boxes, no tile moves, tooltips held; kept across a reload', async () => {
		await hideDetails('scenario=router', 'Vantage');
	});

	await run('hide details under Bootstrap (?theme=bootstrap): the same', async () => {
		await hideDetails('scenario=router&theme=bootstrap', 'Bootstrap');
	});

	for (const theme of [ 'vantage', 'bootstrap' ]) await run(`provider tiles (?scenario=providers&theme=${theme}): three of four picked under Customize on a phone, kept across a reload (#308)`, async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 844 } });
		const open = async () => { await page.goto(baseUrl + '/?scenario=providers&theme=' + theme); await waitReady(page); };
		const shown = () => page.evaluate(() => Array.from(document.querySelectorAll('.vt-ext-tile:not(.vt-cell-off) .vt-ext-src')).map(e => e.textContent).sort());
		try {
			await open();
			assert.deepEqual(await shown(), [ 'dns', 'modem', 'sqm' ], 'the first three by id');
			const r = await page.evaluate(async () => {
				const v = window.__vantageView, boxes = () => Array.from(document.querySelectorAll('.vt-edit-provider input'));
				const states = () => boxes().map(b => [ b.checked, b.disabled ]);
				v.setEditing(true);
				const before = states();
				boxes()[1].focus();
				boxes()[1].click();
				const focus = document.activeElement === boxes()[1];
				boxes()[3].click();
				for (let i = 0; i < 50 && !v.st.ext.ups; i++) await new Promise(f => setTimeout(f, 20));
				await new Promise(f => requestAnimationFrame(f));
				const bar = document.querySelector('.vt-edit-providers');
				return { before, after: states(), focus, names: Array.from(bar.querySelectorAll('label')).map(l => l.textContent),
					fits: bar.clientWidth > 0 && bar.scrollWidth <= bar.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth };
			});
			assert.deepEqual(r, { before: [ [ true, false ], [ true, false ], [ true, false ], [ false, true ] ],
				after: [ [ true, false ], [ false, true ], [ true, false ], [ true, false ] ], focus: true,
				names: [ 'DNS (dns)', 'Mobile backup (modem)', 'Queue (sqm)', 'Power supply (ups)' ], fits: true });
			assert.deepEqual(await shown(), [ 'dns', 'sqm', 'ups' ]);
			await open();
			assert.deepEqual(await shown(), [ 'dns', 'sqm', 'ups' ], 'after a reload');
			/* the harness has no Bootstrap stylesheets to serve */
			assert.deepEqual(page.consoleErrors.filter(e => theme !== 'bootstrap' || !/404/.test(e)), []);
			assert.deepEqual(page.pageErrors, []);
		} finally {
			await page.evaluate(() => { try { localStorage.removeItem('vantage.providers.v1'); } catch (e) {} }).catch(() => {});
			await page.close();
		}
	});

	await run('device icons: the picker wraps on a phone in its groups, keeps the selected appliance across a poll, and Automatic follows the typed name', async () => {
		const page = await driver.newPage({ viewport: { width: 320, height: 800 } });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const result = await page.evaluate(async () => {
				const v = window.__vantageView;
				v.openDrawer('client', v.m.clients[0].mac);
				v.el.renameBtn.click();
				const buttons = () => Array.from(document.querySelectorAll('.vt-drawer .vt-icon-pick'));
				const pick = buttons().find(b => b.title === '3D printer');
				pick.click();
				await window.__vantageTriggerPoll();
				await new Promise(resolve => requestAnimationFrame(resolve));
				const row = document.querySelector('.vt-drawer .vt-icon-picks');
				const out = { fits: row.clientWidth > 0 && row.scrollWidth <= row.clientWidth + 1,
					pressed: buttons().filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.title),
					drawn: buttons().filter(b => b.getClientRects().length && b.querySelector('svg path')).length,
					groups: Array.from(document.querySelectorAll('.vt-drawer .vt-icon-group-name')).map(e => e.textContent) };
				/* a name being typed moves Automatic's mark; one picked keeps its own */
				buttons().find(b => b.title === '3D printer').click();
				const input = document.querySelector('.vt-drawer .vt-rename-input');
				const autoOf = () => buttons().filter(b => b.classList.contains('vt-icon-auto')).map(b => b.getAttribute('data-icon'));
				const caption = () => document.querySelector('.vt-drawer .vt-icon-name').textContent;
				input.value = '电视盒子'; input.dispatchEvent(new Event('input', { bubbles: true }));
				out.typed = [ autoOf(), caption() ];
				input.value = 'Armbian'; input.dispatchEvent(new Event('input', { bubbles: true }));
				out.typed2 = autoOf();
				return out;
			});
			assert.deepEqual(result, { fits: true, pressed: [ '3D printer' ], drawn: 65,
				groups: [ 'Phones & computers', 'TV & audio', 'Network & servers', 'Smart home', 'Appliances', 'Kitchen', 'Health & travel', 'Other' ],
				typed: [ [ 'tvbox' ], 'Automatic · TV box' ], typed2: [ 'minipc' ] });
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('dialogs on a phone: the page behind stays put under a finger or the wheel; the dialog itself still scrolls', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			/* the harness loads the theme's stylesheet, not its shell script:
			   the lock, taken out of menu-vantage.js, runs as the shell runs it */
			const shell = fs.readFileSync(path.join(__dirname, '..', '..', 'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js'), 'utf8');
			const lock = /\nfunction setupDialogLock\(\) \{\n[\s\S]*?\n\}\n/.exec(shell);
			assert.ok(lock, 'menu-vantage.js has setupDialogLock()');
			await page.evaluate(src => { (0, eval)(src + '\nsetupDialogLock();'); }, lock[0]);
			const got = await page.evaluate(async () => {
				const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				/* one finger from the middle of el, dy pixels down (negative: up);
				   true when the theme kept the browser from scrolling */
				const swipe = (el, dy) => {
					const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + Math.min(r.height / 2, 60);
					const ev = (type, yy) => {
						const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: yy });
						return new TouchEvent(type, { touches: type === 'touchend' ? [] : [ t ], targetTouches: type === 'touchend' ? [] : [ t ], changedTouches: [ t ], bubbles: true, cancelable: true, composed: true });
					};
					el.dispatchEvent(ev('touchstart', y));
					const kept = !el.dispatchEvent(ev('touchmove', y + dy));
					el.dispatchEvent(ev('touchend', y + dy));
					return kept;
				};
				const wheel = (el, dy) => {
					const r = el.getBoundingClientRect();
					return !el.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, clientX: r.left + r.width / 2, clientY: r.top + Math.min(r.height / 2, 60), bubbles: true, cancelable: true }));
				};
				const v = window.__vantageView, out = {};
				const tile = document.querySelector('#vt-clients');
				out.pageAlone = [ swipe(tile, 40), swipe(tile, -40), wheel(tile, 100) ];

				v.openDrawer('client', v.m.clients[0].mac);
				await frame();
				const back = document.querySelector('.vt-drawer-back'), head = document.querySelector('.vt-drawer-head');
				const body = document.querySelector('.vt-drawer-body');
				out.drawerBack = [ swipe(back, 40), swipe(back, -40), wheel(back, 100) ];
				out.drawerHead = [ swipe(head, 40), swipe(head, -40) ];
				/* a drawer body with more than fits: up reads on, down at the top is the page's */
				const tall = document.createElement('div');
				tall.style.height = '3000px';
				body.appendChild(tall);
				body.scrollTop = 0;
				await frame();
				out.drawerBodyTop = { readOn: swipe(tall, -40), pastTop: swipe(tall, 40), wheelOn: wheel(tall, 100), wheelPastTop: wheel(tall, -100) };
				body.scrollTop = body.scrollHeight;
				await frame();
				out.drawerBodyEnd = { back: swipe(tall, 40), pastEnd: swipe(tall, -40) };
				tall.remove();
				v.closeDrawer();
				/* held while it slides out, until it is hidden */
				const drawer = document.querySelector('.vt-drawer');
				for (let i = 0; i < 100 && !drawer.hidden; i++) await new Promise(r => setTimeout(r, 20));
				out.drawerGone = drawer.hidden;
				out.afterDrawer = [ swipe(tile, 40), wheel(tile, 100) ];

				/* LuCI's ui.showModal(): #modal_overlay > .modal, body.modal-overlay-active */
				let overlay = document.getElementById('modal_overlay');
				if (!overlay) { overlay = document.createElement('div'); overlay.id = 'modal_overlay'; document.body.appendChild(overlay); }
				const modal = document.createElement('div');
				modal.className = 'modal';
				modal.appendChild(document.createElement('p')).textContent = 'A short dialog';
				overlay.textContent = '';
				overlay.appendChild(modal);
				document.body.classList.add('modal-overlay-active');
				await frame();
				out.modal = [ swipe(overlay, 40), swipe(modal, -40), wheel(overlay, 100) ];
				document.body.classList.remove('modal-overlay-active');
				await frame();
				out.afterClose = [ swipe(tile, 40), wheel(tile, 100) ];
				return out;
			});
			assert.deepEqual(got, {
				pageAlone: [ false, false, false ],
				drawerGone: true,
				afterDrawer: [ false, false ],
				drawerBack: [ true, true, true ],
				drawerHead: [ true, true ],
				drawerBodyTop: { readOn: false, pastTop: true, wheelOn: false, wheelPastTop: true },
				drawerBodyEnd: { back: false, pastEnd: true },
				modal: [ true, true, true ],
				afterClose: [ false, false ]
			});
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('an old template\'s plain table on a phone: cards with each cell\'s column title, rows added later too, nothing wider than the screen', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const root = path.join(__dirname, '..', '..');
			const shell = fs.readFileSync(path.join(root, 'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js'), 'utf8');
			const fn = /\nfunction markLegacyTable\(table\) \{\n[\s\S]*?\n\}\n\nfunction setupLegacyTables\(\) \{\n[\s\S]*?\n\}\n/.exec(shell);
			assert.ok(fn, 'menu-vantage.js has markLegacyTable() and setupLegacyTables()');
			const css = fs.readFileSync(path.join(root, 'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css'), 'utf8');
			const got = await page.evaluate(async ([ src, css ]) => {
				const v6 = '2001:db8:3250:5f10:8c1e:2aff:fe3d:91a2';
				document.head.innerHTML = '<style>' + css + '</style>';
				document.body.className = 'vt-auth';
				document.body.innerHTML = '<main id="maincontent" class="vt-main"><fieldset class="cbi-section">' +
					'<table class="cbi-section-table" id="t"><tr class="cbi-section-table-titles"><th>Host</th><th>Address</th><th>MAC</th><th>Device</th></tr>' +
					'<tr class="cbi-section-table-row"><td colspan="4"><em>Collecting data...</em></td></tr></table></fieldset></main>';
				new Function(src + '\nsetupLegacyTables();')();
				const t = document.getElementById('t');
				const placeholder = t.rows[1].classList.contains('placeholder') && !t.rows[1].cells[0].hasAttribute('data-title');
				/* the page redraws its rows on every poll */
				t.deleteRow(1);
				for (let i = 0; i < 3; i++) {
					const tr = t.rows[0].parentNode.insertRow(-1);
					for (const v of [ 'phone-' + i, '192.0.2.' + i + '<br>' + v6 + '<br>' + v6, '02:00:00:00:00:0' + i, 'br-lan' ]) tr.insertCell(-1).innerHTML = v;
				}
				await new Promise(r => setTimeout(r, 50));
				const row = t.rows[1];
				return {
					table: t.classList.contains('table'),
					head: t.rows[0].classList.contains('tr') && getComputedStyle(t.rows[0]).display,
					placeholder,
					row: row.classList.contains('tr') && getComputedStyle(row).display,
					titles: Array.from(row.cells).map(c => c.getAttribute('data-title')),
					wide: document.documentElement.scrollWidth,
					cellsInside: Array.from(t.querySelectorAll('td')).every(c => c.getBoundingClientRect().right <= 390)
				};
			}, [ fn[0], css ]);
			assert.deepEqual(got, { table: true, head: 'none', placeholder: true, row: 'flex', titles: [ 'Host', 'Address', 'MAC', 'Device' ], wide: 390, cellsInside: true });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('OpenClash on a phone: a plain cell grows to its editor, a config file\'s traffic spans the card, Update sits beside Edit', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const css = fs.readFileSync(path.join(__dirname, '..', '..', 'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css'), 'utf8');
			const got = await page.evaluate(async css => {
				const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				const btn = (cls, v) => '<input type="button" class="cbi-button ' + cls + '" value="' + v + '">';
				const show = async (pageName, html) => {
					document.head.innerHTML = '<style>' + css + '</style>';
					document.body.className = 'vt-auth';
					document.body.setAttribute('data-page', pageName);
					document.body.innerHTML = '<main id="maincontent" class="vt-main"><div class="cbi-section"><table class="table">' + html + '</table></div></main>';
					await frame();
				};
				const box = sel => document.querySelector(sel).getBoundingClientRect();
				const out = {};

				/* Config Manage: the file list, and the editor in a plain <td> */
				await show('admin-services-openclash-config',
					'<tr class="tr cbi-section-table-row" id="file">' +
					'<td class="td" data-title="Name">a.yaml</td><td class="td" data-title="Size">12 KB</td>' +
					'<td class="td" data-title="Traffic" id="sub"><div class="oc-sub-info">1.2 GB / 100 GB</div></td><td class="td" data-title="Updated">12-23</td>' +
					'<td class="td cbi-section-actions" data-title="Actions"><div class="oc-actions-menu">' + btn('cbi-input-apply', 'Switch') + '</div></td></tr>' +
					'<tr class="tr"><td class="cbi-value oc-merge-value" id="ed"><div style="height:700px"></div></td></tr>' +
					'<tr class="tr"><td class="td" id="below">next</td></tr>');
				out.subFull = Math.abs(box('#sub').width - box('#file').width) < 2;
				out.editorGrows = box('#ed').height >= 700 && box('#below').top >= box('#ed').bottom - 1;

				/* Config Subscribe: Update in its own cell, Edit and ... after it */
				await show('admin-services-openclash-config-subscribe',
					'<tr class="tr cbi-section-table-row">' +
					'<td class="td" data-title="Name">sub</td><td class="td" data-title="Address">example</td>' +
					'<td class="td" data-title="Update" id="upd">' + btn('cbi-input-reload', 'Update') + '</td>' +
					'<td class="td cbi-section-actions" id="acts">' + btn('cbi-button-edit', 'Edit') + btn('cbi-button-remove', '...') + '</td></tr>');
				out.sameRow = Math.abs(box('#upd').top - box('#acts').top) < 2;
				out.wide = document.documentElement.scrollWidth;
				return out;
			}, css);
			assert.deepEqual(got, { subFull: true, editorGrows: true, sameRow: true, wide: 390 });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('OpenClash\'s own select arrow: a select as wide as its choice keeps the words clear of the arrow', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const css = fs.readFileSync(path.join(__dirname, '..', '..', 'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css'), 'utf8');
			const got = await page.evaluate(async css => {
				/* OpenClash's own rules for it (oc-common.css 0.48): an arrow on
				   the wrapper .75rem from the right, .75rem of padding */
				const oc = '.oc .form-select-wrapper { position: relative; }' +
					'.oc .form-select-wrapper::after { content: ""; position: absolute; right: 12px; top: 50%; border: 4px solid transparent; border-top-color: #888; }' +
					'.oc .form-select { width: auto; padding: 10px 12px; background: #fff !important; }';
				document.head.innerHTML = '<style>' + css + '</style><style>' + oc + '</style>';
				document.body.className = 'vt-auth';
				document.body.innerHTML = '<main id="maincontent" class="vt-main"><div class="oc"><div class="form-select-wrapper">' +
					'<select class="form-select" id="s"><option>Config File (.yaml)</option></select></div></div></main>';
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				const sel = document.getElementById('s'), st = getComputedStyle(sel);
				/* the arrow takes 12 px + 8 px from the right: the words end before it */
				return { clear: parseFloat(st.paddingRight) >= 12 + 8 + 4 };
			}, css);
			assert.deepEqual(got, { clear: true });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('OpenClash on a phone: its "* { padding: 0 }" leaves the buttons their inset; Authentication keeps Enable, Username, Password on one line, each named', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			const css = fs.readFileSync(path.join(__dirname, '..', '..', 'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css'), 'utf8');
			const got = await page.evaluate(async css => {
				/* OpenClash's own rules for these (oc-common.css 0.48), loaded after the theme */
				const oc = '* { margin: 0; padding: 0; }' +
					'table.cbi-section-table > tbody > tr > td::before { content: none !important; display: none !important; }' +
					'.oc .btn { padding: 0 16px; }';
				document.head.innerHTML = '<style>' + css + '</style><style>' + oc + '</style>';
				document.body.className = 'vt-auth';
				document.body.setAttribute('data-page', 'admin-services-openclash-config-overwrite');
				document.body.innerHTML = '<main id="maincontent" class="vt-main">' +
					'<div class="cbi-section cbi-tblsection" id="cbi-openclash-authentication"><table class="table cbi-section-table"><tbody>' +
					'<tr class="tr cbi-section-table-row">' +
					'<td class="td cbi-value-field" data-title="Enable" id="en"><div class="cbi-checkbox"><input type="checkbox" checked></div></td>' +
					'<td class="td cbi-value-field" data-title="Username" id="us"><input type="text" class="cbi-input-text"></td>' +
					'<td class="td cbi-value-field" data-title="Password" id="pw"><input type="text" class="cbi-input-text"></td>' +
					'<td class="td cbi-section-table-cell cbi-section-actions"><div><input class="btn cbi-button cbi-button-remove" type="submit" value="Delete"></div></td></tr>' +
					'</tbody></table><div class="cbi-section-create"><input class="btn cbi-button cbi-button-add" type="submit" value="Add" id="add"></div></div>' +
					'<div class="oc"><button class="btn" id="own">Upload</button></div></main>';
				await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				const top = id => Math.round(document.getElementById(id).getBoundingClientRect().top);
				const pad = id => parseFloat(getComputedStyle(document.getElementById(id)).paddingLeft);
				return {
					addInset: pad('add') >= 8,
					ownKept: pad('own') === 16,
					oneLine: top('en') === top('us') && top('us') === top('pw'),
					named: [ 'en', 'us', 'pw' ].map(id => getComputedStyle(document.getElementById(id), '::before').content),
					wide: document.documentElement.scrollWidth
				};
			}, css);
			assert.deepEqual(got, { addInset: true, ownKept: true, oneLine: true, named: [ '"Enable"', '"Username"', '"Password"' ], wide: 390 });
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('sheets on a phone: pulled down they follow the finger, a fling closes them, standing still springs back', async () => {
		const page = await driver.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
		try {
			await page.goto(baseUrl + '/?scenario=router');
			await waitReady(page);
			/* the theme's menu sheet: its helper, taken out of menu-vantage.js */
			const shell = fs.readFileSync(path.join(__dirname, '..', '..', 'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js'), 'utf8');
			const fn = /\nfunction swipeToClose\(o\) \{\n[\s\S]*?\n\}\n/.exec(shell);
			assert.ok(fn, 'menu-vantage.js has swipeToClose()');
			const got = await page.evaluate(async src => {
				const sleep = ms => new Promise(r => setTimeout(r, ms));
				const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
				const touch = (el, type, x, y) => {
					const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
					const ev = new TouchEvent(type, { touches: type === 'touchend' ? [] : [ t ], targetTouches: type === 'touchend' ? [] : [ t ],
						changedTouches: [ t ], bubbles: true, cancelable: true, composed: true });
					return !el.dispatchEvent(ev);
				};
				/* a finger from the middle of el down through ys (each 16 ms
				   apart), then held still for `hold` ms before letting go;
				   reports whether the first move was held and the sheet's
				   transform while the finger was down */
				const pull = async (el, sheet, ys, hold) => {
					const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + Math.min(r.height / 2, 30);
					touch(el, 'touchstart', x, y);
					const first = touch(el, 'touchmove', x, y + ys[0]);
					for (const dy of ys.slice(1)) { await sleep(16); touch(el, 'touchmove', x, y + dy); }
					await frame();
					const during = sheet.style.transform;
					if (hold) await sleep(hold);
					touch(el, 'touchend', x, y + ys[ys.length - 1]);
					return { first, during };
				};
				const fling = [ 10, 40, 90, 150 ], slow = [ 10, 40, 90, 150 ];
				const v = window.__vantageView, out = {};

				const drawer = document.querySelector('.vt-drawer'), back = document.querySelector('.vt-drawer-back');
				const head = document.querySelector('.vt-drawer-head'), body = document.querySelector('.vt-drawer-body');
				const open = async () => { v.openDrawer('client', v.m.clients[0].mac); await frame(); await sleep(300); };
				const isOpen = () => !!v.ui.drawer && !drawer.hidden;

				await open();
				const held = await pull(head, drawer, slow, 200);
				await sleep(600);
				out.drawerHeld = { first: held.first, follows: /translateY\(1[0-9]{2}(\.\d+)?px\)/.test(held.during), open: isOpen(), back: drawer.style.transform };

				const flung = await pull(head, drawer, fling, 0);
				await sleep(400);
				out.drawerFlung = { open: isOpen(), backOpacity: back.style.opacity, transform: drawer.style.transform };
				for (let i = 0; i < 50 && !drawer.hidden; i++) await sleep(20);
				out.drawerHidden = drawer.hidden;

				/* from the body: at the top it pulls the drawer, scrolled down it scrolls */
				await open();
				const tall = document.createElement('div');
				tall.style.height = '3000px';
				body.appendChild(tall);
				body.scrollTop = 300;
				await frame();
				const scrolled = await pull(tall, drawer, fling, 0);
				await sleep(400);
				out.bodyScrolled = { first: scrolled.first, open: isOpen() };
				const up = await pull(tall, drawer, [ -10, -40, -90 ], 0);
				await sleep(400);
				out.bodyUp = { first: up.first, open: isOpen() };
				body.scrollTop = 0;
				await frame();
				const fromTop = await pull(tall, drawer, fling, 0);
				await sleep(400);
				out.bodyTop = { first: fromTop.first, open: isOpen() };
				tall.remove();

				/* the theme's menu sheet, on a stand-in */
				(0, eval)(src + '\nwindow.__swipe = swipeToClose;');
				const scrim = document.createElement('div');
				scrim.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:280';
				const sheet = document.createElement('div');
				sheet.style.cssText = 'position:fixed;left:0;right:0;bottom:56px;height:300px;overflow:auto;background:#fff;z-index:290';
				sheet.appendChild(document.createElement('div')).style.height = '1000px';
				document.body.append(scrim, sheet);
				let closed = 0;
				window.__swipe({ sheet, back: () => scrim, active: () => !sheet.hidden, close: () => { closed++; sheet.hidden = scrim.hidden = true; } });
				const sHeld = await pull(sheet.firstChild, sheet, slow, 200);
				await sleep(600);
				out.menuHeld = { follows: /translateY\(1[0-9]{2}(\.\d+)?px\)/.test(sHeld.during), closed, transform: sheet.style.transform };
				await pull(sheet.firstChild, sheet, fling, 0);
				await sleep(400);
				out.menuFlung = { closed, hidden: sheet.hidden, transform: sheet.style.transform, scrim: scrim.style.opacity };
				sheet.remove(); scrim.remove();
				return out;
			}, fn[0]);
			assert.deepEqual(got, {
				drawerHeld: { first: true, follows: true, open: true, back: '' },
				drawerFlung: { open: false, backOpacity: '', transform: '' },
				drawerHidden: true,
				bodyScrolled: { first: false, open: true },
				bodyUp: { first: false, open: true },
				bodyTop: { first: true, open: false },
				menuHeld: { follows: true, closed: 0, transform: '' },
				menuFlung: { closed: 1, hidden: true, transform: '', scrim: '' }
			});
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('paired AP: observed link and delivery counters survive a poll on a phone', async () => {
		const page = await driver.newPage({ viewport: { width: 320, height: 800 } });
		try {
			await page.goto(baseUrl + '/?scenario=apstats');
			await waitReady(page);
			const info = await page.evaluate(async () => {
				const v = window.__vantageView;
				const c = v.m.clients.find(x => x.mac === '00:00:5e:00:53:41');
				const mark = () => Array.from(document.querySelectorAll('#vt-clients .vt-pill')).some(el =>
					el.title === 'Wi-Fi 4 link observed on a Wi-Fi 6 radio' && el.getClientRects().length);
				const before = mark();
				v.openDrawer('client', c.mac);
				await window.__vantageTriggerPoll();
				await new Promise(resolve => requestAnimationFrame(resolve));
				const details = Array.from(document.querySelectorAll('.vt-drawer .vt-kv dd')).filter(el =>
					/link observed|retries/.test(el.textContent));
				const values = Array.from(document.querySelectorAll('.vt-drawer .vt-kv dd')).filter(el =>
					el.getClientRects().length && (el.textContent === '0 dBm' || el.textContent === '80 MHz'));
				return { before, after: mark(), counts: details.map(el => el.textContent), radio: values.map(el => el.textContent),
					fits: details.every(el => el.getClientRects().length && el.scrollWidth <= el.clientWidth + 1) };
			});
			assert.deepEqual(info, { before: true, after: true,
				radio: [ '80 MHz', '0 dBm' ], counts: [ 'Wi-Fi 4 link observed on a Wi-Fi 6 radio', '800 sent · 400 retries · 200 failed' ], fits: true });
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Multi-WAN: a custom-named second line keeps its own address through failover', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=failover');
			await waitReady(page);
			const state = () => page.evaluate(() => {
				const main = document.querySelector('.vt-node-gw:not(.vt-node-line)');
				return [ main.querySelector('.vt-node-title').textContent, main.title,
					document.querySelector('.vt-node-ap .vt-node-addr').textContent,
					document.querySelectorAll('.vt-node-gw').length ];
			});
			const both = [ '203.0.113.10', 'Gateway 203.0.113.1', '192.0.2.1', 2 ];
			assert.deepEqual(await state(), both);
			for (let i = 0; i < 3; i++) {
				await page.evaluate(() => window.__vantageTriggerPoll());
				await waitLayout(page);
				assert.deepEqual(await state(), i === 2 ? both : [ '203.0.113.18', 'Gateway 203.0.113.17', '192.0.2.1', 1 ]);
			}
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Multi-WAN: IPv4 weights follow each line and disappear when the lookup fails', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=weighted');
			await waitReady(page);
			const labels = () => page.evaluate(() => Array.from(document.querySelectorAll('.vt-node-gw .vt-node-tag'))
				.filter(n => n.getBoundingClientRect().width > 0).map(n => [ n.textContent, n.scrollWidth <= n.clientWidth + 1 ]));
			const expected = [ [ 'IPv4 weight 2', true ], [ 'IPv4 weight 1', true ] ];
			assert.deepEqual(await labels(), expected);
			await page.setViewport(380, 800);
			await waitLayout(page);
			assert.deepEqual(await labels(), expected);
			await page.evaluate(async () => { window.__vantageRoutesLost = true; await window.__vantageTriggerPoll(); });
			await waitLayout(page);
			assert.deepEqual(await labels(), [ [ 'default route', true ] ], 'no stale weights');
			await page.evaluate(async () => { window.__vantageRoutesLost = false; await window.__vantageTriggerPoll(); });
			await waitLayout(page);
			assert.deepEqual(await labels(), expected);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Multi-WAN: secondary rates follow their wire and the switch port supplies link speed', async () => {
		const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=multiwan');
			await waitReady(page);
			assert.ok(await page.evaluate(() => !!window.__vantageView.swState.switch0),
				'the initial load requests the switch before the first live poll');
			await page.evaluate(async () => {
				for (let i = 0; i < 3; i++) await window.__vantageTriggerPoll();
			});
			await waitLayout(page);
			const desktop = await page.evaluate(() => {
				const main = document.querySelector('.vt-path > .vt-link-label');
				const card = document.querySelector('.vt-lines > .vt-node-line');
				const label = document.querySelector('.vt-lines > .vt-link-label');
				const box = card.getBoundingClientRect(), middle = (box.top + box.bottom) / 2;
				const dn = label.querySelector('.vt-link-down'), up = label.querySelector('.vt-link-up');
				return {
					aligned: Math.abs(main.getBoundingClientRect().left - label.getBoundingClientRect().left) < 1,
					straddles: dn.getBoundingClientRect().bottom <= middle && up.getBoundingClientRect().top >= middle,
					label: label.querySelector('.vt-link-meta').textContent,
					download: dn.querySelector('b').textContent,
					upload: up.querySelector('b').textContent
				};
			});
			assert.ok(desktop.aligned && desktop.straddles, 'the label shares the main column and straddles the secondary wire');
			assert.equal(desktop.label, 'LAN 2 · 1G FD', 'the otherwise unused switch is read and its port supplies the speed');
			assert.match(desktop.download, /^\d/);
			assert.match(desktop.upload, /^\d/);

			await page.setViewport(380, 800);
			await waitLayout(page);
			const stacked = await page.evaluate(() => {
				const card = document.querySelector('.vt-lines > .vt-node-line').getBoundingClientRect();
				const label = document.querySelector('.vt-lines > .vt-link-label').getBoundingClientRect();
				const path = document.querySelector('.vt-path').getBoundingClientRect();
				return label.top >= card.bottom && label.right <= path.right + 1;
			});
			assert.ok(stacked, 'on a phone the label stays below its card and inside the path');

			await page.evaluate(() => window.__vantageView.setPathForm('compact'));
			for (const width of [ 960, 380 ]) {
				await page.setViewport(width, 800);
				await waitLayout(page);
				const compact = await page.evaluate(() => {
					const path = document.querySelector('.vt-path-compact');
					const card = path.querySelector('.vt-lines > .vt-node-line').getBoundingClientRect();
					const label = path.querySelector('.vt-lines > .vt-link-label').getBoundingClientRect();
					const primary = path.querySelector(':scope > .vt-link-label .vt-link-down').getBoundingClientRect();
					const secondary = path.querySelector('.vt-lines .vt-link-down').getBoundingClientRect();
					return {
						stacked: label.top >= card.bottom && label.right <= path.getBoundingClientRect().right + 1,
						aligned: Math.abs(primary.left - secondary.left) < 1
					};
				});
				assert.ok(compact.stacked && compact.aligned, 'compact at ' + width + ' px stacks both rates on the same left edge');
			}
			assert.deepEqual(page.consoleErrors, []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Bootstrap fallback (?theme=bootstrap): renders cleanly without Vantage theme CSS', async () => {
		const page = await driver.newPage({ viewport: { width: 1280, height: 900 } });
		try {
			await page.goto(baseUrl + '/?scenario=router&theme=bootstrap');
			await waitReady(page);
			const info = await page.evaluate(() => ({
				hasApp: !!document.querySelector('.vt-app'),
				rows: document.querySelectorAll('#vt-clients tbody tr.vt-row').length,
				themeLinks: document.querySelectorAll('link[href*="vantage.css"]').length
			}));
			assert.equal(info.hasApp, true, '.vt-app mounted under Bootstrap');
			assert.ok(info.rows >= 6, 'clients table rendered under Bootstrap');
			assert.equal(info.themeLinks, 0, 'no Vantage theme stylesheet loaded');
			/* themeInstalled() deliberately probes menu-vantage.js (expected 404 under Bootstrap) */
			assert.deepEqual(page.consoleErrors.filter(e => !/404 \(Not Found\)/.test(e)), []);
			assert.deepEqual(page.pageErrors, []);
		} finally { await page.close(); }
	});

	await run('Pages: installer choices, login card and wired demo under the project prefix', () => require('./site')(driver));

	return results;
}

async function main() {
	const urlArg = process.argv.indexOf('--url');
	let baseUrl = urlArg >= 0 ? process.argv[urlArg + 1].replace(/\/$/, '') : null;
	let server = null;
	if (!baseUrl) {
		server = createServer();
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		baseUrl = `http://127.0.0.1:${server.address().port}`;
	}

	const browserArg = process.argv.indexOf('--browsers');
	const wanted = (browserArg >= 0 ? process.argv[browserArg + 1] : process.env.E2E_BROWSERS || '')
		.split(',').map(s => s.trim()).filter(Boolean);

	const pw = loadPlaywright();
	try {
		if (pw) {
			const list = wanted.length ? wanted : [ 'chromium', 'firefox', 'webkit' ];
			for (const name of list) {
				console.log(`==> E2E (${name} via Playwright)`);
				const driver = await launchPlaywrightBrowser(pw, name);
				try { await runSuite(driver, baseUrl); }
				finally { await driver.close(); }
			}
		} else {
			const bin = findChromium();
			if (!bin) {
				console.error('Neither Playwright nor a local Chromium binary was found.');
				console.error('Install Playwright (e.g. PLAYWRIGHT_DIR=/tmp/pw) or set CHROMIUM_BIN.');
				process.exit(1);
			}
			console.log(`==> E2E (chromium via built-in CDP: ${bin})`);
			const driver = await launchCdpChromium(bin);
			try { await runSuite(driver, baseUrl); }
			finally { await driver.close(); }
		}
		console.log('==> All E2E browser checks passed');
	} finally {
		if (server) await new Promise(resolve => server.close(resolve));
	}
}

main().catch(err => {
	console.error(err && err.stack || err);
	process.exit(1);
});
