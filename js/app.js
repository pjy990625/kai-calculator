/*
 * Kai Calculator — UI.
 *
 * Talks to Supabase only through window.KaiApi (js/api.js). All permission
 * rules (PINs, what servers may change, what the kitchen login may see,
 * admin-only actions) are enforced by the database; the checks here only
 * decide what to show.
 *
 * Logins: 'staff' = the servers' PIN, 'kitchen' = the kitchen PIN (views the
 * kitchen and sushi bar only), 'admin' = everything.
 *
 * All user-provided text is inserted with textContent (via el()), never innerHTML.
 */
(function () {
	'use strict';

	const C = window.KaiCalc;
	const I = window.KaiI18n;
	const API = window.KaiApi;
	const TOKEN_KEY = 'kai-calculator:token';
	const LANG_KEY = 'kai-calculator:lang';
	const SIDE_KEY = 'kai-calculator:side';

	const S = {
		token: null,
		role: null,
		today: null,
		retentionStart: null,
		settings: null,
		servers: [],
		schedule: [], // the servers' weekly schedule: [{weekday 1–7, shift, server_id, time}]
		side: 'server', // admin: which side the tabs show, 'server' | 'kitchen' (see side())
		tab: 'entry',
		entryDate: null,
		entryShift: 'day', // which tab of the daily entry card is open: 'day' | 'night' | 'sum'
		entryShiftDate: null, // the date entryShift was chosen for
		unlock: null, // { date }: a past date opened with "Edit", until Done is tapped (see dayLock)
		reportKind: 'period', // 'period' | 'month'
		reportDate: null,
		personId: null, // set: Reports shows this server's hours day by day
		kitchenDate: null, // the date the kitchen's Daily entry shows
		kitchenPersonId: null, // set: the kitchen's Reports shows this person's hours day by day
	};
	let lang = 'en';
	let renderSeq = 0;
	// The open entry form ({flush, leave, restore, unsaved}) — daily tips or kitchen
	// hours — so leaving it can save first (restore: go back to it).
	let entryForm = null;
	const AUTOSAVE_MS = 1500;
	// Typing that can still become a valid value (see softValue).
	const UNFINISHED_HOURS = /^\d{0,2}(?:[.,][27]?|:[0-5]?)$/; // 2. 2.2 2.7 5: 5:4
	const UNFINISHED_MONEY = /^[\d,]*\d[.,]$/;               // 400. 400,

	/* ------------------------------------------------------------------ */
	/* Small helpers                                                       */
	/* ------------------------------------------------------------------ */

	function t(key, vars) {
		return I.t(lang, key, vars);
	}

	function lsGet(k) {
		try {
			return window.localStorage.getItem(k);
		} catch (e) {
			return null;
		}
	}

	function lsSet(k, v) {
		try {
			window.localStorage.setItem(k, v);
		} catch (e) { /* private mode: works until the tab closes */ }
	}

	function lsRemove(k) {
		try {
			window.localStorage.removeItem(k);
		} catch (e) { /* ignore */ }
	}

	/* ------------------------------------------------------------------ */
	/* Error log — unexpected errors are kept on this phone and sent to    */
	/* the database (public.log_errors). The admin sees them in Settings.  */
	/* ------------------------------------------------------------------ */

	const ERRLOG_KEY = 'kai-calculator:errors';
	const ERRLOG_KEEP = 30;
	// Not sent yet (also kept in localStorage, so a reload or no signal loses nothing).
	let errQueue = (function () {
		try {
			const saved = JSON.parse(lsGet(ERRLOG_KEY) || '[]');
			return Array.isArray(saved) ? saved : [];
		} catch (e) {
			return [];
		}
	}());
	let errTimer = null;
	let errSending = false;

	function saveErrorQueue() {
		if (errQueue.length) {
			lsSet(ERRLOG_KEY, JSON.stringify(errQueue));
		} else {
			lsRemove(ERRLOG_KEY);
		}
	}

	function logError(code, message, context) {
		errQueue.push({
			id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
			at: new Date().toISOString(),
			code: String(code || 'unknown').slice(0, 40),
			message: String(message || '').slice(0, 1000),
			context: String(context || '').slice(0, 2000),
			page: String(S.tab || ''),
			ua: String(navigator.userAgent || '').slice(0, 300),
		});
		errQueue = errQueue.slice(-ERRLOG_KEEP);
		saveErrorQueue();
		clearTimeout(errTimer);
		errTimer = setTimeout(flushErrors, 2000);
	}

	/** Send what is waiting. Quietly gives up (and tries later) when offline or logged out. */
	async function flushErrors() {
		if (errSending || !S.token || !errQueue.length) {
			return;
		}
		const batch = errQueue.slice(0, 20);
		errSending = true;
		try {
			await API.rpc('log_errors', { p_token: S.token, p_entries: batch });
		} catch (e) {
			return;
		} finally {
			errSending = false;
		}
		const sent = batch.map(function (x) { return x.id; });
		errQueue = errQueue.filter(function (x) { return sent.indexOf(x.id) < 0; });
		saveErrorQueue();
		if (errQueue.length) {
			flushErrors();
		}
	}

	API.onError = function (e, fn) {
		if ('log_errors' === fn || (e && e.expected)) {
			return; // normal answers (wrong input, locked day, …) are not problems
		}
		logError(e && e.code, e && (e.detail || e.message), 'rpc ' + fn);
	};
	window.addEventListener('error', function (ev) {
		if (!ev.message || 'Script error.' === ev.message) {
			return; // no details (e.g. a browser extension)
		}
		logError('js', ev.message, (ev.filename || '') + ':' + ev.lineno + ':' + ev.colno + (ev.error && ev.error.stack ? '\n' + ev.error.stack : ''));
	});
	window.addEventListener('unhandledrejection', function (ev) {
		const r = ev.reason;
		if (r instanceof API.ApiError) {
			return; // already recorded by API.onError
		}
		logError('js', r && r.message ? r.message : String(r), r && r.stack ? r.stack : 'unhandled promise');
	});
	window.addEventListener('online', function () { flushErrors(); });

	function el(tag, props, children) {
		const node = document.createElement(tag);
		if (props) {
			Object.keys(props).forEach(function (k) {
				const v = props[k];
				if (v === null || v === undefined || v === false) {
					return;
				}
				if (k === 'class') {
					node.className = v;
				} else if (k === 'text') {
					node.textContent = v;
				} else if (k.indexOf('on') === 0) {
					node.addEventListener(k.slice(2), v);
				} else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') {
					node[k] = v;
				} else {
					node.setAttribute(k, v === true ? '' : String(v));
				}
			});
		}
		appendChildren(node, children);
		return node;
	}

	function appendChildren(node, children) {
		if (children === null || children === undefined || children === false) {
			return;
		}
		if (Array.isArray(children)) {
			children.forEach(function (c) { appendChildren(node, c); });
		} else if (children instanceof Node) {
			node.appendChild(children);
		} else {
			node.appendChild(document.createTextNode(String(children)));
		}
	}

	function locale() {
		return 'ko' === lang ? 'ko-KR' : 'en-US';
	}

	// Formatters are slow to build and money() runs on every keystroke: one per language.
	const formatters = {};
	function formatter(name, make) {
		const key = name + ':' + lang;
		return formatters[key] || (formatters[key] = make(locale()));
	}

	/** $430 for whole dollars, $40.91 when there are cents (never $40.9). */
	function money(cents) {
		const digits = cents % 100 === 0 ? 0 : 2;
		return formatter('money' + digits, function (loc) {
			return new Intl.NumberFormat(loc, {
				style: 'currency',
				currency: 'USD',
				currencyDisplay: 'narrowSymbol',
				minimumFractionDigits: digits,
				maximumFractionDigits: digits,
			});
		}).format(cents / 100);
	}

	/** Local clock time ("9:41 PM"), with the date too when `withDate`. */
	function niceTime(date, withDate) {
		return formatter(withDate ? 'datetime' : 'time', function (loc) {
			return new Intl.DateTimeFormat(loc, withDate
				? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
				: { hour: 'numeric', minute: '2-digit' });
		}).format(date);
	}

	function roleLabel(role) {
		return 'admin' === role ? t('roleAdmin') : ('kitchen' === role ? t('roleKitchen') : t('roleStaff'));
	}

	function niceDate(iso, withWeekday) {
		const opts = { month: 'short', day: 'numeric', timeZone: 'UTC' };
		if (withWeekday) {
			opts.weekday = 'short';
		}
		return new Intl.DateTimeFormat(locale(), opts).format(new Date(C.toUtcMs(iso)));
	}

	function rangeLabel(from, to) {
		return niceDate(from) + ' – ' + niceDate(to) + ', ' + to.slice(0, 4);
	}

	function monthLabel(ym) {
		return new Intl.DateTimeFormat(locale(), { year: 'numeric', month: 'long', timeZone: 'UTC' })
			.format(new Date(C.toUtcMs(ym + '-01')));
	}

	function toast(msg, kind) {
		const box = document.getElementById('toast');
		const item = el('div', { class: 'toast' + (kind ? ' ' + kind : ''), role: 'status', text: msg });
		box.replaceChildren(item);
		setTimeout(function () { item.remove(); }, kind === 'error' ? 6000 : 3000);
	}

	function download(filename, content, type) {
		const url = URL.createObjectURL(new Blob([content], { type: type }));
		const a = el('a', { href: url, download: filename });
		document.body.appendChild(a);
		a.click();
		a.remove();
		setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
	}

	function segmented(options, current, onPick) {
		return el('div', { class: 'segmented', role: 'group' }, options.map(function (o) {
			return el('button', {
				type: 'button',
				class: o.value === current ? 'is-on' : '',
				'aria-pressed': o.value === current ? 'true' : 'false',
				onclick: function () { onPick(o.value); },
			}, o.label);
		}));
	}

	function errMessage(e) {
		const code = e && e.code ? e.code : 'server';
		const key = 'err_' + code;
		const msg = t(key, { months: S.settings ? S.settings.retention_months : 12 });
		return msg === key ? t('err_server') : msg;
	}

	/** Disable a button while an async action runs (prevents double saves). */
	async function busy(button, fn) {
		if (button) {
			button.disabled = true;
		}
		try {
			return await fn();
		} finally {
			if (button) {
				button.disabled = false;
			}
		}
	}

	/** Shows an API error. Returns true if the user had to log in again. */
	function handleError(e) {
		if (e && e.code === 'not_authenticated') {
			clearSession();
			renderLogin(t('sessionExpired'));
			return true;
		}
		toast(errMessage(e), 'error');
		return false;
	}

	function isAdmin() {
		return 'admin' === S.role;
	}

	function isKitchenLogin() {
		return 'kitchen' === S.role;
	}

	/** 'server' | 'kitchen' | 'sushi' (rows from an older database have no team: servers). */
	function teamOf(person) {
		return person.team || 'server';
	}

	/** Servers only (the admin's list also has the kitchen and sushi bar). */
	function serverStaff() {
		return S.servers.filter(function (x) { return 'server' === teamOf(x); });
	}

	/** Kitchen and sushi bar (empty for the servers' login). */
	function kitchenStaff() {
		return S.servers.filter(function (x) { return 'server' !== teamOf(x); });
	}

	/**
	 * Which side the tabs show: 'server' | 'kitchen'. Each login has its own
	 * side; the admin switches between the two at the top.
	 */
	function side() {
		if (isKitchenLogin()) {
			return 'kitchen';
		}
		return isAdmin() && 'kitchen' === S.side ? 'kitchen' : 'server';
	}

	/** The main tabs (settings is the gear button). Only the servers' side has a schedule. */
	function mainTabs() {
		return 'kitchen' === side() ? ['entry', 'report', 'staff'] : ['entry', 'report', 'schedule', 'staff'];
	}

	/* ------------------------------------------------------------------ */
	/* Session                                                             */
	/* ------------------------------------------------------------------ */

	function clearSession() {
		entryForm = null;
		S.unlock = null;
		S.token = null;
		S.role = null;
		lsRemove(TOKEN_KEY);
	}

	async function refreshBootstrap() {
		const b = await API.rpc('get_bootstrap', { p_token: S.token });
		S.role = b.role;
		S.today = b.today;
		S.retentionStart = b.retention_start;
		S.settings = b.settings;
		S.servers = C.sortServers(b.servers || []); // always alphabetical
		S.schedule = Array.isArray(b.schedule) ? b.schedule : []; // older database: none
		if (!S.kitchenDate) {
			S.kitchenDate = S.today;
		}
		setTimeout(flushErrors, 0); // signed in and online: send errors saved earlier
		if (!S.entryDate) {
			S.entryDate = S.today;
		}
		if (!S.reportDate) {
			S.reportDate = S.today;
		}
	}

	async function boot() {
		lang = lsGet(LANG_KEY) || I.detect();
		S.side = 'kitchen' === lsGet(SIDE_KEY) ? 'kitchen' : 'server'; // the admin's last side
		document.documentElement.lang = lang;
		if (!API.configured()) {
			renderSetupNeeded();
			return;
		}
		S.token = lsGet(TOKEN_KEY);
		if (!S.token) {
			renderLogin();
			return;
		}
		renderShell();
		setMain(loadingCard());
		try {
			await refreshBootstrap();
		} catch (e) {
			if (!handleError(e)) {
				setMain(errorCard(errMessage(e), boot));
			}
			return;
		}
		render();
	}

	/* ------------------------------------------------------------------ */
	/* Layout                                                              */
	/* ------------------------------------------------------------------ */

	function setMain(node) {
		const main = document.getElementById('app');
		main.replaceChildren(node);
	}

	function loadingCard() {
		return el('section', { class: 'card empty muted', 'aria-busy': 'true', text: t('loading') });
	}

	function errorCard(msg, retry) {
		return el('section', { class: 'card empty' }, [
			el('p', { class: 'notice error', text: msg }),
			retry ? el('button', { type: 'button', class: 'btn', onclick: retry }, t('retry')) : null,
		]);
	}

	/** Gear (settings) icon as inline SVG; it follows the text colour. */
	function gearIcon() {
		const NS = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(NS, 'svg');
		[['viewBox', '0 0 24 24'], ['width', '22'], ['height', '22'], ['fill', 'none'], ['stroke', 'currentColor'],
			['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]
			.forEach(function (a) { svg.setAttribute(a[0], a[1]); });
		const circle = document.createElementNS(NS, 'circle');
		circle.setAttribute('cx', '12');
		circle.setAttribute('cy', '12');
		circle.setAttribute('r', '3');
		const path = document.createElementNS(NS, 'path');
		path.setAttribute('d', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z');
		svg.appendChild(circle);
		svg.appendChild(path);
		return svg;
	}

	/** The entry save bar sticks right under the header, whose height varies (notch, font size). */
	function syncTopbarHeight() {
		const bar = document.querySelector('.topbar');
		const h = bar && 'sticky' === window.getComputedStyle(bar).position ? bar.offsetHeight : 0;
		document.documentElement.style.setProperty('--topbar-h', h + 'px');
	}
	window.addEventListener('resize', syncTopbarHeight);

	function renderShell() {
		const name = S.settings && S.settings.restaurant_name;
		document.title = (name ? name + ' · ' : '') + t('appTitle');
		document.getElementById('app-title').textContent = name || t('appTitle');
		// Right end of the header: role badge, then the settings (gear) button.
		const actions = document.getElementById('brand-actions');
		actions.replaceChildren();
		if (S.role) {
			appendChildren(actions, [
				el('span', { class: 'badge ' + (isAdmin() ? 'admin' : (isKitchenLogin() ? 'kitchen' : 'on')), text: roleLabel(S.role) }),
				el('button', {
					type: 'button',
					class: 'icon-btn' + ('settings' === S.tab ? ' is-on' : ''),
					'aria-label': t('tabSettings'),
					title: t('tabSettings'),
					'aria-pressed': 'settings' === S.tab ? 'true' : 'false',
					onclick: function () {
						S.tab = 'settings';
						render();
					},
				}, gearIcon()),
			]);
		}
		const tabs = document.getElementById('tabs');
		const sides = document.getElementById('side-switch'); // missing in an older cached page
		if (sides) {
			// The admin: Servers | Kitchen & sushi bar, above the tabs.
			sides.replaceChildren(isAdmin() ? segmented([
				{ value: 'server', label: t('sideServers') },
				{ value: 'kitchen', label: t('sideKitchen') },
			], side(), function (v) {
				if (needsDone()) {
					renderShell(); // put the switch back
					return;
				}
				S.side = v;
				lsSet(SIDE_KEY, v);
				if ('settings' === S.tab) {
					S.tab = 'entry';
				}
				S.personId = null;
				S.kitchenPersonId = null;
				render();
			}) : '');
			sides.hidden = !isAdmin();
		}
		if (!S.role) {
			tabs.replaceChildren();
			return;
		}
		const labels = { entry: t('tabEntry'), report: t('tabReport'), schedule: t('tabSchedule'), staff: 'kitchen' === side() ? t('tabPeople') : t('tabStaff') };
		tabs.replaceChildren.apply(tabs, mainTabs().map(function (k) {
			return [k, labels[k]];
		}).map(function (tb) {
			const on = S.tab === tb[0];
			return el('button', {
				type: 'button',
				role: 'tab',
				class: 'tab' + (on ? ' is-on' : ''),
				'aria-selected': on ? 'true' : 'false',
				onclick: function () {
					S.tab = tb[0];
					S.personId = null; // a tab always opens on its main view
					S.kitchenPersonId = null;
					render();
				},
			}, tb[1]);
		}));
		syncTopbarHeight();
	}

	/**
	 * Closes the open entry form before the page changes, saving what was typed
	 * first. Returns false to stay (a past day still needs Done, or the user
	 * chose to fix something: the side, tab and date are put back), else the
	 * save to wait for (or null). `endEdit`: Done or Delete ends the edit here.
	 */
	function closeForm(endEdit) {
		const form = entryForm;
		if (!form) {
			return null;
		}
		const wait = !endEdit && needsDone() ? false : form.leave();
		if (false === wait) {
			form.restore();
			return false;
		}
		entryForm = null;
		S.unlock = null;
		return wait;
	}

	function render() {
		const wait = closeForm(false);
		if (false === wait) {
			renderShell();
			return;
		}
		if (wait) {
			renderShell();
			wait.then(render);
			return;
		}
		const kitchen = 'kitchen' === side();
		if ('schedule' === S.tab && kitchen) {
			S.tab = 'entry'; // the admin switched to the kitchen side
		}
		renderShell();
		const seq = ++renderSeq;
		if ('report' === S.tab) {
			if (kitchen) {
				renderKitchenTab(seq);
			} else {
				renderReportTab(seq);
			}
		} else if ('staff' === S.tab) {
			setMain(renderStaffTab());
		} else if ('schedule' === S.tab) {
			setMain(renderScheduleTab());
		} else if ('settings' === S.tab) {
			setMain(renderSettingsTab());
		} else if (kitchen) {
			renderKitchenEntry(seq);
		} else {
			renderEntryTab(seq);
		}
	}

	/** Load a date range, then draw with `draw(range)` unless the user moved on. */
	async function loadRange(seq, from, to, draw) {
		setMain(loadingCard());
		let range;
		try {
			range = await API.rpc('get_range', { p_token: S.token, p_from: from, p_to: to });
		} catch (e) {
			if (seq === renderSeq && !handleError(e)) {
				setMain(errorCard(errMessage(e), render));
			}
			return;
		}
		if (seq !== renderSeq) {
			return; // user switched tabs/dates while loading
		}
		S.today = range.today;
		S.retentionStart = range.retention_start;
		setMain(draw(range));
	}

	function calcInput(range) {
		return {
			serverPct: S.settings.server_pct,
			servers: S.servers,
			days: range.days.map(function (d) {
				return {
					date: d.date,
					dayTips: Number(d.day_tips_cents),
					totalTips: d.total_tips_cents === null ? null : Number(d.total_tips_cents),
				};
			}),
			hours: range.hours.map(function (h) {
				return { date: h.date, serverId: h.server_id, shift: h.shift, hundredths: h.hundredths };
			}),
			staff: S.servers,
			kitchenHours: (range.kitchen_hours || []).map(function (h) { // older database: none
				return { date: h.date, staffId: h.server_id, hundredths: h.hundredths };
			}),
		};
	}

	/* ------------------------------------------------------------------ */
	/* Setup / login                                                       */
	/* ------------------------------------------------------------------ */

	function renderSetupNeeded() {
		renderShell();
		setMain(el('section', { class: 'card' }, [
			el('h2', { text: t('setupTitle') }),
			el('p', { text: t('setupBody') }),
		]));
	}

	function renderLogin(message) {
		S.role = null;
		renderShell();
		const input = el('input', {
			type: 'password',
			id: 'password',
			autocomplete: 'current-password',
			required: true,
			maxlength: 200,
			'aria-label': t('password'),
		});
		const btn = el('button', { type: 'submit', class: 'btn primary block' }, t('login'));
		const note = el('p', { class: message ? 'notice warn' : 'muted small', text: message || t('loginHelp') });

		async function onSubmit(ev) {
			ev.preventDefault();
			if (!input.value) {
				input.focus();
				return;
			}
			await busy(btn, async function () {
				let r;
				try {
					r = await API.rpc('login', { p_password: input.value });
				} catch (e) {
					note.className = 'notice error';
					note.textContent = errMessage(e);
					return;
				}
				if (!r || !r.ok) {
					note.className = 'notice error';
					note.textContent = t('login_' + (r && r.error ? r.error : 'bad_password'));
					input.select();
					return;
				}
				S.token = r.token;
				lsSet(TOKEN_KEY, r.token);
				input.value = '';
				S.tab = 'entry';
				S.entryDate = null;
				S.reportDate = null;
				S.personId = null;
				S.kitchenDate = null;
				S.kitchenPersonId = null;
				boot();
			});
		}

		setMain(el('form', { class: 'card login', onsubmit: onSubmit }, [
			el('h2', { text: t('loginTitle') }),
			note,
			el('label', { class: 'field' }, [el('span', { text: t('password') }), input]),
			btn,
		]));
		setTimeout(function () { input.focus(); }, 0);
	}

	/* ------------------------------------------------------------------ */
	/* Autosave look, shared by the daily tips and the kitchen hours        */
	/* ------------------------------------------------------------------ */

	/** Each field shows its own state: amber border = typed, not saved yet; green border + ✓ = saved. */
	function markField(field, state) {
		field.classList.toggle('is-pending', 'pending' === state);
		field.classList.toggle('is-saved', 'saved' === state);
	}

	/**
	 * The save bar under the header: { node, set(kind, msg) }. Kinds: idle,
	 * stored, saving, saved, blocked (msg = why), failed (msg = why, with a
	 * Try again button that calls onRetry).
	 */
	function saveBar(onRetry) {
		const node = el('div', { class: 'save-bar', role: 'status' });
		let current = '';
		function set(kind, msg) {
			if ('saving' === kind && 'saving' === current) {
				return; // typing: already says "Saving…" (don't re-announce on every key)
			}
			current = kind;
			let text = '';
			if ('idle' === kind) {
				text = t('autoIdle');
			} else if ('stored' === kind) {
				text = t('autoStored');
			} else if ('saving' === kind) {
				text = t('autoSaving');
			} else if ('saved' === kind) {
				text = t('autoSaved', { time: niceTime(new Date()) });
			} else if ('blocked' === kind) {
				text = t('autoBlocked', { reason: msg });
			} else if ('failed' === kind) {
				text = t('autoFailed', { reason: msg }) + ' ';
			}
			node.className = 'save-bar ' + kind;
			node.replaceChildren(el('span', { text: text }), 'failed' === kind
				? el('button', { type: 'button', class: 'btn small', onclick: onRetry }, t('retry'))
				: '');
		}
		return { node: node, set: set };
	}

	/**
	 * A field's text for reading. `soft` (while typing): in the field being
	 * typed in, a value that can still become right ("2." / "2.2" / "5:4" on
	 * the way to 2.25 or 5:45, "400." on the way to 400.50) is unfinished, not
	 * wrong: it is not marked red or saved, its whole-number part is used and
	 * `out.typing` is set. Explicit saves (leaving a field, the date or the tab)
	 * read it as wrong.
	 */
	function softValue(field, parse, unfinished, soft, out) {
		const v = field.value.trim();
		if (soft && field === document.activeElement && v !== '' && parse(v) === null && unfinished.test(v)) {
			out.typing = true;
			return v.replace(/[.,:]\d?$/, '');
		}
		return v;
	}

	/**
	 * Auto-save of an entry form: 1.5 s after typing stops, and right away when
	 * a field is left, the date or tab changes, or the app goes to the background.
	 * The form says what is typed and how to send it:
	 *   isDirty()            typed and not sent yet
	 *   take() / giveBack(x) mark it sent (x = what was sent) / not sent after all
	 *   clear()              forget it (the database closed the day)
	 *   prepare(soft)        { typing } | { problem: {msg, focus} } | { send(x, keepalive) → promise }
	 *   onSaved()            optional, after a save went through
	 *   restore()            back to this form (side, tab, date)
	 * Returns { input(field), stop(), bar, attach(form) → the entryForm object }.
	 */
	function autoSaver(o) {
		let timer = null;
		let inFlight = null;   // the save being sent
		let again = false;     // typed while a save was being sent → save once more
		let alive = true;      // false once this form is left
		let blocked = null;    // why the typed values can't be saved yet ({msg, focus})
		// Typing per field, so a field changed again while a save is on its way
		// is not marked saved too early (see markField).
		const edits = new Map();
		const bar = saveBar(function () { saveNow(); });

		function scheduleSave() {
			clearTimeout(timer);
			timer = setTimeout(function () { saveNow(false, true); }, AUTOSAVE_MS);
			bar.set('saving');
		}

		/**
		 * Save what was typed now. Returns the save's promise, or null if nothing was sent.
		 * `soft` (auto-save while typing): wait while a field is unfinished ("2.").
		 */
		function saveNow(keepalive, soft) {
			clearTimeout(timer);
			timer = null;
			if (inFlight) {
				again = again || o.isDirty();
				return inFlight;
			}
			if (!o.isDirty()) {
				return null;
			}
			const p = o.prepare(soft);
			if (p.typing) {
				timer = setTimeout(function () { saveNow(false, true); }, AUTOSAVE_MS); // leaving the field saves it
				return null;
			}
			blocked = p.problem || null;
			if (blocked) {
				bar.set('blocked', blocked.msg);
				return null;
			}
			const sent = o.take();
			bar.set('saving');
			const sentEdits = new Map(edits);
			inFlight = p.send(sent, !!keepalive).then(function () {
				if (o.onSaved) {
					o.onSaved();
				}
				sentEdits.forEach(function (n, field) {
					if (edits.get(field) === n) {
						edits.delete(field);
						markField(field, 'saved');
					}
				});
				if (!o.isDirty()) {
					bar.set('saved');
				}
			}, function (e) {
				o.giveBack(sent);
				onError(e);
			}).then(function () {
				inFlight = null;
				if (again && alive) {
					again = false;
					saveNow(false, true); // typed during the save: maybe still typing
				}
			});
			return inFlight;
		}

		function onError(e) {
			if (e && ('locked' === e.code || 'date_locked' === e.code)) {
				// An older database closed the day: what was typed can't be saved.
				o.clear();
				again = false;
				toast(t('err_locked'), 'error');
				if (alive) {
					closeForm(true);
					refreshBootstrap().catch(function () {}).then(render);
				}
				return;
			}
			if (e && e.code === 'not_authenticated') {
				handleError(e);
				return;
			}
			if (alive) {
				bar.set('failed', errMessage(e)); // e.g. no connection, or the database needs updating
			} else {
				toast(errMessage(e), 'error'); // the form is gone: say so instead
			}
		}

		/**
		 * Leaving this form (another date or tab). Saves what was typed first.
		 * Returns false to stay (the user chose to fix something), a promise to
		 * wait for, or null.
		 */
		function leave() {
			saveNow();
			if (blocked && o.isDirty() && !window.confirm(t('leaveUnsaved', { reason: blocked.msg }))) {
				return false;
			}
			alive = false;
			return inFlight;
		}

		return {
			bar: bar,
			/** A field was typed in (the form has marked what is dirty). */
			input: function (field) {
				edits.set(field, (edits.get(field) || 0) + 1);
				markField(field, 'pending');
				scheduleSave();
			},
			/** Stop waiting to save; returns the save being sent (if any). */
			stop: function () {
				clearTimeout(timer);
				timer = null;
				return inFlight;
			},
			attach: function (form) {
				form.addEventListener('submit', function (ev) {
					ev.preventDefault(); // Enter / the keyboard's Go key saves now
					saveNow();
				});
				// Leaving a field saves it right away (no need to wait 1.5 s).
				form.addEventListener('focusout', function () {
					if (timer) {
						saveNow();
					}
				});
				return { flush: saveNow, leave: leave, restore: o.restore, unsaved: o.isDirty };
			},
		};
	}

	/** An hours field of an entry form. */
	function hoursInput(label, value, disabled, oninput) {
		return el('input', {
			type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0',
			'aria-label': label + ' ' + t('hours'),
			value: value, disabled: disabled, oninput: oninput,
		});
	}

	/**
	 * A menu where picking does something at once (swap or add a person).
	 * Windows/Linux browsers change a closed menu's value on arrow keys and
	 * typed letters, which would act one key at a time: pick only from the
	 * open list (click, tap, Space, Enter or Alt+↓).
	 */
	function pickFromListOnly(sel) {
		sel.addEventListener('keydown', function (e) {
			const step = /^(Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down))$/.test(e.key) && !e.altKey;
			const letter = e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
			if (step || letter) {
				e.preventDefault();
			}
		});
		return sel;
	}

	/** One person's row in an hours table: name (or `nameNode` in its place), hours field, tips. */
	function hoursRow(person, input, share, nameNode) {
		return el('tr', null, [
			el('td', { class: 'name' }, [nameNode || person.name, person.active ? null : el('span', { class: 'tag', text: t('inactiveTag') })]),
			el('td', { class: 'hours-cell' }, input),
			share,
		]);
	}

	/** The hours table of an entry form. `foot`: {hours, share} cells of the total row. */
	function hoursTable(nameLabel, rows, foot) {
		return el('div', { class: 'table-wrap' }, el('table', { class: 'grid entry-grid' }, [
			// Fixed column widths: typing hours must never move the hours column.
			el('colgroup', null, [el('col', { class: 'col-name' }), el('col', { class: 'col-hours' }), el('col', { class: 'col-share' })]),
			el('thead', null, el('tr', null, [
				el('th', { text: nameLabel }),
				el('th', { text: t('hours') }),
				el('th', { class: 'num', text: t('share') }),
			])),
			el('tbody', null, rows),
			el('tfoot', null, el('tr', null, [el('th', { text: t('total') }), foot.hours, foot.share])),
		]));
	}

	/** "Nobody yet" in an entry form, with a button to the staff tab. */
	function noStaffNotice(msgKey, btnKey) {
		return el('p', { class: 'notice warn' }, [
			t(msgKey) + ' ',
			el('button', { type: 'button', class: 'btn small', onclick: function () { S.tab = 'staff'; render(); } }, t(btnKey)),
		]);
	}

	/* ------------------------------------------------------------------ */
	/* Entry tab — one date. Day tips and night tips each have their own   */
	/* tab inside the card, and each shift is saved separately.            */
	/* ------------------------------------------------------------------ */

	/** Why the selected date can't be edited (null = editable). */
	function lockReason(date) {
		if (date > S.today) {
			return t('lockFuture');
		}
		if (S.retentionStart && date < S.retentionStart) {
			return t('lockTooOld', { months: S.settings.retention_months });
		}
		return null;
	}

	/**
	 * A past day opens read-only so it can't be changed by a stray tap. "Edit"
	 * (see editButton) opens it until Done is tapped; leaving it before that is
	 * blocked (see closeForm).
	 */
	function dayLock(date) {
		const locked = lockReason(date);
		if (S.unlock && S.unlock.date !== date) {
			S.unlock = null; // safety net: closeForm keeps the user on the date
		}
		const guarded = !locked && date < S.today && !S.unlock;
		return { locked: locked, unlocked: !!S.unlock, guarded: guarded, readOnly: !!locked || guarded };
	}

	/**
	 * The Edit button of a locked past day (see dayLock), shown in the date row
	 * where Today is. Confirm, and the form opens for editing until Done is tapped.
	 */
	function editButton(date) {
		return el('button', {
			type: 'button',
			class: 'btn primary small',
			onclick: function () {
				if (!window.confirm(t('confirmEditPast', { date: niceDate(date, true) }))) {
					return;
				}
				S.unlock = { date: date };
				render();
			},
		}, t('editPast'));
	}

	/**
	 * The line under the date (see dayLock): why it is locked, or that a past
	 * day is being changed (with Done, which saves what was typed first).
	 */
	function dayStatus(lock) {
		if (lock.locked) {
			return el('p', { class: 'notice lock', text: '🔒 ' + lock.locked });
		}
		if (!lock.unlocked) {
			return null;
		}
		return el('div', { class: 'notice edit-on row' }, [
			el('span', { text: '✏ ' + t('editingPast') }),
			el('button', { type: 'button', class: 'btn primary small', id: 'edit-done', onclick: function () {
				// Save what was typed, then lock the day again.
				// (Its tab is picked again: a finished day opens on Summary.)
				const wait = closeForm(true);
				if (false !== wait) {
					S.entryShiftDate = null;
					Promise.resolve(wait).then(render);
				}
			} }, t('editDone')),
		]);
	}

	/**
	 * A past day opened with Edit must be closed with Done. True (and the
	 * user is pointed at Done) while that has not happened yet.
	 */
	function needsDone() {
		if (!S.unlock || !entryForm) {
			return false;
		}
		toast(t('finishEditFirst'), 'error');
		const done = document.getElementById('edit-done');
		if (done) {
			done.scrollIntoView({ block: 'center', behavior: 'smooth' });
			done.classList.remove('is-attention');
			void done.offsetWidth; // restart the animation
			done.classList.add('is-attention');
		}
		return true;
	}

	function renderEntryTab(seq) {
		const date = S.entryDate;
		loadRange(seq, date, date, function (range) {
			const input = calcInput(range);
			const rec = input.days.find(function (d) { return d.date === date; }) || null;
			return renderDayForm(date, rec, input);
		});
	}

	function renderDayForm(date, rec, input) {
		const lock = dayLock(date);
		const readOnly = lock.readOnly;
		const pct = S.settings.server_pct;
		const myHours = input.hours.filter(function (h) { return h.date === date; });
		function savedHours(serverId, shift) {
			const h = myHours.find(function (x) { return x.serverId === serverId && x.shift === shift; });
			return h ? C.formatHours(h.hundredths) : '';
		}
		const servers = serverStaff().filter(function (s) {
			return s.active || myHours.some(function (h) { return h.serverId === s.id; });
		});

		// Which tab has been typed in and not saved yet. Only those are sent;
		// an untouched tab keeps what the database has (maybe newer, from another phone).
		const dirty = { day: false, night: false };
		function isDirty() {
			return dirty.day || dirty.night;
		}
		function clearDirty() {
			dirty.day = false;
			dirty.night = false;
		}
		function onInput(shift) {
			return function (e) {
				dirty[shift] = true;
				update();
				saver.input(e.target);
			};
		}

		const dayTipsInput = el('input', {
			id: 'day-tips', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00',
			value: rec ? C.centsToInput(rec.dayTips) : '', disabled: readOnly, oninput: onInput('day'),
		});
		const totalInput = el('input', {
			id: 'total-tips', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00',
			value: rec && rec.totalTips !== null ? C.centsToInput(rec.totalTips) : '', disabled: readOnly, oninput: onInput('night'),
		});
		const nightOut = el('output', { id: 'night-tips', class: 'computed' }, '—');
		// Shown on a saved day for as long as the whole-day total is still empty.
		const totalHint = rec && !readOnly ? el('p', { class: 'notice warn', text: t('totalMissingHint') }) : null;

		const inputs = { day: {}, night: {} };     // inputs[shift][serverId] → hours field
		const shareCells = { day: {}, night: {} }; // shareCells[shift][serverId] → tips cell
		const foot = {};
		const leftoverOut = {};
		C.SHIFTS.forEach(function (shift) {
			foot[shift] = { hours: el('th', { class: 'num' }, '0'), share: el('th', { class: 'num' }, '—') };
			leftoverOut[shift] = el('p', { class: 'split-line' });
		});

		/**
		 * One tab's table: server, hours for that shift, tips. When the weekly
		 * schedule has servers for this weekday and shift, only those (and
		 * anyone with hours saved) are listed; everyone else is in the
		 * "+ Add server" menu.
		 *
		 * Someone covered a shift: tap a name and pick who worked instead. That
		 * person takes the row's place and its hours; the other goes back to
		 * the menu with no hours. One extra person: pick them from "+ Add
		 * server" and type their hours. Both only change what is typed on this
		 * day (saved like typing it by hand; adding saves nothing until hours
		 * are typed); server names and the weekly schedule stay as they are.
		 */
		function shiftTable(shift) {
			if (!servers.length) {
				return noStaffNotice('noServersYet', 'goToServers');
			}
			const weekday = C.isoWeekday(date);
			const planned = {}; // server id → true
			S.schedule.forEach(function (w) {
				if (w.weekday === weekday && w.shift === shift) {
					planned[w.server_id] = true;
				}
			});
			const usePlan = servers.some(function (s) { return s.id in planned; });
			const canSwap = usePlan && !readOnly;
			const byId = {};
			const rowOf = {};
			const first = [];  // ids, in the order shown
			const others = []; // ids, alphabetical (servers already are)
			const refills = []; // each name menu's fill()
			servers.forEach(function (s) {
				byId[s.id] = s;
				inputs[shift][s.id] = hoursInput(s.name + ' ' + t(shift), savedHours(s.id, shift), readOnly, onInput(shift));
				shareCells[shift][s.id] = el('td', { class: 'num share' }, '—');
				rowOf[s.id] = hoursRow(s, inputs[shift][s.id], shareCells[shift][s.id], canSwap ? swapName(s) : null);
				const show = !usePlan || s.id in planned || '' !== savedHours(s.id, shift);
				(show ? first : others).push(s.id);
			});
			const addSel = pickFromListOnly(el('select', {
				class: 'add-select',
				'aria-label': t('entryAdd') + ' (' + t(shift) + ')',
				onchange: function (e) {
					const id = e.target.value;
					e.target.value = '';
					if (id) {
						add(id);
					}
				},
			}));
			refills.push(function () {
				addSel.replaceChildren.apply(addSel, [el('option', { value: '', selected: true }, t('entryAdd'))].concat(others.map(function (id) {
					return el('option', { value: id }, byId[id].name);
				})));
			});
			const addRow = el('tr', { class: 'add-row' }, el('td', { colspan: '3' }, addSel));

			/**
			 * The name, and (shown only while the row is in the first list, see
			 * .can-swap) a menu of this person or someone not listed (in the
			 * "+ Add server" menu) with no hours typed.
			 */
			function swapName(s) {
				const sel = el('select', {
					class: 'who-select',
					'aria-label': t('coverPick', { name: s.name }),
					onchange: function (e) {
						const to = e.target.value;
						e.target.value = s.id; // this row keeps showing its own person
						if (to !== s.id) {
							swap(s.id, to);
						}
					},
				});
				function fill() {
					const choices = [s].concat(others.map(function (id) { return byId[id]; }).filter(function (x) {
						return x.active && '' === inputs[shift][x.id].value.trim();
					}));
					sel.replaceChildren.apply(sel, choices.map(function (x) {
						return el('option', { value: x.id, selected: x.id === s.id }, x.name);
					}));
				}
				pickFromListOnly(sel);
				refills.push(fill); // filled by layout(), once every row exists
				return el('span', { class: 'who' }, [el('span', { class: 'who-plain', text: s.name }), sel]);
			}

			/** Who can be picked changes as rows move and hours are typed. */
			function refillMenus() {
				refills.forEach(function (fill) { fill(); });
			}

			/** `to` worked instead of `from` (who is in the first list). */
			function swap(from, to) {
				const i = first.indexOf(from);
				const j = others.indexOf(to);
				if (i < 0 || j < 0) {
					return;
				}
				const a = inputs[shift][from];
				const b = inputs[shift][to];
				first[i] = to;
				others.splice(j, 1);
				others.push(from);
				others.sort(function (x, y) { return servers.indexOf(byId[x]) - servers.indexOf(byId[y]); });
				b.value = a.value;
				a.value = '';
				layout();
				// Saved like typing both fields by hand (only this shift of this day).
				dirty[shift] = true;
				update();
				saver.input(b);
				saver.input(a);
				const sel = rowOf[to].querySelector('.who-select');
				if (sel) {
					sel.focus({ preventScroll: true });
				}
				toast(t('coverDone', { from: byId[from].name, to: byId[to].name }));
			}

			/** One more person worked: list them (nothing is saved until hours are typed). */
			function add(id) {
				const j = others.indexOf(id);
				if (j < 0) {
					return;
				}
				others.splice(j, 1);
				first.push(id);
				layout();
				inputs[shift][id].focus();
			}

			let tbody = null;
			function layout() {
				first.forEach(function (id) {
					rowOf[id].hidden = false;
					rowOf[id].classList.toggle('can-swap', canSwap);
					tbody.appendChild(rowOf[id]);
				});
				// Not listed: kept (hidden) so a swap or add can bring them back.
				others.forEach(function (id) {
					rowOf[id].hidden = true;
					rowOf[id].classList.remove('can-swap');
					tbody.appendChild(rowOf[id]);
				});
				if (others.length && canSwap) {
					tbody.appendChild(addRow);
				} else {
					addRow.remove();
				}
				refillMenus();
			}

			const table = hoursTable(t('server'), [], foot[shift]);
			tbody = table.querySelector('tbody');
			if (canSwap) {
				tbody.addEventListener('input', function (e) {
					if (e.target.tagName === 'INPUT') {
						refillMenus();
					}
				});
			}
			layout();
			return [table, canSwap ? el('p', { class: 'muted small cover-help', text: t('coverHelp') }) : null];
		}

		/** The form's values (`soft`: see softValue). */
		function readForm(soft) {
			const out = { bad: { day: [], night: [] }, hours: { day: [], night: [] }, weights: { day: [], night: [] }, typing: false };
			const dayRaw = softValue(dayTipsInput, C.parseMoney, UNFINISHED_MONEY, soft, out);
			const totalRaw = softValue(totalInput, C.parseMoney, UNFINISHED_MONEY, soft, out);
			out.dayTips = dayRaw === '' ? null : C.parseMoney(dayRaw);
			out.dayTipsInvalid = dayRaw !== '' && out.dayTips === null;
			out.totalTips = totalRaw === '' ? null : C.parseMoney(totalRaw);
			out.totalInvalid = totalRaw !== '' && (out.totalTips === null || (out.dayTips !== null && out.totalTips < out.dayTips));
			dayTipsInput.classList.toggle('invalid', out.dayTipsInvalid);
			totalInput.classList.toggle('invalid', out.totalInvalid);
			C.SHIFTS.forEach(function (shift) {
				servers.forEach(function (s) {
					const field = inputs[shift][s.id];
					const text = softValue(field, C.parseHours, UNFINISHED_HOURS, soft, out);
					const v = text === '' ? 0 : C.parseHours(text);
					field.classList.toggle('invalid', v === null);
					if (v === null) {
						out.bad[shift].push(s.name);
					} else if (v > 0) {
						out.hours[shift].push({ server_id: s.id, hundredths: v });
						out.weights[shift].push({ key: s.id, weight: v });
					}
				});
			});
			return out;
		}

		function update() {
			const f = readForm(true);
			C.SHIFTS.forEach(function (shift) {
				foot[shift].hours.textContent = C.formatHours(C.sumWeights(f.weights[shift]));
			});
			// Don't show amounts computed from a half-typed / wrong number.
			const dayOk = !f.dayTipsInvalid;
			const nightOk = dayOk && !f.totalInvalid;
			const dayTips = f.dayTips || 0;
			const night = f.totalTips !== null ? f.totalTips - dayTips : null;
			const d = C.splitShift(dayTips, pct, f.weights.day);
			const n = C.splitShift(night && night > 0 ? night : 0, pct, f.weights.night);

			// ☀ tab: each server's tips for the day shift.
			servers.forEach(function (s) {
				const a = d.shares[s.id] || 0;
				shareCells.day[s.id].replaceChildren(dayOk && a ? el('strong', { text: money(a) }) : '—');
			});
			foot.day.share.textContent = dayOk ? money(d.paid) : '—';
			leftoverOut.day.textContent = dayOk && d.leftover > 0 ? t('leftoverLine', { amount: money(d.leftover) }) : '';

			// ☾ tab: each server's tips for the night shift (the whole day is in the Summary tab).
			nightOut.textContent = nightOk && night !== null ? money(night) : '—';
			if (totalHint) {
				totalHint.hidden = totalInput.value.trim() !== '';
			}
			servers.forEach(function (s) {
				const b = n.shares[s.id] || 0;
				shareCells.night[s.id].replaceChildren(nightOk && b ? el('strong', { text: money(b) }) : '—');
			});
			foot.night.share.textContent = nightOk ? money(n.paid) : '—';
			leftoverOut.night.textContent = nightOk && n.leftover > 0 ? t('leftoverLine', { amount: money(n.leftover) }) : '';

			if (!panels.sum.hidden) {
				drawSummary(f, dayOk, nightOk); // only while it is shown (see showShift)
			}
		}

		/** Summary tab: the whole day as typed (saved or not), like the old daily report. */
		function drawSummary(f, dayOk, nightOk) {
			const hours = [];
			C.SHIFTS.forEach(function (shift) {
				f.hours[shift].forEach(function (h) {
					hours.push({ date: date, serverId: h.server_id, shift: shift, hundredths: h.hundredths });
				});
			});
			const s = C.summarize({
				serverPct: pct,
				servers: S.servers,
				days: [{ date: date, dayTips: dayOk ? f.dayTips || 0 : 0, totalTips: nightOk ? f.totalTips : null }],
				hours: hours,
			}, date, date);
			panels.sum.replaceChildren(el('div', { class: 'cards' }, serverCards(s)), dailyTable(s));
		}

		function firstBadHours(shift) {
			const bad = servers.find(function (s) { return inputs[shift][s.id].classList.contains('invalid'); });
			return bad ? inputs[shift][bad.id] : null;
		}

		/** The first problem in one tab ({msg, focus}), or null. `saving` = which tabs are about to be saved. */
		function problemIn(shift, f, saving) {
			if ('day' === shift) {
				if (f.dayTips === null || f.dayTipsInvalid) {
					return { msg: t('errDayTips'), focus: dayTipsInput };
				}
				if (f.bad.day.length) {
					return { msg: t('errBadHours', { names: f.bad.day.join(', ') }), focus: firstBadHours('day') };
				}
				if (f.dayTips > 0 && !f.weights.day.length) {
					return { msg: t('errDayNoHours') };
				}
				// The whole-day total (other tab) stays as saved, so day tips have to fit under it.
				if (!saving.night && f.totalTips !== null && f.totalTips < f.dayTips) {
					return { msg: t('errDayOverTotal', { total: money(f.totalTips) }), focus: dayTipsInput };
				}
				return null;
			}
			if (f.totalInvalid) {
				return { msg: t('errTotalTips'), focus: totalInput };
			}
			if (f.bad.night.length) {
				return { msg: t('errBadHours', { names: f.bad.night.join(', ') }), focus: firstBadHours('night') };
			}
			if (f.totalTips !== null && f.totalTips - (f.dayTips || 0) > 0 && !f.weights.night.length) {
				return { msg: t('errNightNoHours') };
			}
			return null;
		}

		/** The first problem in the tabs being saved, active tab first. */
		function firstProblem(f, saving) {
			const order = 'day' === S.entryShift ? ['day', 'night'] : ['night', 'day'];
			for (let i = 0; i < order.length; i++) {
				const problem = saving[order[i]] ? problemIn(order[i], f, saving) : null;
				if (problem) {
					return problem;
				}
			}
			return null;
		}

		const saver = autoSaver({
			isDirty: isDirty,
			take: function () {
				const sent = { day: dirty.day, night: dirty.night };
				clearDirty();
				return sent;
			},
			giveBack: function (sent) {
				dirty.day = dirty.day || sent.day;
				dirty.night = dirty.night || sent.night;
			},
			clear: clearDirty,
			prepare: function (soft) {
				const f = readForm(soft);
				if (f.typing) {
					return { typing: true };
				}
				return {
					problem: firstProblem(f, dirty),
					send: function (sent, keepalive) {
						return API.rpc('save_shifts', {
							p_token: S.token,
							p_date: date,
							p_day_tips_cents: sent.day ? f.dayTips : null,
							p_day_hours: sent.day ? f.hours.day : null,
							p_total_tips_cents: sent.night ? f.totalTips : null,
							p_night_hours: sent.night ? f.hours.night : null,
						}, { keepalive: keepalive });
					},
				};
			},
			onSaved: function () {
				actionsRow.hidden = false; // the record exists now: it can be deleted
			},
			restore: function () {
				S.side = 'server';
				S.tab = 'entry';
				S.entryDate = date;
				picker.input.value = date;
			},
		});

		async function onDelete() {
			saver.stop();
			if (!window.confirm(t('confirmDeleteDay', { date: niceDate(date, true) }))) {
				return;
			}
			await saver.stop(); // don't let a late save bring the record back
			try {
				await API.rpc('delete_day', { p_token: S.token, p_date: date });
			} catch (e) {
				handleError(e);
				return;
			}
			clearDirty();
			closeForm(true); // deleting ends the edit
			toast(t('deleted'));
			render();
		}

		// Changes save themselves, so the only action is Delete (once there is a record).
		const actionsRow = el('div', { class: 'row actions', hidden: !rec }, [
			el('button', { type: 'button', class: 'btn danger ghost', onclick: onDelete }, t('delete')),
		]);

		// The tabs. All panels stay in the page (the others hidden), so switching
		// tabs never throws away what was typed.
		const TABS = ['day', 'night', 'sum'];
		const tabButtons = {};
		const panels = {
			day: el('div', { id: 'shift-panel-day', class: 'shift-panel', role: 'tabpanel', 'aria-labelledby': 'shift-tab-day' }, [
				el('div', { class: 'tips-grid' }, [
					el('label', { class: 'field' }, [el('span', { text: t('dayTips') }), dayTipsInput]),
				]),
				leftoverOut.day,
				shiftTable('day'),
			]),
			night: el('div', { id: 'shift-panel-night', class: 'shift-panel', role: 'tabpanel', 'aria-labelledby': 'shift-tab-night' }, [
				el('div', { class: 'tips-grid' }, [
					el('label', { class: 'field' }, [el('span', { text: t('totalTips') }), totalInput]),
					el('div', { class: 'field' }, [el('span', { text: t('nightTipsAuto') }), nightOut]),
				]),
				totalHint,
				leftoverOut.night,
				shiftTable('night'),
			]),
			sum: el('div', { id: 'shift-panel-sum', class: 'shift-panel', role: 'tabpanel', 'aria-labelledby': 'shift-tab-sum' }),
		};
		const hoursHelp = el('p', { class: 'muted small', text: t('hoursHelp') });
		function showShift(shift) {
			S.entryShift = shift;
			TABS.forEach(function (k) {
				const on = k === shift;
				tabButtons[k].classList.toggle('is-on', on);
				tabButtons[k].setAttribute('aria-selected', on ? 'true' : 'false');
				panels[k].hidden = !on;
			});
			hoursHelp.hidden = 'sum' === shift;
		}
		const tabLabels = { day: '☀ ' + t('dayTab'), night: '☾ ' + t('nightTab'), sum: t('summaryTab') };
		TABS.forEach(function (k) {
			tabButtons[k] = el('button', {
				type: 'button', role: 'tab', id: 'shift-tab-' + k, class: 'shift-tab ' + k, 'aria-controls': 'shift-panel-' + k,
				onclick: function () {
					showShift(k);
					update(); // draws the Summary when it is opened
				},
			}, tabLabels[k]);
		});

		const picker = dayPicker(date, function (d) { S.entryDate = d; render(); }, lock);
		const form = el('form', { class: 'card narrow', novalidate: true }, [
			picker.node,
			dayStatus(lock),
			readOnly ? null : saver.bar.node, // stays in view under the header while scrolling
			el('div', { class: 'shift-tabs', role: 'tablist', 'aria-label': t('entryTitle') }, [tabButtons.day, tabButtons.night, tabButtons.sum]),
			panels.day,
			panels.night,
			panels.sum,
			hoursHelp,
			readOnly ? null : actionsRow,
		]);
		const opened = saver.attach(form);
		entryForm = readOnly ? null : opened;
		// Opening a date picks its tab: nothing saved → Day tips; the whole day
		// saved → Summary; only the day saved → the tab that was open. Redraws
		// of the same date (e.g. coming back from another tab) keep the tab the user is on.
		if (S.entryShiftDate !== date) {
			S.entryShiftDate = date;
			if (!rec) {
				S.entryShift = 'day';
			} else if (rec.totalTips !== null) {
				S.entryShift = 'sum';
			}
		}
		showShift(S.entryShift);
		update();
		saver.bar.set(rec ? 'stored' : 'idle');
		return form;
	}

	/**
	 * ‹ calendar › for one day plus a Today button (Daily entry). Future dates
	 * cannot be picked. A locked past day has Edit in Today's place, and a day
	 * being edited has neither (Done comes first). `lock`: see dayLock.
	 */
	function dayPicker(date, onPick, lock) {
		let action = null;
		if (lock.guarded) {
			action = editButton(date);
		} else if (!lock.unlocked && date !== S.today) {
			action = el('button', { type: 'button', class: 'btn small', onclick: function () { onPick(S.today); } }, t('today'));
		}
		const input = el('input', {
			type: 'date', class: 'date-input', value: date, max: S.today, required: true, 'aria-label': t('date'),
			onchange: function (e) {
				const v = e.target.value;
				if (C.isIsoDate(v) && v <= S.today) {
					onPick(v);
				} else {
					e.target.value = date; // iOS "Clear" leaves it empty
				}
			},
		});
		return {
			input: input,
			node: el('div', { class: 'row date-nav' }, [
				// ‹ date › always stay on one line; Today / Edit may drop below on narrow screens.
				el('div', { class: 'date-step' }, [
					el('button', { type: 'button', class: 'btn small ghost', 'aria-label': t('prevDay'), onclick: function () { onPick(C.addDays(date, -1)); } }, '‹'),
					input,
					el('button', { type: 'button', class: 'btn small ghost', 'aria-label': t('nextDay'), disabled: date >= S.today, onclick: function () { onPick(C.addDays(date, 1)); } }, '›'),
				]),
				action,
			]),
		};
	}

	/* ------------------------------------------------------------------ */
	/* Report tab                                                          */
	/* ------------------------------------------------------------------ */

	/** The pay period (1st–15th / 16th–end) or calendar month containing `date`. */
	function rangeFor(kind, date) {
		return 'month' === kind ? C.monthRange(C.monthKey(date)) : C.payPeriodFor(date);
	}

	/** Period switch + ‹ range › navigation (S.reportKind / S.reportDate), shared by Reports and one person's view. */
	function rangeControls(r) {
		const kinds = [{ value: 'period', label: t('reportPeriod') }, { value: 'month', label: t('reportMonth') }];
		const isMonth = 'month' === S.reportKind;
		function move(n) {
			S.reportDate = isMonth ? C.shiftMonth(C.monthKey(r.from), n) + '-01' : C.shiftPayPeriod(r.from, n).from;
			render();
		}
		return [
			segmented(kinds, S.reportKind, function (v) { S.reportKind = v; render(); }),
			el('div', { class: 'row nav' }, [
				el('button', { type: 'button', class: 'btn ghost', 'aria-label': t('prev'), onclick: function () { move(-1); } }, '‹'),
				el('strong', { text: isMonth ? monthLabel(C.monthKey(r.from)) : rangeLabel(r.from, r.to) }),
				el('button', { type: 'button', class: 'btn ghost', 'aria-label': t('next'), disabled: r.to >= S.today, onclick: function () { move(1); } }, '›'),
			]),
		];
	}

	function renderReportTab(seq) {
		if (S.personId) {
			renderPersonView(seq);
			return;
		}
		const r = rangeFor(S.reportKind, S.reportDate);
		loadRange(seq, r.from, r.to, function (range) {
			return renderReportBody(C.summarize(calcInput(range), r.from, r.to), r);
		});
	}

	/** Change the view (`change` sets S), draw it, and start at the top. */
	function go(change) {
		change();
		render();
		window.scrollTo(0, 0);
	}

	/** A date in Reports → that day's Summary tab in Daily entry. */
	function openDay(date) {
		go(function () {
			S.tab = 'entry';
			S.entryDate = date;
			S.entryShift = 'sum';
			S.entryShiftDate = date; // keep Summary (don't pick a tab for this date)
		});
	}

	/**
	 * A report card (servers or kitchen): print heading, period controls,
	 * `cards`, the retention notice, `body`, then CSV / print.
	 */
	function reportCard(s, r, titlePrefix, cards, body, onCsv) {
		const isMonth = 'month' === S.reportKind;
		return el('section', { class: 'card report' }, [
			// The on-screen period controls are not printed, so print gets its own heading.
			el('header', { class: 'report-head print-only' }, [
				S.settings.restaurant_name ? el('p', { class: 'eyebrow', text: S.settings.restaurant_name }) : null,
				el('h2', { text: titlePrefix + (isMonth ? monthLabel(s.from.slice(0, 7)) : rangeLabel(s.from, s.to)) }),
				isMonth ? el('p', { class: 'muted', text: rangeLabel(s.from, s.to) }) : null,
			]),
			el('div', { class: 'range-bar no-print' }, rangeControls(r)),
			el('div', { class: 'cards' }, cards),
			S.retentionStart && s.from < S.retentionStart
				? el('div', { class: 'notice warn', text: t('retentionNote', { months: S.settings.retention_months, date: niceDate(S.retentionStart) }) })
				: null,
			body,
			el('div', { class: 'row actions no-print' }, [
				el('button', { type: 'button', class: 'btn', onclick: onCsv }, t('downloadCsv')),
				el('button', { type: 'button', class: 'btn', onclick: function () { window.print(); } }, t('print')),
			]),
		]);
	}

	/** The servers' four totals (Reports and the daily Summary tab). */
	function serverCards(s) {
		const tot = s.totals;
		return [
			statCard(t('cardTotalTips'), money(tot.tips), ''),
			statCard(t('cardServers', { pct: s.serverPct }), money(tot.pool), 'accent'),
			statCard(t('cardKitchen', { pct: 100 - s.serverPct }), money(tot.kitchen), ''),
			statCard(t('cardHours'), C.formatHours(tot.hours), ''),
		];
	}

	/** One card: period controls, totals, notices, the tables, CSV / print. */
	function renderReportBody(s, r) {
		const tot = s.totals;
		const parts = [];
		s.warnings.forEach(function (w) {
			if ('missingTotal' === w.type && w.date === S.today) {
				return; // normal until closing: the table already shows "missing"
			}
			parts.push(el('div', {
				class: 'notice warn',
				text: 'missingTotal' === w.type
					? t('warnMissingTotal', { date: niceDate(w.date, true) })
					: t('warnNoHours', { date: niceDate(w.date, true), shift: t(w.shift), amount: money(w.cents) }),
			}));
		});

		parts.push(el('h3', { class: 'section-title', text: t('perPersonTitle') }));
		parts.push(s.rows.length
			? personTable(t('server'), s.rows, { tips: tot.serverTips, hours: tot.hours }, false, function (x) { openPerson(x.id); })
			: el('p', { class: 'muted', text: t('noData') }));
		if (s.days.length) {
			parts.push(el('h3', { class: 'section-title', text: t('perDayTitle') }));
			parts.push(el('p', { class: 'muted small no-print', text: t('perDayHelp') }));
			parts.push(dayTable(s));
		}
		return reportCard(s, r, '', serverCards(s), parts, function () { downloadCsv(s); });
	}

	function statCard(label, value, kind) {
		return el('div', { class: 'stat' + (kind ? ' ' + kind : '') }, [
			el('span', { class: 'stat-label', text: label }),
			el('span', { class: 'stat-value', text: value }),
		]);
	}

	/** A person's name ("(removed)" once they were deleted). */
	function personName(x) {
		return x.name || t('unknownServer');
	}

	/** A person's name that opens their view (plain text once they were deleted). */
	function personLink(x, onOpen) {
		const name = personName(x);
		return x.name ? el('button', { type: 'button', class: 'link', title: t('openPerson', { name: name }), onclick: onOpen }, name) : name;
	}

	/** A date that opens that day (`titleKey`: its tooltip). */
	function dateLink(date, titleKey, onOpen) {
		const label = niceDate(date, true);
		return el('button', { type: 'button', class: 'link', title: t(titleKey, { date: label }), onclick: onOpen }, label);
	}

	/**
	 * Per person: name, tips, hours (most important first so it is visible on
	 * phones without scrolling), then the total. `grouped`: by kitchen team.
	 */
	function personTable(nameLabel, rows, total, grouped, onOpen) {
		function cells(x, tag) {
			return [
				el(tag, { class: 'num strong', text: money(x.tips) }),
				el(tag, { class: 'num', text: C.formatHours(x.hours) }),
			];
		}
		function row(x) {
			return el('tr', null, [el('td', { class: 'name' }, personLink(x, function () { onOpen(x); }))].concat(cells(x, 'td')));
		}
		return el('div', { class: 'table-wrap' }, el('table', { class: 'grid report-grid' }, [
			el('thead', null, el('tr', null, [
				el('th', { text: nameLabel }),
				el('th', { class: 'num', text: t('colTips') }),
				el('th', { class: 'num', text: t('colHours') }),
			])),
			el('tbody', null, grouped ? kitchenGroups(rows).map(function (g) {
				return [groupRow(g.team, 3)].concat(g.list.map(row));
			}) : rows.map(row)),
			el('tfoot', null, el('tr', null, [el('th', { text: t('total') })].concat(cells(total, 'th')))),
		]));
	}

	/** Reports → one server's hours day by day, for the same range (or the period containing `date`). */
	function openPerson(id, date) {
		go(function () {
			S.tab = 'report';
			if (date) {
				S.reportDate = date;
			}
			S.personId = id;
		});
	}

	/** Per-day totals; tapping a date opens that day's Summary in Daily entry. */
	function dayTable(s) {
		return el('div', { class: 'table-wrap' }, el('table', { class: 'grid report-grid' }, [
			el('thead', null, el('tr', null, [
				el('th', { text: t('date') }),
				el('th', { class: 'num', text: t('colTotalTips') }),
				el('th', { class: 'num day-col', text: t('colDayTips') }),
				el('th', { class: 'num night-col', text: t('colNightTips') }),
				el('th', { class: 'num', text: t('colServerPool', { pct: s.serverPct }) }),
				el('th', { class: 'num', text: t('colPerHour') }),
				el('th', { class: 'num', text: t('colKitchen', { pct: 100 - s.serverPct }) }),
				el('th', { class: 'num', text: t('colLeftover') }),
			])),
			el('tbody', null, s.days.map(function (d) {
				return el('tr', null, [
					el('td', { class: 'name' }, dateLink(d.date, 'openDay', function () { openDay(d.date); })),
					el('td', { class: 'num strong', text: d.totalTips === null ? t('missing') : money(d.totalTips) }),
					el('td', { class: 'num day-col', text: money(d.dayTips) }),
					el('td', { class: 'num night-col', text: d.totalTips === null ? '—' : money(d.nightTips) }),
					el('td', { class: 'num', text: money(d.pool) }),
					el('td', { class: 'num muted', text: d.perHourCents ? money(d.perHourCents) : '—' }),
					el('td', { class: 'num', text: money(d.kitchen) }),
					el('td', { class: 'num muted', text: d.leftover ? money(d.leftover) : '—' }),
				]);
			})),
		]));
	}

	/**
	 * Daily entry → Summary: one row per server who worked that day with day
	 * hours and tips, night hours and tips, and their total for the day.
	 */
	function dailyTable(s) {
		const d = s.days[0]; // missing when nothing was entered that day
		if (!d || !d.staff.length) {
			return el('p', { class: 'muted', text: t('noStaffThatDay') });
		}
		// Night tips are not final until the whole-day total is entered.
		const pending = d.totalTips === null && d.staff.some(function (x) { return x.nightHours > 0; });
		function cell(tag, hours, tips, cls, mark) {
			if (!hours) {
				return el(tag, { class: 'num muted', text: '—' });
			}
			return el(tag, { class: 'num ' + cls }, [
				el('span', { class: 'cell-hours', text: t('hoursShort', { h: C.formatHours(hours) }) }),
				el('span', { class: 'cell-money', text: money(tips) + (mark ? ' *' : '') }),
			]);
		}
		function cells(tag, x) {
			return [
				cell(tag, x.dayHours, x.dayTips, 'day-col', false),
				cell(tag, x.nightHours, x.nightTips, 'night-col', pending),
				cell(tag, x.hours, x.tips, 'strong', pending && x.nightHours > 0),
			];
		}
		const tot = s.totals;
		return el('div', null, [
			el('div', { class: 'table-wrap' }, el('table', { class: 'grid daily-grid' }, [
				el('thead', null, el('tr', null, [
					el('th', { text: t('server') }),
					el('th', { class: 'num day-col', text: t('day') }),
					el('th', { class: 'num night-col', text: t('night') }),
					el('th', { class: 'num', text: t('total') }),
				])),
				el('tbody', null, d.staff.map(function (x) {
					return el('tr', null, [
						el('td', { class: 'name' }, personLink(x, function () { openPerson(x.id, d.date); })),
					].concat(cells('td', x)));
				})),
				el('tfoot', null, el('tr', null, [
					el('th', { text: t('total') + ' (' + t(1 === d.staff.length ? 'peopleCountOne' : 'peopleCount', { n: d.staff.length }) + ')' }),
				].concat(cells('th', {
					dayHours: tot.dayHours, dayTips: tot.serverDayTips,
					nightHours: tot.nightHours, nightTips: tot.serverNightTips,
					hours: tot.hours, tips: tot.serverTips,
				})))),
			])),
			pending ? el('p', { class: 'muted small', text: t('nightNotFinal') }) : null,
		]);
	}

	function csvCell(v) {
		let s = String(v);
		if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) {
			s = "'" + s; // stop spreadsheet formula injection
		}
		return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
	}

	/** Rows → a CSV file Excel opens correctly (BOM for Korean text, CRLF lines). */
	function downloadCsvFile(filename, lines) {
		download(filename, '\ufeff' + lines.map(function (l) { return l.map(csvCell).join(','); }).join('\r\n'), 'text/csv;charset=utf-8');
	}

	function downloadCsv(s) {
		const lines = [];
		lines.push([s.from + ' ~ ' + s.to]);
		lines.push([t('server'), t('colTips'), t('colHours'), t('colPerHour'), t('colDayHours'), t('colDayTips'), t('colNightHours'), t('colNightTips')]);
		s.rows.forEach(function (r) {
			lines.push([personName(r), C.centsToPlain(r.tips), C.formatHours(r.hours), C.centsToPlain(r.perHourCents),
				C.formatHours(r.dayHours), C.centsToPlain(r.dayTips), C.formatHours(r.nightHours), C.centsToPlain(r.nightTips)]);
		});
		lines.push([t('total'), C.centsToPlain(s.totals.serverTips), C.formatHours(s.totals.hours), C.centsToPlain(s.totals.perHourCents),
			C.formatHours(s.totals.dayHours), C.centsToPlain(s.totals.serverDayTips),
			C.formatHours(s.totals.nightHours), C.centsToPlain(s.totals.serverNightTips)]);
		lines.push([]);
		lines.push([t('date'), t('colTotalTips'), t('colDayTips'), t('colNightTips'),
			t('colServerPool', { pct: s.serverPct }), t('colPerHour'), t('colKitchen', { pct: 100 - s.serverPct }), t('colLeftover'), t('colDayHours'), t('colNightHours')]);
		s.days.forEach(function (d) {
			lines.push([d.date, d.totalTips === null ? '' : C.centsToPlain(d.totalTips), C.centsToPlain(d.dayTips),
				d.totalTips === null ? '' : C.centsToPlain(d.nightTips), C.centsToPlain(d.pool), C.centsToPlain(d.perHourCents), C.centsToPlain(d.kitchen),
				C.centsToPlain(d.leftover), C.formatHours(d.dayHours), C.formatHours(d.nightHours)]);
		});
		lines.push([t('total'), C.centsToPlain(s.totals.tips), C.centsToPlain(s.totals.dayTips), C.centsToPlain(s.totals.nightTips),
			C.centsToPlain(s.totals.pool), C.centsToPlain(s.totals.perHourCents), C.centsToPlain(s.totals.kitchen), C.centsToPlain(s.totals.leftover), C.formatHours(s.totals.dayHours), C.formatHours(s.totals.nightHours)]);
		lines.push([]);
		lines.push([t('perDayStaffTitle')]);
		lines.push([t('date'), t('server'), t('colDayHours'), t('colDayTips'), t('colNightHours'), t('colNightTips'), t('colHours'), t('colTips')]);
		s.days.forEach(function (d) {
			d.staff.forEach(function (x) {
				lines.push([d.date, personName(x), C.formatHours(x.dayHours), C.centsToPlain(x.dayTips),
					C.formatHours(x.nightHours), C.centsToPlain(x.nightTips), C.formatHours(x.hours), C.centsToPlain(x.tips)]);
			});
		});
		downloadCsvFile('tips_' + s.from + '_' + s.to + '.csv', lines);
	}

	/* ------------------------------------------------------------------ */
	/* Reports → one server's hours and tips, day by day                   */
	/* ------------------------------------------------------------------ */

	/**
	 * Reports → one person: a picker to switch person, back to Reports, the
	 * Reports range, their totals and a row for each day they worked.
	 * o: { label, people, id, pick(id), back(), load(input, r) → { row, list, mark(day) }, note }
	 * `mark(day)`: that day's tips are not final yet (*), explained by the `note` key.
	 */
	function personView(seq, o) {
		const id = o.id;
		const picker = el('label', { class: 'field inline' }, [
			el('span', { text: o.label }),
			el('select', {
				onchange: function (e) {
					o.pick(e.target.value);
					render();
				},
			}, o.people
				.filter(function (x) { return x.active || x.id === id; })
				.map(function (x) { return el('option', { value: x.id, selected: x.id === id }, x.name); })),
		]);
		// Uses the Reports range, so going back shows the same period.
		const r = rangeFor(S.reportKind, S.reportDate);
		loadRange(seq, r.from, r.to, function (range) {
			const p = o.load(calcInput(range), r);
			const row = p.row || { hours: 0, tips: 0, perHourCents: 0 };
			const list = p.list;
			const pending = list.some(p.mark);
			// One card: back, name, period, totals, then the day-by-day table.
			return el('section', { class: 'card person narrow' }, [
				el('div', { class: 'row back-row' }, el('button', { type: 'button', class: 'btn ghost', onclick: function () { go(o.back); } }, t('backToReports'))),
				picker,
				el('div', { class: 'range-bar' }, rangeControls(r)),
				el('div', { class: 'cards three' }, [
					statCard(t('colHours'), C.formatHours(row.hours), 'accent'),
					statCard(t('colTips'), money(row.tips), ''),
					statCard(t('colPerHour'), money(row.perHourCents), ''),
				]),
				list.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'grid report-grid' }, [
					el('thead', null, el('tr', null, [
						el('th', { text: t('date') }),
						el('th', { class: 'num', text: t('colHours') }),
						el('th', { class: 'num', text: t('colTips') }),
					])),
					el('tbody', null, list.map(function (d) {
						return el('tr', null, [
							el('td', { class: 'name', text: niceDate(d.date, true) }),
							el('td', { class: 'num strong', text: C.formatHours(d.hours) }),
							el('td', { class: 'num', text: money(d.tips) + (p.mark(d) ? ' *' : '') }),
						]);
					})),
					el('tfoot', null, el('tr', null, [
						el('th', { text: t('total') + ' (' + t(1 === list.length ? 'daysCountOne' : 'daysCount', { n: list.length }) + ')' }),
						el('th', { class: 'num', text: C.formatHours(row.hours) }),
						el('th', { class: 'num', text: money(row.tips) }),
					])),
				])) : el('p', { class: 'muted', text: t('noWorkInRange') }),
				pending ? el('p', { class: 'muted small', text: t(o.note) }) : null,
			]);
		});
	}

	/** Reports → one server: totals and hours/tips for each day they worked. */
	function renderPersonView(seq) {
		const id = S.personId;
		function back() {
			S.personId = null;
		}
		if (!S.servers.some(function (x) { return x.id === id; })) {
			go(back); // the server was removed meanwhile
			return;
		}
		personView(seq, {
			label: t('server'),
			people: serverStaff(),
			id: id,
			pick: function (v) { S.personId = v; },
			back: back,
			note: 'nightNotFinal',
			load: function (input, r) {
				const s = C.summarize(input, r.from, r.to);
				const missing = {}; // night tips are not final until the whole-day total is in
				s.warnings.forEach(function (w) {
					if ('missingTotal' === w.type) {
						missing[w.date] = true;
					}
				});
				return {
					row: s.rows.find(function (x) { return x.id === id; }),
					list: s.serverDays[id] || [],
					mark: function (d) { return missing[d.date] && d.nightHours > 0; },
				};
			},
		});
	}

	/* ------------------------------------------------------------------ */
	/* Kitchen side — the kitchen and sushi bar (one 40% pool, by hours)   */
	/* The kitchen login sees only this; the admin switches to it.         */
	/* ------------------------------------------------------------------ */

	const KITCHEN_TEAMS = ['sushi', 'kitchen']; // display order

	/** A kitchen person's team ('sushi' | 'kitchen'; a removed person: kitchen). */
	function kitchenTeamOf(x) {
		return x.team || 'kitchen';
	}

	/** [{team, list}] for the kitchen teams that have someone in `list` (order kept). */
	function kitchenGroups(list) {
		return KITCHEN_TEAMS.map(function (team) {
			return { team: team, list: list.filter(function (x) { return kitchenTeamOf(x) === team; }) };
		}).filter(function (g) { return g.list.length; });
	}

	/** A table section header row ("Sushi bar"). */
	function groupRow(team, cols) {
		return el('tr', { class: 'group-row' }, el('th', { colspan: cols, text: teamLabel(team) }));
	}

	/** The kitchen's Daily entry: one date's hours. */
	function renderKitchenEntry(seq) {
		const date = S.kitchenDate;
		loadRange(seq, date, date, function (range) {
			return kitchenHoursForm(date, calcInput(range));
		});
	}

	/** The kitchen's Reports. */
	function renderKitchenTab(seq) {
		if (S.kitchenPersonId) {
			renderKitchenPerson(seq);
			return;
		}
		const r = rangeFor(S.reportKind, S.reportDate);
		loadRange(seq, r.from, r.to, function (range) {
			return kitchenReport(C.summarizeKitchen(calcInput(range), r.from, r.to), r);
		});
	}

	/** A date in the kitchen's Reports → that day in its Daily entry. */
	function openKitchenDay(date) {
		go(function () {
			S.tab = 'entry';
			S.kitchenDate = date;
		});
	}

	function kitchenReport(s, r) {
		const tot = s.totals;
		const kitchenPct = 100 - s.serverPct;
		const parts = [];
		s.warnings.forEach(function (w) {
			if ('missingTotal' === w.type) {
				if (w.date !== S.today) { // normal until closing
					parts.push(el('div', { class: 'notice warn', text: t('warnKitchenNotFinal', { date: niceDate(w.date, true) }) }));
				}
				return;
			}
			parts.push(el('div', { class: 'notice warn' }, [
				t('warnNoKitchenHours', { date: niceDate(w.date, true), amount: money(w.cents) }) + ' ',
				el('button', { type: 'button', class: 'btn small no-print', onclick: function () { openKitchenDay(w.date); } }, t('enterHours')),
			]));
		});

		parts.push(el('h3', { class: 'section-title', text: t('perPersonTitle') }));
		parts.push(s.rows.length
			? personTable(t('person'), s.rows, { tips: tot.paid, hours: tot.hours }, true, function (x) {
				go(function () { S.kitchenPersonId = x.id; });
			})
			: el('p', { class: 'muted', text: t('noData') }));

		if (s.days.length) {
			parts.push(el('h3', { class: 'section-title', text: t('perDayTitle') }));
			parts.push(el('p', { class: 'muted small no-print', text: t('kitchenPerDayHelp') }));
			parts.push(el('div', { class: 'table-wrap' }, el('table', { class: 'grid report-grid' }, [
				el('thead', null, el('tr', null, [
					el('th', { text: t('date') }),
					el('th', { class: 'num', text: t('colTotalTips') }),
					el('th', { class: 'num', text: t('colKitchen', { pct: kitchenPct }) }),
					el('th', { class: 'num', text: t('colHours') }),
					el('th', { class: 'num', text: t('colPerHour') }),
					el('th', { class: 'num', text: t('colLeftover') }),
				])),
				el('tbody', null, s.days.map(function (d) {
					let total = '—';
					if (d.hasTips) {
						total = d.final ? money(d.totalTips) : t('missing');
					}
					let left = '—';
					if (d.unallocated) {
						left = t('notSplit', { amount: money(d.unallocated) });
					} else if (d.leftover) {
						left = money(d.leftover);
					}
					return el('tr', null, [
						el('td', { class: 'name' }, dateLink(d.date, 'openKitchenDay', function () { openKitchenDay(d.date); })),
						el('td', { class: 'num strong', text: total }),
						el('td', { class: 'num', text: d.hasTips ? money(d.kitchen) + (d.final ? '' : ' *') : '—' }),
						el('td', { class: 'num', text: d.hours ? C.formatHours(d.hours) : '—' }),
						el('td', { class: 'num muted', text: d.perHourCents ? money(d.perHourCents) : '—' }),
						el('td', { class: 'num muted', text: left }),
					]);
				})),
			])));
			if (s.days.some(function (d) { return d.hasTips && !d.final; })) {
				parts.push(el('p', { class: 'muted small', text: t('kitchenNotFinalNote') }));
			}
		}
		return reportCard(s, r, t('kitchenTitle') + ' · ', [
			statCard(t('cardTotalTips'), money(tot.tips), ''),
			statCard(t('cardKitchen', { pct: kitchenPct }), money(tot.kitchen), 'accent'),
			statCard(t('cardKitchenHours'), C.formatHours(tot.hours), ''),
			statCard(t('colPerHour'), tot.perHourCents ? money(tot.perHourCents) : '—', ''),
		], parts, function () { downloadKitchenCsv(s); });
	}

	function downloadKitchenCsv(s) {
		const lines = [];
		lines.push([t('kitchenTitle'), s.from + ' ~ ' + s.to]);
		lines.push([t('team'), t('person'), t('colTips'), t('colHours'), t('colPerHour')]);
		s.rows.forEach(function (r) {
			lines.push([teamLabel(kitchenTeamOf(r)), personName(r), C.centsToPlain(r.tips), C.formatHours(r.hours), C.centsToPlain(r.perHourCents)]);
		});
		lines.push(['', t('total'), C.centsToPlain(s.totals.paid), C.formatHours(s.totals.hours), C.centsToPlain(s.totals.perHourCents)]);
		lines.push([]);
		lines.push([t('date'), t('colTotalTips'), t('colKitchen', { pct: 100 - s.serverPct }), t('colHours'), t('colPerHour'), t('colLeftover'), t('colNotSplit')]);
		s.days.forEach(function (d) {
			lines.push([d.date, d.hasTips && d.final ? C.centsToPlain(d.totalTips) : '', C.centsToPlain(d.kitchen), C.formatHours(d.hours),
				C.centsToPlain(d.perHourCents), C.centsToPlain(d.leftover), C.centsToPlain(d.unallocated)]);
		});
		lines.push([t('total'), C.centsToPlain(s.totals.tips), C.centsToPlain(s.totals.kitchen), C.formatHours(s.totals.hours),
			C.centsToPlain(s.totals.perHourCents), C.centsToPlain(s.totals.leftover), C.centsToPlain(s.totals.unallocated)]);
		lines.push([]);
		lines.push([t('perDayStaffTitle')]);
		lines.push([t('date'), t('team'), t('person'), t('colHours'), t('colTips')]);
		s.days.forEach(function (d) {
			d.staff.forEach(function (x) {
				lines.push([d.date, teamLabel(kitchenTeamOf(x)), personName(x), C.formatHours(x.hours), C.centsToPlain(x.tips)]);
			});
		});
		downloadCsvFile('kitchen_tips_' + s.from + '_' + s.to + '.csv', lines);
	}

	/** One kitchen / sushi bar person: totals and their days, for the report's range. */
	function renderKitchenPerson(seq) {
		const id = S.kitchenPersonId;
		const people = kitchenStaff();
		if (!people.some(function (x) { return x.id === id; })) {
			S.kitchenPersonId = null; // removed or moved meanwhile
			render();
			return;
		}
		personView(seq, {
			label: t('person'),
			people: people,
			id: id,
			pick: function (v) { S.kitchenPersonId = v; },
			back: function () { S.kitchenPersonId = null; },
			note: 'kitchenNotFinalNote',
			load: function (input, r) {
				const s = C.summarizeKitchen(input, r.from, r.to);
				return {
					row: s.rows.find(function (x) { return x.id === id; }),
					list: s.personDays[id] || [],
					mark: function (d) { return !d.final; },
				};
			},
		});
	}

	/**
	 * The kitchen's Daily entry: the kitchen and sushi bar hours of one date,
	 * next to that day's total tips (from the servers' entry, read-only).
	 * Saves itself like the daily tips (see autoSaver): the whole date is sent
	 * each time, so it is always exactly what is on screen. Locks like the
	 * daily tips too (see dayLock).
	 */
	function kitchenHoursForm(date, input) {
		const pct = S.settings.server_pct;
		const lock = dayLock(date);
		const readOnly = lock.readOnly;
		const saved = {};
		input.kitchenHours.forEach(function (h) {
			if (h.date === date) {
				saved[h.staffId] = h.hundredths;
			}
		});
		const day = input.days.find(function (d) { return d.date === date; }) || null;
		const people = kitchenStaff().filter(function (x) { return x.active || saved[x.id]; });

		let dirty = false;
		const fields = {};
		const shareCells = {};
		const foot = { hours: el('th', { class: 'num' }, '0'), share: el('th', { class: 'num' }, '—') };
		const leftoverLine = el('p', { class: 'split-line' });

		/** The typed hours (`soft`: see softValue). */
		function read(soft) {
			const out = { hours: [], bad: [], typing: false };
			people.forEach(function (p) {
				const field = fields[p.id];
				const v = softValue(field, C.parseHours, UNFINISHED_HOURS, soft, out);
				const h = v === '' ? 0 : C.parseHours(v);
				field.classList.toggle('invalid', h === null);
				if (h === null) {
					out.bad.push(p.name);
				} else if (h > 0) {
					out.hours.push({ server_id: p.id, hundredths: h });
				}
			});
			return out;
		}

		function update() {
			const f = read(true);
			const s = C.summarizeKitchen({
				serverPct: pct,
				staff: S.servers,
				days: day ? [day] : [],
				kitchenHours: f.hours.map(function (h) { return { date: date, staffId: h.server_id, hundredths: h.hundredths }; }),
			}, date, date);
			const d = s.days[0] || null;
			const tips = {};
			(d ? d.staff : []).forEach(function (x) { tips[x.id] = x.tips; });
			people.forEach(function (p) {
				shareCells[p.id].replaceChildren(tips[p.id] ? el('strong', { text: money(tips[p.id]) }) : '—');
			});
			foot.hours.textContent = C.formatHours(d ? d.hours : 0);
			foot.share.textContent = d && d.hasTips ? money(d.paid) : '—';
			leftoverLine.textContent = d && d.leftover > 0 ? t('leftoverLine', { amount: money(d.leftover) }) : '';
		}

		const saver = autoSaver({
			isDirty: function () { return dirty; },
			take: function () {
				dirty = false;
				return true;
			},
			giveBack: function () { dirty = true; },
			clear: function () { dirty = false; },
			prepare: function (soft) {
				const f = read(soft);
				if (f.typing) {
					return { typing: true };
				}
				return {
					problem: f.bad.length ? { msg: t('errBadHours', { names: f.bad.join(', ') }) } : null,
					send: function (sent, keepalive) {
						return API.rpc('save_kitchen_hours', { p_token: S.token, p_date: date, p_hours: f.hours }, { keepalive: keepalive });
					},
				};
			},
			restore: function () {
				S.side = 'kitchen';
				S.tab = 'entry';
				S.kitchenDate = date;
				picker.input.value = date;
			},
		});

		function onInput(e) {
			dirty = true;
			update();
			saver.input(e.target);
		}

		const picker = dayPicker(date, function (d) {
			S.kitchenDate = d;
			render();
		}, lock);

		let poolLine;
		if (!day) {
			poolLine = el('p', { class: 'notice warn', text: t('kitchenNoTips') });
		} else {
			// The hours total is in the table's last row, live while typing.
			poolLine = el('div', null, [
				el('div', { class: 'cards' }, [
					statCard(t('cardTotalTips'), day.totalTips === null ? t('missing') : money(day.totalTips), ''),
					statCard(t('cardKitchen', { pct: 100 - pct }), money(C.kitchenPool(day, pct)) + (day.totalTips === null ? ' *' : ''), 'accent'),
				]),
				day.totalTips === null ? el('p', { class: 'muted small', text: t('kitchenNotFinalNote') }) : null,
			]);
		}

		const table = people.length ? hoursTable(t('person'), kitchenGroups(people).map(function (g) {
			return [groupRow(g.team, 3)].concat(g.list.map(function (p) {
				fields[p.id] = hoursInput(p.name, saved[p.id] ? C.formatHours(saved[p.id]) : '', readOnly, onInput);
				shareCells[p.id] = el('td', { class: 'num share' }, '—');
				return hoursRow(p, fields[p.id], shareCells[p.id]);
			}));
		}), foot) : noStaffNotice('noKitchenStaffYet', 'goToPeople');

		const form = el('form', { class: 'card narrow', novalidate: true }, [
			picker.node,
			dayStatus(lock),
			people.length && !readOnly ? saver.bar.node : null,
			poolLine,
			table,
			leftoverLine,
			people.length && !readOnly ? el('p', { class: 'muted small', text: t('kitchenHoursHelp') }) : null,
		]);
		const opened = saver.attach(form);
		entryForm = readOnly ? null : opened;
		saver.bar.set(Object.keys(saved).length ? 'stored' : 'idle');
		update();
		return form;
	}

	/* ------------------------------------------------------------------ */
	/* Servers tab                                                         */
	/* ------------------------------------------------------------------ */

	/** Runs a server change and redraws. Returns the database's answer, or false if it failed. */
	async function serverAction(fn, args, button) {
		return busy(button, async function () {
			let result;
			try {
				result = await API.rpc(fn, Object.assign({ p_token: S.token }, args));
				await refreshBootstrap();
			} catch (e) {
				handleError(e);
				return false;
			}
			render();
			return result || true;
		});
	}

	/**
	 * The list is alphabetical, so a new or renamed server lands somewhere in
	 * the middle. Scroll to that row and flash it so it is easy to find.
	 */
	function showServerRow(id) {
		const row = Array.prototype.find.call(document.querySelectorAll('.server-row'), function (li) {
			return li.getAttribute('data-server-id') === id;
		});
		if (row) {
			row.classList.add('is-new');
			row.scrollIntoView({ block: 'nearest' });
		}
	}

	/**
	 * Delete a person (admin). Someone with hours on record gets a second,
	 * clearer question first: their hours go too, and those days are split
	 * again among the others.
	 */
	async function deleteServer(s, button) {
		let usage;
		try {
			usage = await busy(button, function () {
				return API.rpc('server_usage', { p_token: S.token, p_id: s.id });
			});
		} catch (e) {
			handleError(e);
			return;
		}
		const days = usage && usage.days > 0 ? usage.days : 0;
		const question = days ? t('confirmDeleteServerData', {
			name: s.name,
			days: days,
			first: niceDate(usage.first, true),
			last: niceDate(usage.last, true),
		}) : t('confirmDeleteServer', { name: s.name });
		if (window.confirm(question)) {
			serverAction('delete_server', days ? { p_id: s.id, p_force: true } : { p_id: s.id }, button);
		}
	}

	const TEAMS = ['server', 'sushi', 'kitchen'];

	function teamLabel(team) {
		return t('team_' + team);
	}

	function renderStaffTab() {
		const admin = isAdmin();
		const kitchenSide = 'kitchen' === side();
		// Each side lists (and adds to) its own teams.
		const teams = kitchenSide ? KITCHEN_TEAMS : ['server'];
		const list = kitchenSide ? kitchenStaff() : serverStaff();
		const nameInput = el('input', { type: 'text', maxlength: C.MAX_NAME_LENGTH, placeholder: t('serverNamePlaceholder'), autocomplete: 'off', 'aria-label': t('serverNamePlaceholder') });
		const addBtn = el('button', { type: 'submit', class: 'btn primary' }, t('addServer'));
		// The kitchen side picks sushi bar or kitchen; the servers' side only adds servers.
		const teamInput = teams.length > 1 ? el('select', { 'aria-label': t('team') }, teams.map(function (team) {
			return el('option', { value: team }, teamLabel(team));
		})) : null;

		async function onAdd(ev) {
			ev.preventDefault();
			const name = C.cleanName(nameInput.value);
			if (!name) {
				toast(t('err_invalid_name'), 'error');
				return;
			}
			const team = teamInput ? teamInput.value : 'server';
			const args = { p_name: name };
			if (teamInput) {
				args.p_team = team; // servers: left out (older databases don't know it)
			}
			const added = await serverAction('add_server', args, addBtn);
			if (added) {
				const again = document.querySelector('.add-server input');
				if (again) {
					again.focus({ preventScroll: true }); // ready for the next name
				}
				const sel = document.querySelector('.add-server select');
				if (sel) {
					sel.value = team; // adding a whole team in a row
				}
				showServerRow(added.id);
			}
		}

		function row(s) {
			return el('li', { class: 'server-row' + (s.active ? '' : ' is-inactive'), 'data-server-id': s.id }, [
				// Only the admin can change an existing name (staff can still add servers).
				!admin ? el('span', { class: 'server-name', text: s.name }) : el('input', {
					type: 'text',
					maxlength: C.MAX_NAME_LENGTH,
					value: s.name,
					'aria-label': t('serverNamePlaceholder'),
					onchange: function (e) {
						const name = C.cleanName(e.target.value);
						if (!name) {
							e.target.value = s.name;
							toast(t('err_invalid_name'), 'error');
							return;
						}
						serverAction('rename_server', { p_id: s.id, p_name: name }).then(function (ok) {
							if (ok) {
								showServerRow(s.id); // the new name may have moved it
							} else {
								e.target.value = s.name;
							}
						});
					},
				}),
				// Only inactive servers are marked; the empty span keeps the columns lined up.
				s.active ? el('span') : el('span', { class: 'badge', text: t('inactive') }),
				admin ? el('div', { class: 'row tight' }, [
					el('select', {
						class: 'team-select',
						'aria-label': t('teamOf', { name: s.name }),
						onchange: function (e) {
							const to = e.target.value;
							serverAction('set_server_team', { p_id: s.id, p_team: to }, e.currentTarget).then(function (ok) {
								if (ok) {
									toast(t('movedTeam', { name: s.name, team: teamLabel(to) }));
									showServerRow(s.id); // it moved to another group (or to the other side)
								} else {
									e.target.value = teamOf(s);
								}
							});
						},
					}, TEAMS.map(function (team) {
						return el('option', { value: team, selected: team === teamOf(s) }, teamLabel(team));
					})),
					el('button', {
						type: 'button',
						class: 'btn small',
						onclick: function (e) { serverAction('set_server_active', { p_id: s.id, p_active: !s.active }, e.currentTarget); },
					}, s.active ? t('deactivate') : t('activate')),
					el('button', {
						type: 'button',
						class: 'btn small ghost danger',
						onclick: function (e) { deleteServer(s, e.currentTarget); },
					}, t('delete')),
				]) : null,
			]);
		}

		// The kitchen side: one group per team; the servers' side: one list.
		const groups = kitchenSide ? kitchenGroups(list).map(function (g) {
			return [
				el('h3', { class: 'section-title', text: teamLabel(g.team) + ' (' + g.list.length + ')' }),
				el('ul', { class: 'server-list' }, g.list.map(row)),
			];
		}) : el('ul', { class: 'server-list' }, list.map(row));

		let help = 'staffHelp';
		if (admin) {
			help = 'staffHelpAdmin';
		} else if (kitchenSide) {
			help = 'kitchenStaffHelp';
		}
		return el('section', { class: 'card narrow' }, [
			el('h2', { text: kitchenSide ? t('kitchenStaffTitle') : t('staffTitle') }),
			el('p', { class: 'muted', text: t(help) }),
			el('form', { class: 'row add-server', onsubmit: onAdd }, [nameInput, teamInput, addBtn]),
			list.length ? groups : el('p', { class: 'muted', text: kitchenSide ? t('noKitchenStaffYet') : t('noServersYet') }),
		]);
	}

	/* ------------------------------------------------------------------ */
	/* Schedule tab — the servers' weekly schedule                         */
	/* ------------------------------------------------------------------ */

	/** "Monday" … "Sunday" for 1 … 7 (2024-01-01 was a Monday). */
	function weekdayName(weekday) {
		return formatter('weekday', function (loc) {
			return new Intl.DateTimeFormat(loc, { weekday: 'long', timeZone: 'UTC' });
		}).format(new Date(C.toUtcMs(C.addDays('2024-01-01', weekday - 1))));
	}

	/**
	 * One weekday and shift: who is on it, how many, and a menu to add someone.
	 * Every change saves the whole slot right away (save_schedule) and redraws
	 * only this slot.
	 */
	function scheduleSlot(weekday, shift) {
		const node = el('div', { class: 'sched-slot ' + shift });

		/** Ids on this slot, alphabetical (like every list of servers). */
		function current() {
			return serverStaff().filter(function (s) {
				return S.schedule.some(function (w) {
					return w.weekday === weekday && w.shift === shift && w.server_id === s.id;
				});
			}).map(function (s) { return s.id; });
		}

		async function save(ids) {
			node.querySelectorAll('select, button').forEach(function (x) { x.disabled = true; });
			try {
				await API.rpc('save_schedule', { p_token: S.token, p_weekday: weekday, p_shift: shift, p_server_ids: ids });
			} catch (e) {
				handleError(e);
				draw();
				return;
			}
			S.schedule = S.schedule.filter(function (w) {
				return !(w.weekday === weekday && w.shift === shift);
			}).concat(ids.map(function (id) {
				return { weekday: weekday, shift: shift, server_id: id };
			}));
			draw();
			toast(t('saved'));
		}

		function draw() {
			const ids = current();
			const people = serverStaff().filter(function (s) { return ids.indexOf(s.id) >= 0; });
			const addable = serverStaff().filter(function (s) { return s.active && ids.indexOf(s.id) < 0; });
			const label = ('day' === shift ? '☀ ' : '☾ ') + t(shift);
			node.replaceChildren(); // then appendChildren, which skips the parts left out (null)
			appendChildren(node, [
				el('h4', null, [label, el('span', { class: 'sched-count', text: t(1 === ids.length ? 'peopleCountOne' : 'peopleCount', { n: ids.length }) })]),
				people.length ? el('ul', { class: 'sched-list' }, people.map(function (s) {
					return el('li', null, [
						el('span', { class: 'sched-name' }, [s.name, s.active ? null : el('span', { class: 'tag', text: t('inactiveTag') })]),
						el('button', {
							type: 'button',
							class: 'btn small ghost danger sched-remove',
							'aria-label': t('scheduleRemove', { name: s.name }),
							title: t('scheduleRemove', { name: s.name }),
							onclick: function () {
								save(ids.filter(function (id) { return id !== s.id; }));
							},
						}, '✕'),
					]);
				})) : null,
				addable.length ? pickFromListOnly(el('select', {
					class: 'sched-add',
					'aria-label': weekdayName(weekday) + ' ' + label + ' ' + t('scheduleAdd'),
					onchange: function (e) {
						if (e.target.value) {
							save(ids.concat([e.target.value]));
						}
					},
				}, [el('option', { value: '' }, t('scheduleAdd'))].concat(addable.map(function (s) {
					return el('option', { value: s.id }, s.name);
				})))) : null,
			]);
		}

		draw();
		return node;
	}

	function renderScheduleTab() {
		if (!serverStaff().length) {
			return el('section', { class: 'card narrow' }, [
				el('h2', { text: t('scheduleTitle') }),
				noStaffNotice('noServersYet', 'goToServers'),
			]);
		}
		const today = C.isoWeekday(S.today);
		return el('section', { class: 'card narrow' }, [
			el('h2', { text: t('scheduleTitle') }),
			el('p', { class: 'muted', text: t('scheduleHelp') }),
			[1, 2, 3, 4, 5, 6, 7].map(function (wd) {
				return el('div', { class: 'sched-day' + (wd === today ? ' is-today' : '') }, [
					el('h3', { class: 'section-title' }, [weekdayName(wd), wd === today ? el('span', { class: 'badge on', text: t('today') }) : null]),
					el('div', { class: 'sched-shifts' }, [scheduleSlot(wd, 'day'), scheduleSlot(wd, 'night')]),
				]);
			}),
		]);
	}

	/* ------------------------------------------------------------------ */
	/* Settings tab                                                        */
	/* ------------------------------------------------------------------ */

	function renderSettingsTab() {
		const st = S.settings;
		const parts = [];

		parts.push(el('section', { class: 'card form' }, [
			el('h2', { text: t('settingsTitle') }),
			el('label', { class: 'field' }, [
				el('span', { text: t('language') }),
				el('select', {
					onchange: function (e) {
						lang = e.target.value;
						lsSet(LANG_KEY, lang);
						document.documentElement.lang = lang;
						render();
					},
				}, [
					el('option', { value: 'ko', selected: 'ko' === lang }, '한국어'),
					el('option', { value: 'en', selected: 'en' === lang }, 'English'),
				]),
			]),
			el('button', {
				type: 'button',
				class: 'btn',
				onclick: async function () {
					try {
						await API.rpc('logout', { p_token: S.token });
					} catch (e) { /* logging out locally is enough */ }
					clearSession();
					renderLogin();
				},
			}, t('logout')),
		]));

		if (!isAdmin()) {
			return el('div', { class: 'stack narrow' }, parts);
		}

		const nameIn = el('input', { type: 'text', maxlength: 60, value: st.restaurant_name });
		const pctIn = el('input', { type: 'number', min: 1, max: 100, step: 1, inputmode: 'numeric', value: String(st.server_pct) });
		const saveBtn = el('button', { type: 'submit', class: 'btn primary' }, t('save'));

		parts.push(el('form', {
			class: 'card form',
			onsubmit: async function (ev) {
				ev.preventDefault();
				const pct = Number(pctIn.value);
				if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
					toast(t('err_invalid_settings'), 'error');
					return;
				}
				await busy(saveBtn, async function () {
					try {
						await API.rpc('update_settings', { p_token: S.token, p_restaurant_name: nameIn.value, p_server_pct: pct, p_period_anchor: st.period_anchor });
						await refreshBootstrap();
					} catch (e) {
						handleError(e);
						return;
					}
					toast(t('saved'));
					render();
				});
			},
		}, [
			el('h2', { text: t('adminSettingsTitle') }),
			el('label', { class: 'field' }, [el('span', { text: t('restaurantName') }), nameIn]),
			el('label', { class: 'field' }, [el('span', { text: t('serverPct') }), pctIn, el('small', { class: 'muted', text: t('serverPctHelp') })]),
			saveBtn,
		]));

		parts.push(passwordForm('staff', t('changePin'), t('changePinHelp'), 4));
		parts.push(passwordForm('kitchen', t('changeKitchenPin'), t('changeKitchenPinHelp'), 4));
		parts.push(passwordForm('admin', t('changeAdminPw'), t('changeAdminPwHelp'), 8));
		parts.push(errorLogCard());
		return el('div', { class: 'stack narrow' }, parts);
	}

	/** Admin: the errors phones ran into (newest first), with CSV download and Clear. */
	function errorLogCard() {
		const body = el('div', { class: 'error-log', text: t('loading') });
		const seq = renderSeq;
		function show(list) {
			if (seq !== renderSeq) {
				return; // the user moved on
			}
			if (!list.length) {
				body.replaceChildren(el('p', { class: 'muted', text: t('errorLogEmpty') }));
				return;
			}
			const shown = list.slice(0, 50);
			body.replaceChildren(
				el('p', { class: 'muted small', text: t('errorLogCount', { n: list.length, shown: shown.length }) }),
				el('ul', { class: 'error-list' }, shown.map(function (x) {
					const when = niceTime(new Date(x.at), true);
					return el('li', null, el('details', null, [
						el('summary', null, [
							el('span', { class: 'muted', text: when + ' · ' + roleLabel(x.role) + ' · ' }),
							el('strong', { text: x.code }),
							x.message ? el('span', { text: ' — ' + x.message }) : null,
						]),
						el('pre', { text: [x.context, x.page ? 'page: ' + x.page : '', x.ua].filter(Boolean).join('\n') }),
					]));
				})),
				el('div', { class: 'row actions' }, [
					el('button', {
						type: 'button',
						class: 'btn danger ghost',
						onclick: async function (e) {
							if (!window.confirm(t('confirmClearErrors'))) {
								return;
							}
							await busy(e.currentTarget, async function () {
								try {
									await API.rpc('clear_error_log', { p_token: S.token });
								} catch (err) {
									handleError(err);
									return;
								}
								toast(t('deleted'));
								show([]);
							});
						},
					}, t('clearErrors')),
					el('button', {
						type: 'button',
						class: 'btn',
						onclick: function () {
							const lines = [['time', 'role', 'code', 'message', 'context', 'page', 'device']].concat(list.map(function (x) {
								return [x.at, x.role, x.code, x.message || '', x.context || '', x.page || '', x.ua || ''];
							}));
							downloadCsvFile('errors_' + S.today + '.csv', lines);
						},
					}, t('downloadCsv')),
				]),
			);
		}
		API.rpc('get_error_log', { p_token: S.token }).then(show, function (e) {
			if (seq === renderSeq) {
				body.replaceChildren(el('p', { class: 'notice error', text: errMessage(e) }));
			}
		});
		return el('section', { class: 'card' }, [
			el('h2', { text: t('errorLogTitle') }),
			el('p', { class: 'muted small', text: t('errorLogHelp') }),
			body,
		]);
	}

	function passwordForm(kind, title, help, min) {
		const a = el('input', { type: 'password', autocomplete: 'new-password', minlength: min, maxlength: 200, 'aria-label': t('newPassword') });
		const b = el('input', { type: 'password', autocomplete: 'new-password', minlength: min, maxlength: 200, 'aria-label': t('confirmPassword') });
		const btn = el('button', { type: 'submit', class: 'btn' }, t('change'));
		return el('form', {
			class: 'card form',
			onsubmit: async function (ev) {
				ev.preventDefault();
				if (a.value.length < min) {
					toast(t('errPasswordShort', { n: min }), 'error');
					return;
				}
				if (a.value !== b.value) {
					toast(t('errPasswordMismatch'), 'error');
					return;
				}
				await busy(btn, async function () {
					try {
						await API.rpc('change_password', { p_token: S.token, p_kind: kind, p_new_password: a.value });
					} catch (e) {
						handleError(e);
						return;
					}
					a.value = '';
					b.value = '';
					toast(t('passwordChanged'));
				});
			},
		}, [
			el('h2', { text: title }),
			el('p', { class: 'muted small', text: help }),
			el('label', { class: 'field' }, [el('span', { text: t('newPassword') }), a]),
			el('label', { class: 'field' }, [el('span', { text: t('confirmPassword') }), b]),
			btn,
		]);
	}

	/* ------------------------------------------------------------------ */
	/* Boot                                                                */
	/* ------------------------------------------------------------------ */

	// Coming back to the app (e.g. after checking the POS): refresh "today"
	// and the session silently. Never re-render here — that would wipe
	// what the user was typing.
	document.addEventListener('visibilitychange', function () {
		if ('hidden' === document.visibilityState && entryForm) {
			entryForm.flush(true); // switching apps / locking the phone: save now
		}
		if ('visible' === document.visibilityState && S.role) {
			const before = S.today;
			refreshBootstrap().then(function () {
				if (S.today !== before && 'entry' === S.tab && !S.unlock) {
					render(); // a new day started: what was today is now a past day (locked until "Edit")
				}
			}).catch(function (e) {
				if (e && e.code === 'not_authenticated') {
					handleError(e);
				}
			});
		}
	});

	// Closing the tab or reloading: save now, and warn if something is not saved.
	window.addEventListener('pagehide', function () {
		if (entryForm) {
			entryForm.flush(true);
		}
	});
	window.addEventListener('beforeunload', function (ev) {
		if (entryForm) {
			entryForm.flush(true);
			if (entryForm.unsaved() || S.unlock) { // typed but not sendable, or Done not tapped
				ev.preventDefault();
				ev.returnValue = '';
			}
		}
	});

	boot();
}());
