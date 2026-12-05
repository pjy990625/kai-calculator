/*
 * Kai Calculator — pure calculation logic (no DOM, no network).
 *
 * Loaded as a classic <script> in the browser (window.KaiCalc) and via
 * require() in Node for the unit tests. No build step.
 *
 * Money is always integer CENTS and hours are integer HUNDREDTHS of an
 * hour (5.5h = 550), so no floating point rounding errors creep in.
 *
 * Tip rule (per date):
 *   night tips  = whole-day total − day tips
 *   per shift:  servers' pool = tips × server% (default 60%)
 *               kitchen/sushi = tips − servers' pool (40%)
 *               server A      = servers' pool ÷ all servers' hours on that shift × A's hours
 *   per day:    kitchen pool  = the kitchen part of both shifts
 *               cook B        = kitchen pool ÷ all kitchen + sushi bar hours that day × B's hours
 *               (one pool for the kitchen and the sushi bar; their hours are per day, not per shift)
 *
 * Rounding rule (the restaurant's): each server's share is paid in WHOLE
 * DOLLARS. Everyone gets the whole dollars of their exact share; the spare
 * dollars of the pool then go to the largest fractions first, so a shift
 * normally has less than $1 left over. Servers with the same fraction (e.g.
 * the same hours) are rounded up together or not at all; a group that does
 * not fit is skipped and the next fraction gets the dollar. Whatever is left
 * of the pool is reported as `leftover`.
 */
(function (root, factory) {
	'use strict';
	const api = factory();
	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	} else {
		root.KaiCalc = api;
	}
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	const SHIFTS = ['day', 'night'];
	const MAX_CENTS = 100000000;
	const MAX_SHIFT_HOURS = 2400;
	const MAX_NAME_LENGTH = 60;

	/* ------------------------------------------------------------------ */
	/* Dates — 'YYYY-MM-DD' strings, all arithmetic in UTC (no DST bugs)   */
	/* ------------------------------------------------------------------ */

	const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
	const DAY_MS = 86400000;

	function pad2(n) {
		return (n < 10 ? '0' : '') + n;
	}

	function isIsoDate(s) {
		const m = ISO_RE.exec(typeof s === 'string' ? s : '');
		if (!m) {
			return false;
		}
		const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
		return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
	}

	function toUtcMs(iso) {
		const m = ISO_RE.exec(iso);
		return Date.UTC(+m[1], +m[2] - 1, +m[3]);
	}

	function fromUtcMs(ms) {
		const d = new Date(ms);
		return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
	}

	function addDays(iso, n) {
		return fromUtcMs(toUtcMs(iso) + n * DAY_MS);
	}

	/** Day of the week like the paper schedule: 1 = Monday … 7 = Sunday. */
	function isoWeekday(iso) {
		const d = new Date(toUtcMs(iso)).getUTCDay(); // 0 = Sunday
		return 0 === d ? 7 : d;
	}

	/**
	 * The pay period containing `iso`. Pay periods are always the 1st–15th
	 * and the 16th–last day of each month.
	 */
	function payPeriodFor(iso) {
		const ym = iso.slice(0, 7);
		if (+iso.slice(8, 10) <= 15) {
			return { from: ym + '-01', to: ym + '-15' };
		}
		return { from: ym + '-16', to: monthRange(ym).to };
	}

	/** The pay period `n` periods before (n < 0) or after (n > 0) the one containing `iso`. */
	function shiftPayPeriod(iso, n) {
		let p = payPeriodFor(iso);
		for (let i = 0; i < Math.abs(n); i++) {
			p = payPeriodFor(n > 0 ? addDays(p.to, 1) : addDays(p.from, -1));
		}
		return p;
	}

	function monthKey(iso) {
		return iso.slice(0, 7);
	}

	function monthRange(ym) {
		const y = +ym.slice(0, 4);
		const m = +ym.slice(5, 7);
		// Day 0 of the next month = last day of this month.
		return { from: ym + '-01', to: fromUtcMs(Date.UTC(y, m, 0)) };
	}

	function shiftMonth(ym, n) {
		const y = +ym.slice(0, 4);
		const m = +ym.slice(5, 7);
		return fromUtcMs(Date.UTC(y, m - 1 + n, 1)).slice(0, 7);
	}

	/* ------------------------------------------------------------------ */
	/* Parsing / formatting user input                                     */
	/* ------------------------------------------------------------------ */

	/**
	 * "1,234.56" / "$80" / "80.5" → cents. Commas are thousands separators,
	 * except "12,5" / "12,50" (a comma followed by 1–2 digits and no dot),
	 * which some phone keyboards type as the decimal point.
	 * Returns null for empty or invalid input.
	 */
	function parseMoney(input) {
		let s = String(input == null ? '' : input).trim().replace(/[\s$]/g, '');
		if (/[.,]$/.test(s)) {
			return null; // "400." or "400," is unfinished, not $400
		}
		s = /^\d*,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
		const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s) || /^()\.(\d{1,2})$/.exec(s);
		if (!m) {
			return null;
		}
		const cents = (m[1] ? parseInt(m[1], 10) : 0) * 100 + parseInt((m[2] || '').padEnd(2, '0'), 10);
		return cents <= MAX_CENTS ? cents : null;
	}

	/**
	 * "5" / "5.5" / "5.25" / "5:30" → hundredths of an hour.
	 * Returns null for empty or invalid input, or more than 24h.
	 */
	function parseHours(input) {
		const s = String(input == null ? '' : input).trim().replace(',', '.');
		let v = null;
		// "2." or "2," is unfinished, not 2 hours: a decimal point needs digits after it.
		let m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(s) || /^()\.(\d{1,2})$/.exec(s);
		if (m) {
			v = (m[1] ? parseInt(m[1], 10) : 0) * 100 + parseInt((m[2] || '').padEnd(2, '0'), 10);
		} else {
			m = /^(\d{1,2}):([0-5]\d)$/.exec(s);
			if (m) {
				v = parseInt(m[1], 10) * 100 + Math.round(parseInt(m[2], 10) * 100 / 60);
			}
		}
		// Hours are kept in quarter steps (5, 5.25, 5.5, 5.75): 5.3 or 5:20 is a typo.
		return v !== null && v <= MAX_SHIFT_HOURS && v % 25 === 0 ? v : null;
	}

	/** 550 → "5.5", 500 → "5", 525 → "5.25" */
	function formatHours(h) {
		return (h / 100).toFixed(2).replace(/\.?0+$/, '');
	}

	/** 1250 → "12.50" (plain, for CSV) */
	function centsToPlain(c) {
		return (c / 100).toFixed(2);
	}

	/** For a money input: 35000 → "350", 1250 → "12.50". */
	function centsToInput(c) {
		return c % 100 === 0 ? String(c / 100) : centsToPlain(c);
	}

	function cleanName(s) {
		return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
	}

	/* ------------------------------------------------------------------ */
	/* Server order — always alphabetical                                  */
	/* ------------------------------------------------------------------ */

	// One fixed rule for every phone, whatever its language: upper/lower case
	// does not matter, "Server 2" comes before "Server 10", English names come
	// before Korean names, and Korean names are in 가나다 order.
	const NAME_COLLATOR = typeof Intl === 'object' && typeof Intl.Collator === 'function'
		? new Intl.Collator('en', { sensitivity: 'base', numeric: true })
		: null;

	function compareNames(a, b) {
		const x = String(a == null ? '' : a);
		const y = String(b == null ? '' : b);
		const c = NAME_COLLATOR ? NAME_COLLATOR.compare(x, y) : x.toLowerCase().localeCompare(y.toLowerCase());
		// Names that differ only by case/accents still need a stable order.
		return c !== 0 ? c : (x < y ? -1 : (x > y ? 1 : 0));
	}

	/**
	 * A copy of `servers` in alphabetical order. A new or renamed server simply
	 * takes its place by name — there is no manual order to keep up to date.
	 */
	function sortServers(servers) {
		return servers.slice().sort(function (a, b) {
			return compareNames(a.name, b.name) || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
		});
	}

	/* ------------------------------------------------------------------ */
	/* Splitting                                                           */
	/* ------------------------------------------------------------------ */

	/** Sum of `weight` over entries (hours in hundredths). */
	function sumWeights(entries) {
		return entries.reduce(function (a, e) { return a + e.weight; }, 0);
	}

	/** Servers' part of `tips` at `pct` percent, rounded half-up to the cent. */
	function serverPool(tips, pct) {
		return Math.floor((tips * pct + 50) / 100);
	}

	/**
	 * Split the servers' pool of one shift into WHOLE DOLLARS (returned in cents).
	 *
	 * Exact share of A = tips × pct% × A's hours ÷ all hours. Everyone first gets
	 * the whole dollars of their exact share. The spare whole dollars of the pool
	 * (serverPool, never exceeded) then go one each to the largest fractions
	 * first, whatever the fraction (.30 too), until none are left. People with
	 * the same fraction are one group: if the group does not fit as a whole,
	 * nobody in it is rounded up and the next smaller fraction is tried. So the
	 * leftover is under $1 unless only tied groups too big for the spare dollars
	 * remain. All arithmetic is in integers, so there are no float errors.
	 *
	 * @param {number} tips integer cents
	 * @param {number} pct servers' percent (0–100)
	 * @param {{key:string, weight:number}[]} entries weights (hundredths of hours) > 0
	 * @returns {Object<string, number>} key → cents (always a multiple of 100)
	 */
	function splitWholeDollars(tips, pct, entries) {
		const out = {};
		const sumW = sumWeights(entries);
		if (sumW <= 0) {
			return out;
		}
		// Exact share in dollars = tips·pct·w / (100 cents · 100 % · sumW).
		const den = 10000 * sumW;
		const maxDollars = Math.floor(serverPool(tips, pct) / 100); // the sum may never exceed the pool
		let given = 0;
		const rems = {};
		entries.forEach(function (e) {
			const exact = tips * pct * e.weight; // < 2^53 for realistic inputs
			const dollars = Math.floor(exact / den);
			out[e.key] = dollars * 100;
			given += dollars;
			const rem = exact % den;
			if (rem > 0) { // has a fraction → may get one of the spare dollars
				(rems[rem] = rems[rem] || []).push(e.key);
			}
		});
		let spare = maxDollars - given;
		const groups = Object.keys(rems).map(Number).sort(function (a, b) { return b - a; });
		for (let i = 0; i < groups.length && spare > 0; i++) {
			const keys = rems[groups[i]];
			if (keys.length <= spare) { // a tied group that does not fit is skipped
				keys.forEach(function (k) { out[k] += 100; });
				spare -= keys.length;
			}
		}
		return out;
	}

	/**
	 * One shift: servers get `pct`% split by hours (whole dollars, see
	 * splitWholeDollars), the rest goes to the kitchen.
	 *   pool = paid + leftover + unallocated, and pool + kitchen = tips,
	 * where paid = sum(shares) is what the servers actually receive.
	 * If nobody has hours, the servers' pool is reported as `unallocated`.
	 */
	function splitShift(tips, pct, entries) {
		const pool = serverPool(tips, pct);
		const worked = entries.filter(function (e) { return e.weight > 0; });
		const shares = splitWholeDollars(tips, pct, worked);
		const paid = Object.keys(shares).reduce(function (a, k) { return a + shares[k]; }, 0);
		return {
			tips: tips,
			pool: pool,
			kitchen: tips - pool,
			shares: shares,
			paid: paid,
			leftover: worked.length ? pool - paid : 0,
			unallocated: worked.length ? 0 : pool,
		};
	}

	/** Night tips of a day record (0 while the whole-day total is unknown). */
	function nightTips(day) {
		return day.totalTips === null || day.totalTips === undefined ? 0 : day.totalTips - day.dayTips;
	}

	/** The kitchen's part of a day (both shifts; the night counts once the total is in). */
	function kitchenPool(day, pct) {
		return SHIFTS.reduce(function (sum, shift) {
			const tips = 'day' === shift ? day.dayTips : nightTips(day);
			return sum + tips - serverPool(tips, pct);
		}, 0);
	}

	/* ------------------------------------------------------------------ */
	/* Summaries                                                           */
	/* ------------------------------------------------------------------ */

	/** Cents per hour (hours in hundredths), rounded to the cent; 0 without hours. */
	function perHour(cents, hours) {
		return hours > 0 ? Math.round(cents * 100 / hours) : 0;
	}

	/** id → position in `list`, and a comparator in that order (unknown ids last, then by id). */
	function ordering(list) {
		const index = {};
		list.forEach(function (x, i) { index[x.id] = i; });
		return {
			index: index,
			compare: function (a, b) {
				const ia = index[a] === undefined ? Infinity : index[a];
				const ib = index[b] === undefined ? Infinity : index[b];
				if (ia !== ib) {
					return ia < ib ? -1 : 1;
				}
				return a < b ? -1 : (a > b ? 1 : 0);
			},
		};
	}

	/** Hours entries with hours in [from, to], grouped by date. */
	function hoursByDate(list, from, to) {
		const out = {};
		list.forEach(function (h) {
			if (h.date >= from && h.date <= to && h.hundredths > 0) {
				(out[h.date] = out[h.date] || []).push(h);
			}
		});
		return out;
	}

	function emptyTotals() {
		return { dayHours: 0, nightHours: 0, hours: 0, dayTips: 0, nightTips: 0, tips: 0, perHourCents: 0 };
	}

	function finishRow(r) {
		r.hours = r.dayHours + r.nightHours;
		r.tips = r.dayTips + r.nightTips;
		r.perHourCents = perHour(r.tips, r.hours);
		return r;
	}

	/**
	 * Per-server totals and per-day details for [from, to] (inclusive).
	 *
	 * Rows come out in the order of `input.servers` (the app passes them
	 * alphabetically, see sortServers); servers that no longer exist come last.
	 *
	 * @param {{serverPct:number, servers:{id,name}[], days:{date,dayTips,totalTips}[],
	 *          hours:{date,serverId,shift,hundredths}[]}} input
	 */
	function summarize(input, from, to) {
		const pct = input.serverPct;
		const ord = ordering(input.servers);
		const order = ord.index;
		const byServerOrder = ord.compare;
		const hoursOn = hoursByDate(input.hours, from, to);

		const rows = {};
		const serverDays = {}; // serverId → [{date, dayHours, nightHours, dayTips, nightTips, hours, tips}]
		function serverDay(id, date) {
			const list = serverDays[id] = serverDays[id] || [];
			let d = list.length ? list[list.length - 1] : null;
			if (!d || d.date !== date) {
				d = { date: date, dayHours: 0, nightHours: 0, dayTips: 0, nightTips: 0, hours: 0, tips: 0 };
				list.push(d);
			}
			return d;
		}
		function row(id) {
			if (!rows[id]) {
				const i = order[id];
				rows[id] = Object.assign(emptyTotals(), { id: id, name: i === undefined ? null : input.servers[i].name });
			}
			return rows[id];
		}

		const totals = Object.assign(emptyTotals(), { pool: 0, kitchen: 0, leftover: 0, unallocated: 0, serverTips: 0, serverDayTips: 0, serverNightTips: 0 });
		const dayList = [];
		const warnings = [];

		input.days
			.filter(function (d) { return d.date >= from && d.date <= to; })
			.sort(function (a, b) { return a.date < b.date ? -1 : 1; })
			.forEach(function (d) {
				const tipsByShift = { day: d.dayTips, night: nightTips(d) };
				const detail = {
					date: d.date,
					dayTips: d.dayTips,
					nightTips: tipsByShift.night,
					totalTips: d.totalTips,
					pool: 0,
					kitchen: 0,
					leftover: 0,
					paid: 0, // what servers actually received that day
					dayHours: 0,
					nightHours: 0,
					perHourCents: 0,
					staff: [], // who worked that day: [{id, name, dayHours, nightHours, dayTips, nightTips, hours, tips, perHourCents}]
				};
				const staff = {};
				function staffRow(id) {
					if (!staff[id]) {
						staff[id] = Object.assign(emptyTotals(), { id: id, name: row(id).name });
					}
					return staff[id];
				}
				if (d.totalTips === null || d.totalTips === undefined) {
					warnings.push({ type: 'missingTotal', date: d.date });
				}
				SHIFTS.forEach(function (shift) {
					const entries = (hoursOn[d.date] || [])
						.filter(function (h) { return h.shift === shift; })
						.sort(function (a, b) { return byServerOrder(a.serverId, b.serverId); })
						.map(function (h) { return { key: h.serverId, weight: h.hundredths }; });
					const r = splitShift(tipsByShift[shift], pct, entries);
					entries.forEach(function (e) {
						row(e.key)[shift + 'Hours'] += e.weight;
						detail[shift + 'Hours'] += e.weight;
						const sd = serverDay(e.key, d.date);
						sd[shift + 'Hours'] += e.weight;
						sd.hours += e.weight;
						staffRow(e.key)[shift + 'Hours'] += e.weight;
					});
					Object.keys(r.shares).forEach(function (id) {
						row(id)[shift + 'Tips'] += r.shares[id];
						const sd = serverDay(id, d.date);
						sd[shift + 'Tips'] += r.shares[id];
						sd.tips += r.shares[id];
						staffRow(id)[shift + 'Tips'] += r.shares[id];
					});
					detail.pool += r.pool;
					detail.kitchen += r.kitchen;
					detail.leftover += r.leftover;
					detail.paid += r.paid;
					totals[shift + 'Tips'] += r.tips;
					totals.pool += r.pool;
					totals.kitchen += r.kitchen;
					totals.leftover += r.leftover;
					totals.unallocated += r.unallocated;
					if (r.unallocated > 0) {
						warnings.push({ type: 'noHours', date: d.date, shift: shift, cents: r.unallocated });
					}
				});
				detail.staff = Object.keys(staff).sort(byServerOrder).map(function (id) { return finishRow(staff[id]); });
				detail.perHourCents = perHour(detail.paid, detail.dayHours + detail.nightHours);
				dayList.push(detail);
			});

		const list = Object.keys(rows).sort(byServerOrder).map(function (id) { return finishRow(rows[id]); });
		list.forEach(function (r) {
			totals.dayHours += r.dayHours;
			totals.nightHours += r.nightHours;
			totals.serverTips += r.tips;
			totals.serverDayTips += r.dayTips;
			totals.serverNightTips += r.nightTips;
		});
		totals.hours = totals.dayHours + totals.nightHours;
		totals.tips = totals.dayTips + totals.nightTips;
		totals.perHourCents = perHour(totals.serverTips, totals.hours);

		return {
			from: from,
			to: to,
			serverPct: pct,
			rows: list,
			days: dayList,
			serverDays: serverDays,
			totals: totals,
			warnings: warnings,
		};
	}

	/**
	 * The kitchen and sushi bar for [from, to] (inclusive): each day's kitchen
	 * pool (the kitchen part of both shifts) split by that day's hours across
	 * everyone in the kitchen and at the sushi bar, in whole dollars like the
	 * servers (see splitWholeDollars).
	 *
	 * A day counts once it has tips or kitchen hours. A day with tips but no
	 * kitchen hours yet reports its pool as `unallocated` (warning 'noKitchenHours').
	 * `final` is false while the whole-day total is missing: the pool is then
	 * only the day shift's part and grows at closing.
	 *
	 * @param {{serverPct:number, staff:{id,name,team}[], days:{date,dayTips,totalTips}[],
	 *          kitchenHours:{date,staffId,hundredths}[]}} input
	 */
	function summarizeKitchen(input, from, to) {
		const pct = input.serverPct;
		const ord = ordering(input.staff);
		const order = ord.index;
		const byOrder = ord.compare;
		function info(id) {
			const i = order[id];
			return i === undefined ? { name: null, team: null } : { name: input.staff[i].name, team: input.staff[i].team };
		}

		const tipsByDate = {};
		input.days.forEach(function (d) {
			if (d.date >= from && d.date <= to) {
				tipsByDate[d.date] = d;
			}
		});
		const hoursOn = hoursByDate(input.kitchenHours, from, to);
		const dates = Object.keys(Object.assign({}, tipsByDate, hoursOn)).sort();

		const rows = {};
		const personDays = {}; // id → [{date, hours, tips, final}]
		const totals = { tips: 0, kitchen: 0, paid: 0, leftover: 0, unallocated: 0, hours: 0, perHourCents: 0 };
		const warnings = [];
		const dayList = dates.map(function (date) {
			const d = tipsByDate[date] || null;
			const kitchen = d ? kitchenPool(d, pct) : 0;
			const final = !!d && d.totalTips !== null && d.totalTips !== undefined;
			const entries = (hoursOn[date] || [])
				.sort(function (a, b) { return byOrder(a.staffId, b.staffId); })
				.map(function (h) { return { key: h.staffId, weight: h.hundredths }; });
			const shares = splitWholeDollars(kitchen, 100, entries);
			const hours = sumWeights(entries);
			const detail = {
				date: date,
				totalTips: d ? d.totalTips : null,
				dayTips: d ? d.dayTips : 0,
				hasTips: !!d,
				final: final,
				kitchen: kitchen,
				paid: 0,
				leftover: 0,
				unallocated: 0,
				hours: hours,
				perHourCents: 0,
				staff: [], // [{id, name, team, hours, tips}]
			};
			entries.forEach(function (e) {
				const tips = shares[e.key] || 0;
				const who = info(e.key);
				detail.staff.push({ id: e.key, name: who.name, team: who.team, hours: e.weight, tips: tips });
				detail.paid += tips;
				if (!rows[e.key]) {
					rows[e.key] = { id: e.key, name: who.name, team: who.team, hours: 0, tips: 0, perHourCents: 0 };
				}
				rows[e.key].hours += e.weight;
				rows[e.key].tips += tips;
				(personDays[e.key] = personDays[e.key] || []).push({ date: date, hours: e.weight, tips: tips, final: final });
			});
			if (entries.length) {
				detail.leftover = kitchen - detail.paid;
			} else if (kitchen > 0) {
				detail.unallocated = kitchen;
				warnings.push({ type: 'noKitchenHours', date: date, cents: kitchen });
			}
			if (d && !final) {
				warnings.push({ type: 'missingTotal', date: date });
			}
			detail.perHourCents = perHour(detail.paid, hours);
			totals.tips += d ? d.dayTips + nightTips(d) : 0;
			totals.kitchen += kitchen;
			totals.paid += detail.paid;
			totals.leftover += detail.leftover;
			totals.unallocated += detail.unallocated;
			totals.hours += hours;
			return detail;
		});
		totals.perHourCents = perHour(totals.paid, totals.hours);
		const list = Object.keys(rows).sort(byOrder).map(function (id) {
			const r = rows[id];
			r.perHourCents = perHour(r.tips, r.hours);
			return r;
		});
		return {
			from: from,
			to: to,
			serverPct: pct,
			rows: list,
			days: dayList,
			personDays: personDays,
			totals: totals,
			warnings: warnings,
		};
	}

	return {
		SHIFTS: SHIFTS,
		MAX_NAME_LENGTH: MAX_NAME_LENGTH,
		isIsoDate: isIsoDate,
		toUtcMs: toUtcMs,
		addDays: addDays,
		isoWeekday: isoWeekday,
		payPeriodFor: payPeriodFor,
		shiftPayPeriod: shiftPayPeriod,
		monthKey: monthKey,
		monthRange: monthRange,
		shiftMonth: shiftMonth,
		parseMoney: parseMoney,
		parseHours: parseHours,
		formatHours: formatHours,
		centsToPlain: centsToPlain,
		centsToInput: centsToInput,
		cleanName: cleanName,
		sortServers: sortServers,
		sumWeights: sumWeights,
		splitWholeDollars: splitWholeDollars,
		serverPool: serverPool,
		splitShift: splitShift,
		nightTips: nightTips,
		kitchenPool: kitchenPool,
		summarize: summarize,
		summarizeKitchen: summarizeKitchen,
	};
}));
