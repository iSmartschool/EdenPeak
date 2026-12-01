/* =========================================================================
 * iSmartSchool – API client with offline support                (ISSApi)
 * -------------------------------------------------------------------------
 * Every server call from the app goes through ISSApi.call(fn, params).
 *
 *  Transport   Hosted on GitHub Pages → HTTPS POST to the Apps Script web
 *              app (Api.gs → doPost). Hosted by Apps Script itself →
 *              google.script.run. Same app code either way.
 *
 *  Reads       get… / search… calls are network-first. Every successful
 *              answer is saved on this device (IndexedDB, per user). When
 *              the server can't be reached, the saved answer is used and
 *              the app shows when it was saved. On a slow connection the
 *              saved answer is shown after `slowNetworkSeconds` while the
 *              live answer keeps loading in the background (and is saved).
 *              Payments still waiting in the outbox are added to the fee and
 *              canteen balances shown, so nobody is asked to pay twice.
 *
 *  Writes      The everyday writes that are safe to repeat (fee & canteen
 *              payments, expenses, attendance, canteen register, scores,
 *              conduct) are put in an OUTBOX on this device when offline
 *              and sent automatically, in order, when the connection
 *              returns. Each carries an idempotency key or is a natural
 *              upsert on the server, so a retry can never double-charge.
 *              Anything else (rollover, user admin, deletions…) needs a
 *              live connection and says so.
 *
 *  Safety      Outbox items belong to the user who made them and are only
 *              sent with that user's own session. One tab sends at a time
 *              (Web Locks). Items the server rejects are kept for review in
 *              the Sync Center — never silently dropped.
 * ========================================================================= */
(function (global) {
  'use strict';

  var CFG = global.ISS_CONFIG || {};
  var API_URL = String(CFG.apiUrl || '').trim();
  var CACHE_DAYS = Math.max(1, Number(CFG.offlineCacheDays) || 30);
  var PREFETCH_MIN = CFG.prefetchEveryMinutes === 0 ? 0 : Math.max(2, Number(CFG.prefetchEveryMinutes) || 10);
  var PROTOCOL_VERSION = 1;
  // Seconds a read may take before the copy saved on this device is shown instead (0 = always wait).
  var SLOW_MS = CFG.slowNetworkSeconds === 0 ? 0 : Math.max(3, Number(CFG.slowNetworkSeconds) || 8) * 1000;
  // After a change, screens always wait for the live answer for this long, so a balance that
  // was just changed is never shown from an older saved copy.
  var FRESH_AFTER_WRITE_MS = 120000;
  var lastWriteAt = 0;
  // Server replies that mean "not now" rather than "no": the change is kept and retried.
  var TRANSIENT_RE = /system is busy|server is busy|Service invoked too many times|Exceeded maximum execution time|too many simultaneous|timed out|temporarily unavailable|try again later/i;
  // Several schools can be hosted under one address
  // (ismartschool.github.io/SchoolA/, …/SchoolB/). Browsers treat those as ONE
  // site, so every name stored on the device carries this copy's folder:
  // each school gets its own sign-in, saved screens and outbox.
  var APP_PATH = location.pathname.replace(/[^/]*$/, '') || '/';
  var NS = APP_PATH === '/' ? '' : ':' + APP_PATH;

  /* ---------------------------------------------------------------- policy */
  // Answers that are the same for everyone (shown before sign-in).
  var PUBLIC_READS = { getPublicConfig: 1, needsFirstTimeSetup: 1, getSchoolName: 1, getSchoolCrest: 1 };
  // Reads that are not worth keeping offline (large, admin-only or live-only).
  var NO_CACHE = { generateReportCardsBatch: 1, getDataHealth: 1, getArchiveStatus: 1, getRolePermissions: 1, getAllUsers: 1, getRoleNames: 1 };
  // Payroll screens contain salaries and bank details. They are NOT kept on the device unless the
  // school turns it on (cachePayroll: true in config.js).
  var PAYROLL_READS = { getPayrollSettings: 1, getPayrollStaff: 1, getPayrollRuns: 1, getPayrollRun: 1, getPayrollYearSummary: 1 };
  if (CFG.cachePayroll !== true) Object.keys(PAYROLL_READS).forEach(function (k) { NO_CACHE[k] = 1; });
  // Calls that must never wait for the outbox to be sent first.
  var NO_FLUSH_FIRST = { loginUser: 1, logoutUser: 1, validateSession: 1, registerFirstAdmin: 1, changePassword: 1, apiPing: 1 };
  // Long-running server jobs (Apps Script allows up to 6 minutes).
  var LONG = { processRollover: 1, promoteAllClasses: 1, archiveClosedTerms: 1, compactSheets: 1, bulkUploadStudents: 1, bulkDeleteStudents: 1,
               generateReportCardsBatch: 1, uploadClassResults: 1, payPayrollRun: 1, reversePayrollRun: 1, createDatabaseSchema: 1, updateClass: 1, updateSubject: 1 };
  // Writes that may be stored offline and sent later. `stamp` records facts
  // that belong to the moment the user acted (e.g. the date of a payment).
  var QUEUE = {
    recordFeePayment: {
      label: function (p) { return 'Fee payment · ' + money(p.amountPaid) + ' · ' + who(p.studentID); },
      idem: true, result: function () { return { receiptNumber: '', transactionID: null }; },
      stamp: function (p) { if (!p.paymentDate) p.paymentDate = today(); }
    },
    recordExpense: {
      label: function (p) { return 'Expense · ' + (p.description || '') + ' · ' + money(p.amount); },
      idem: true, result: function () { return { voucherNumber: '' }; },
      stamp: function (p) { if (!p.date) p.date = today() }
    },
    recordCanteenPayment: {
      label: function (p) { return 'Canteen payment · ' + (p.mode === 'debt' ? 'full debt' : money(p.amount)) + ' · ' + who(p.studentID); },
      idem: true, result: function (p) { return { amount: round2(p.amount), receiptNumber: '', txId: null, summary: '' }; },
      stamp: function (p) { if (!p.date) p.date = today() }
    },
    recordCanteenExpense: {
      label: function (p) { return 'Canteen expense · ' + (p.description || '') + ' · ' + money(p.amount); },
      idem: true, result: function () { return { voucherNumber: '' }; },
      stamp: function (p) { if (!p.date) p.date = today() }
    },
    markAttendanceBatch: {
      label: function (p) { return 'Attendance · ' + niceDate(p.date) + ' · ' + count(p.records, 'student'); }
    },
    saveCanteenRegister: {
      label: function (p) { return 'Canteen register · ' + niceDate(p.date) + ' · ' + count(p.entries, 'student'); },
      result: function () { return { blocked: [], tally: null }; }
    },
    recordSubjectScoreBatch: {
      label: function (p) { return 'Scores · ' + who(p.studentID) + ' · ' + count(p.scores, 'subject'); },
      result: function () { return { saved: 0, rejected: [] }; }
    },
    saveStudentConduct: {
      label: function (p) { return 'Conduct · ' + who(p.sid) + ' · ' + (p.conduct || ''); }
    }
  };
  var OFFLINE_MSG = {
    loginUser: "You're offline. Signing in needs an internet connection.",
    registerFirstAdmin: "You're offline. Setting up the first account needs an internet connection.",
    _default: "You're offline. This action needs a connection to the school server — please try again when you're back online."
  };
  var UNREACHABLE_MSG = "This device is online, but the school server didn't answer. Try again in a minute. If it keeps happening, the administrator should check the Apps Script deployment: Who has access must be \"Anyone\" and the newest version deployed (Troubleshooting: \"No server\").";
  var QUEUED_MSG = "Saved on this device. It will be sent to the server automatically when you're back online.";

  function isRead(fn) { return /^(get|search)/.test(fn) || !!PUBLIC_READS[fn]; }
  function timeoutFor(fn) { return LONG[fn] ? 330000 : isRead(fn) ? 45000 : 90000; }

  /* --------------------------------------------------------------- helpers */
  function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
  function money(v) { return 'GH₵ ' + round2(v).toFixed(2); }
  function count(list, noun) { var n = Array.isArray(list) ? list.length : 0; return n + ' ' + noun + (n === 1 ? '' : 's'); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function niceDate(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : String(ymd || '');
  }
  function who(sid) {
    try { var n = api.describeStudent && api.describeStudent(sid); if (n) return n; } catch (e) {}
    return String(sid || '');
  }
  function uid() {
    if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  function clone(v) {
    if (v === undefined || v === null) return v;
    try { return global.structuredClone ? structuredClone(v) : JSON.parse(JSON.stringify(v)); } catch (e) { return JSON.parse(JSON.stringify(v)); }
  }
  function withoutToken(params) {
    var out = {}; Object.keys(params || {}).forEach(function (k) { if (k !== 'token') out[k] = params[k]; }); return out;
  }
  function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; }).map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]); }).join(',') + '}';
  }
  function makeError(message, props) { var e = new Error(message); Object.keys(props || {}).forEach(function (k) { e[k] = props[k]; }); return e; }
  function offlineError(fn, kind) {
    return makeError(OFFLINE_MSG[fn] || OFFLINE_MSG._default, { name: 'OfflineError', offline: true, kind: kind || 'network' });
  }

  /* ---------------------------------------------------------------- events */
  var listeners = {};
  function on(ev, cb) { (listeners[ev] = listeners[ev] || []).push(cb); return function () { listeners[ev] = (listeners[ev] || []).filter(function (x) { return x !== cb; }); }; }
  function emit(ev, data) { (listeners[ev] || []).slice().forEach(function (cb) { try { cb(data); } catch (e) { console.error(e); } }); }

  /* ----------------------------------------------------------------- store */
  // IndexedDB with an in-memory fallback (private browsing / blocked storage).
  var store = (function () {
    var DB_NAME = 'iss-offline' + NS, VERSION = 1, dbp = null, mem = null;
    function memStore() {
      var m = { cache: new Map(), outbox: new Map(), meta: new Map() };
      return {
        persistent: false,
        get: function (s, k) { return Promise.resolve(clone(m[s].get(k))); },
        put: function (s, v) { m[s].set(v.key || v.id, clone(v)); return Promise.resolve(); },
        del: function (s, k) { m[s].delete(k); return Promise.resolve(); },
        all: function (s) { return Promise.resolve(Array.from(m[s].values()).map(clone)); },
        delWhere: function (s, pred) { Array.from(m[s].values()).forEach(function (v) { if (pred(v)) m[s].delete(v.key || v.id); }); return Promise.resolve(); }
      };
    }
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (resolve, reject) {
        if (!global.indexedDB) return reject(new Error('no indexedDB'));
        var req;
        try { req = indexedDB.open(DB_NAME, VERSION); } catch (e) { return reject(e); }
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' }).createIndex('user', 'user');
          if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        };
        req.onsuccess = function () {
          var db = req.result;
          db.onversionchange = function () { db.close(); };
          resolve(db);
        };
        req.onerror = function () { reject(req.error); };
        req.onblocked = function () { reject(new Error('IndexedDB blocked')); };
      });
      return dbp;
    }
    function tx(s, mode, work) {
      if (mem) return work(null);
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction(s, mode), os = t.objectStore(s), out;
          Promise.resolve(work(os)).then(function (v) { out = v; });
          t.oncomplete = function () { resolve(out); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error || new Error('transaction aborted')); };
        });
      });
    }
    function req2p(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); }
    var api = {
      persistent: true,
      ready: function () {
        return open().then(function () { return api; }, function (e) {
          console.warn('[ISSApi] Offline storage unavailable, using memory only:', e && e.message);
          mem = memStore(); api.persistent = false;
          ['get', 'put', 'del', 'all', 'delWhere'].forEach(function (k) { api[k] = mem[k]; });
          return api;
        });
      },
      get: function (s, k) { return tx(s, 'readonly', function (os) { return req2p(os.get(k)); }); },
      put: function (s, v) { return tx(s, 'readwrite', function (os) { os.put(v); }); },
      del: function (s, k) { return tx(s, 'readwrite', function (os) { os.delete(k); }); },
      all: function (s) { return tx(s, 'readonly', function (os) { return req2p(os.getAll()); }); },
      delWhere: function (s, pred) {
        return tx(s, 'readwrite', function (os) {
          return new Promise(function (resolve) {
            var c = os.openCursor();
            c.onsuccess = function () { var cur = c.result; if (!cur) return resolve(); if (pred(cur.value)) cur.delete(); cur.continue(); };
            c.onerror = function () { resolve(); };
          });
        });
      }
    };
    return api;
  })();
  var ready = store.ready();
  // The term/year the school is in, as last reported by the server. Things saved offline are
  // stamped with it, so after a term change they still land in the term they were made in.
  var period = null;
  function notePeriod(cfg) {
    var t = cfg && parseInt(cfg.currentTerm, 10), y = cfg && cfg.currentAcademicYear;
    if (!(t >= 1 && t <= 3) || !y) return;
    period = { term: t, year: String(y) };
    ready.then(function () { return store.put('meta', { key: 'period', value: period }); }).catch(function () {});
  }
  ready.then(function () { return store.get('meta', 'period'); }).then(function (row) { if (row && row.value && !period) period = row.value; }).catch(function () {});
  // A whole-school bundle saved in an earlier term must not be used after a rollover.
  function currentBundle(e) { return !!(e && e.data && (!period || !e.data.term || (+e.data.term === +period.term && String(e.data.academicYear) === String(period.year)))); }
  function stampPeriod(p) { if (period && !p.term) { p.term = period.term; p.academicYear = period.year; } }

  /* -------------------------------------------------------------- session */
  var session = null;            // { email, token }
  function scopeFor(fn) { return PUBLIC_READS[fn] ? '__public__' : (session ? session.email : null); }

  /* ------------------------------------------------------------ transport */
  function hasGsr() { return !!(global.google && google.script && google.script.run); }
  function remote(fn, params, timeoutMs) {
    if (hasGsr()) {
      return new Promise(function (resolve, reject) {
        google.script.run.withSuccessHandler(resolve).withFailureHandler(function (err) {
          var msg = err && err.message ? err.message : String(err);
          if (/NetworkError|network connection|failed to fetch/i.test(msg)) reject(makeError(OFFLINE_MSG._default, { offline: true, kind: 'network', name: 'OfflineError' }));
          else reject(makeError(msg, { transient: TRANSIENT_RE.test(msg) }));
        })[fn](params);
      });
    }
    if (!API_URL) {
      return Promise.reject(makeError("This app isn't connected to its server yet. Set the Apps Script web app URL in config.js (see README).", { code: 'NOT_CONFIGURED' }));
    }
    var ctrl = global.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 60000) : null;
    return fetch(API_URL, {
      method: 'POST',
      // text/plain keeps this a "simple" request: no CORS preflight, which
      // Apps Script cannot answer.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ fn: fn, params: params || {}, v: PROTOCOL_VERSION }),
      redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = JSON.parse(text); } catch (e) {}
        if (!body || typeof body !== 'object' || !('ok' in body)) {
          if (res.status === 429 || res.status >= 500) throw makeError('The school server is busy. Please try again in a moment.', { offline: true, kind: 'unavailable', name: 'OfflineError' });
          var title = (/<title>([^<]*)<\/title>/i.exec(text) || [])[1];
          throw makeError('The server sent an unexpected reply' + (title ? ' (' + title.trim() + ')' : '') +
            '. Check that the Apps Script deployment includes Api.gs and is set to "Anyone" (see README).', { code: 'BAD_RESPONSE', transient: true });
        }
        if (!body.ok) {
          var msg = body.error || 'The server could not complete the request.';
          throw makeError(msg, { code: body.code || 'SERVER', transient: body.code === 'BUSY' || (body.code !== 'UNKNOWN_FUNCTION' && TRANSIENT_RE.test(msg)) });
        }
        return body.result === undefined ? null : body.result;
      });
    }, function (err) {
      if (err && err.name === 'AbortError') throw makeError('The server took too long to answer.', { offline: true, kind: 'timeout', name: 'OfflineError' });
      throw makeError(OFFLINE_MSG._default, { offline: true, kind: 'network', name: 'OfflineError' });
    }).finally(function () { if (timer) clearTimeout(timer); });
  }

  /* --------------------------------------------------------- connectivity */
  var state = { network: global.navigator && navigator.onLine === false ? 'offline' : 'unknown', syncing: false, pending: 0, failed: 0, attention: 0,
                lastSync: null, stale: null, persistent: true };
  function setState(patch) {
    var changed = false;
    Object.keys(patch).forEach(function (k) { if (state[k] !== patch[k]) { state[k] = patch[k]; changed = true; } });
    if (changed) emit('status', clone(state));
  }
  function markOnline() {
    var was = state.network;
    setState({ network: 'online', stale: null });
    if (was !== 'online') { emit('reconnected', was); scheduleFlush(300); }
    stopRetryLoop();
  }
  // A failed call: tell "no internet" apart from "internet fine, but the
  // school server can't be reached" (wrong URL, deployment not public…).
  // Resolves once the state is known, so callers can word their message.
  function markUnreachable(kind) {
    if (global.navigator && navigator.onLine === false) { setState({ network: 'offline' }); startRetryLoop(); return Promise.resolve('offline'); }
    if (kind === 'unavailable' || kind === 'timeout') { setState({ network: 'unreachable' }); startRetryLoop(); return Promise.resolve('unreachable'); }
    return fetch('manifest.webmanifest?__probe=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? 'unreachable' : 'offline'; }, function () { return 'offline'; })
      .then(function (net) { setState({ network: net }); startRetryLoop(); return net; });
  }
  var retryTimer = null, retryDelay = 15000;
  function startRetryLoop() {
    if (retryTimer) return;
    var tick = function () {
      retryTimer = setTimeout(function () {
        retryTimer = null;
        ping().then(function (ok) { if (!ok) { retryDelay = Math.min(retryDelay * 1.6, 120000); tick(); } });
      }, retryDelay);
    };
    tick();
  }
  function stopRetryLoop() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } retryDelay = 15000; }
  function ping() {
    if (global.navigator && navigator.onLine === false) { setState({ network: 'offline' }); return Promise.resolve(false); }
    return remote('apiPing', {}, 12000).then(function () { markOnline(); return true; }, function (e) {
      if (e && e.offline) { markUnreachable(e.kind); return false; }
      // Reached the server but it answered with an error → it is up.
      markOnline(); return true;
    });
  }
  if (global.addEventListener) {
    global.addEventListener('online', function () { ping(); });
    global.addEventListener('offline', function () { setState({ network: 'offline' }); startRetryLoop(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (state.network !== 'online') ping(); else if (state.pending) scheduleFlush(500);
    });
  }

  /* ----------------------------------------------------------- read cache */
  function cacheKey(scope, fn, params) { return scope + '|' + fn + '|' + stable(withoutToken(params)); }
  function cachePut(fn, params, data) {
    var scope = scopeFor(fn);
    if (!scope || NO_CACHE[fn] || data === undefined) return Promise.resolve();
    var entry = { key: cacheKey(scope, fn, params), user: scope, fn: fn, params: withoutToken(params), data: data, savedAt: Date.now() };
    if (++putsSincePurge >= 150) { putsSincePurge = 0; purgeOldCache(); }
    return ready.then(function () { return store.put('cache', entry); }).catch(function (e) { console.warn('[ISSApi] cache write failed', e); });
  }
  function cacheGet(fn, params) {
    var scope = scopeFor(fn);
    if (!scope) return Promise.resolve(null);
    return ready.then(function () { return store.get('cache', cacheKey(scope, fn, params)); }).catch(function () { return null; });
  }
  // Answers that can be worked out from another saved answer when the exact
  // one was never saved (e.g. one class's canteen register from "All").
  var DERIVE = {
    getCanteenRegister: function (params) {
      if (!params.classCode || params.classCode === 'All') return Promise.resolve(null);
      return cacheGet('getCanteenRegister', { date: params.date, classCode: 'All' }).then(function (e) {
        if (!e || !e.data || !e.data.rows) return null;
        var d = clone(e.data);
        d.rows = d.rows.filter(function (r) { return r.cls === params.classCode; });
        d.anySaved = d.rows.some(function (r) { return r.present; });
        return { data: d, savedAt: e.savedAt };
      });
    },
    // Not saved on this device: what the server holds for that date is UNKNOWN. The marker tells
    // the attendance screen to send only the students that are changed, so absences already
    // recorded on the server for that day are never overwritten with "Present".
    getAttendanceForDate: function () { return Promise.resolve({ data: { __unknown: true }, savedAt: null, assumed: true }); },
    // One student's canteen account from the saved list of every balance, so a payment can be
    // taken offline for any student, not only the ones whose account was opened online.
    getCanteenStudentAccount: function (params) {
      return cacheGet('getCanteenBalances', { classCode: 'All' }).then(function (e) {
        var st = e && e.data && (e.data.students || []).filter(function (x) { return String(x.studentID) === String(params.sid); })[0];
        if (!st) return null;
        var set = e.data.settings || {};
        return { savedAt: e.savedAt, data: { success: true, derived: true, student: { studentID: st.studentID, name: st.name, cls: st.cls },
          rate: st.rate, balance: st.balance, status: st.status, days: st.days, extra: st.extra,
          settings: { allowCredit: set.allowCredit, creditLimit: set.creditLimit }, transactions: [] } };
      });
    },
    getCanteenBalances: function (params) {
      if (!params.classCode || params.classCode === 'All') return Promise.resolve(null);
      return cacheGet('getCanteenBalances', { classCode: 'All' }).then(function (e) {
        if (!e || !e.data) return null;
        var d = clone(e.data); d.students = (d.students || []).filter(function (x) { return x.cls === params.classCode; });
        return { data: d, savedAt: e.savedAt };
      });
    },
    getClassFeeOverview: function (params) {
      return cacheGet('getAllFeeOverview', {}).then(function (e) {
        var g = e && Array.isArray(e.data) && e.data.filter(function (x) { return x.className === params.classCode; })[0];
        return e ? { data: g ? g.students : [], savedAt: e.savedAt } : null;
      });
    },
    // A student's fee breakdown (fee types in the payment form, what is owed per item) from the
    // bundle saved for every student. If the fee overview was saved more recently (e.g. after a
    // payment made online), its totals win and the difference is spread over the items the same
    // way the server does it: arrears first, then the fee items in order.
    getStudentFeeSummary: function (params) {
      var sid = String(params.sid);
      return Promise.all([cacheGet('getFeeSummariesOffline', {}), cacheGet('getAllFeeOverview', {})]).then(function (r) {
        var b = currentBundle(r[0]) ? r[0] : null, ov = r[1], st = b && b.data.students && b.data.students[sid];
        if (!st) return null;
        var d = clone(st), savedAt = b.savedAt;
        d.success = true; d.derived = true; d.payments = [];
        var row = null;
        if (ov && Array.isArray(ov.data) && ov.savedAt > b.savedAt) {
          ov.data.forEach(function (g) { (g.students || []).forEach(function (x) { if (String(x.studentID) === sid) row = x; }); });
        }
        if (row) {
          var diff = round2(row.totalPaid - d.totalPaid);
          if (Math.abs(diff) > 0.004) { allocate(d.breakdown, diff); d.totalPaid = round2(row.totalPaid); d.totalBalance = round2(row.balance); d.paymentStatus = row.paymentStatus; }
          savedAt = ov.savedAt;
        }
        return { data: d, savedAt: savedAt };
      });
    },
    getStudentPaymentHistory: function (params) {
      return cacheGet('getAllStudents', {}).then(function (e) {
        var st = e && (e.data || []).filter(function (x) { return String(x.StudentID) === String(params.sid); })[0];
        return st ? { savedAt: e.savedAt, data: { success: true, derived: true, studentName: st.FullName, studentID: st.StudentID, class: st.Class, payments: [] } } : null;
      });
    },
    getStudentResults: function (params) {
      return cacheGet('getResultsOffline', {}).then(function (e) {
        if (!currentBundle(e) || !e.data.results) return null;
        var w = e.data.weights || { classWeight: 30, examWeight: 70 }, m = e.data.results[String(params.sid)] || {};
        return { savedAt: e.savedAt, data: Object.keys(m).map(function (sub) {
          var v = m[sub];
          return { subject: sub, rawClass: v[0], rawExam: v[1], classScore: Math.round(v[0] * w.classWeight / 10) / 10,
                   examScore: Math.round(v[1] * w.examWeight / 10) / 10, total: v[2], grade: v[3] };
        }) };
      });
    },
    getStudentConduct: function (params) {
      return cacheGet('getResultsOffline', {}).then(function (e) {
        if (!currentBundle(e) || !e.data.conduct) return null;
        return { savedAt: e.savedAt, data: { success: true, conduct: e.data.conduct[String(params.sid)] || null } };
      });
    },
    getStudentById: function (params) {
      return cacheGet('getAllStudents', {}).then(function (e) {
        var st = e && (e.data || []).filter(function (x) { return String(x.StudentID) === String(params.sid); })[0];
        return st ? { data: st, savedAt: e.savedAt } : null;
      });
    },
    searchStudents: function (params) {
      return cacheGet('getAllStudents', {}).then(function (e) {
        if (!e) return null;
        var t = String(params.term || '').toLowerCase(), cf = params.classFilter;
        var list = (e.data || []).filter(function (x) {
          if (cf && cf !== 'All' && x.Class !== cf) return false;
          return !t || String(x.FullName || '').toLowerCase().indexOf(t) >= 0 || String(x.StudentID || '').toLowerCase().indexOf(t) >= 0 ||
                 String(x.ParentName || '').toLowerCase().indexOf(t) >= 0;
        });
        return { data: list, savedAt: e.savedAt };
      });
    },
    getAllStudents: function (params) {
      if (!params.classFilter || params.classFilter === 'All') return Promise.resolve(null);
      return cacheGet('getAllStudents', {}).then(function (e) {
        return e ? { data: (e.data || []).filter(function (s) { return s.Class === params.classFilter; }), savedAt: e.savedAt } : null;
      });
    }
  };
  function savedCopy(fn, params) {
    return cacheGet(fn, params).then(function (e) {
      if (e) return e;
      return DERIVE[fn] ? DERIVE[fn](withoutToken(params)) : null;
    }).catch(function () { return null; });
  }
  function fromCache(fn, params, cause) {
    return savedCopy(fn, params).then(function (e) {
      if (!e) {
        throw makeError(cause && cause.kind === 'unreachable'
          ? "The school server can't be reached, and this screen hasn't been saved on this device yet."
          : "You're offline, and this screen hasn't been opened on this device while online yet, so there is no saved copy.",
          { offline: true, kind: 'nocache', name: 'OfflineError' });
      }
      if (e.savedAt) setState({ stale: { savedAt: e.savedAt, fn: fn } });
      return overlay(fn, params, clone(e.data));
    });
  }
  // Saved screens are removed after CACHE_DAYS, and the store is also capped
  // (oldest first) so a large school — one saved answer per student and screen —
  // can never fill the device.
  var MAX_CACHE_ENTRIES = Math.max(100, Number(CFG.maxSavedScreens) || 600);
  function purgeOldCache() {
    var limit = Date.now() - CACHE_DAYS * 86400000;
    return ready.then(function () { return store.delWhere('cache', function (v) { return !v.savedAt || v.savedAt < limit || !!NO_CACHE[v.fn]; }); })
      .then(function () { return store.all('cache'); })
      .then(function (all) {
        if (!all || all.length <= MAX_CACHE_ENTRIES) return;
        var drop = {};
        all.sort(function (a, b) { return (a.savedAt || 0) - (b.savedAt || 0); })
           .slice(0, all.length - MAX_CACHE_ENTRIES).forEach(function (e) { drop[e.key] = 1; });
        return store.delWhere('cache', function (v) { return !!drop[v.key]; });
      }).catch(function () {});
  }
  var putsSincePurge = 0;
  function clearUserCache(email) {
    return ready.then(function () { return store.delWhere('cache', function (v) { return v.user === email; }); })
      // the "last fetched" marks too (incl. the 30-minute bundles), so signing in again
      // fetches everything fresh instead of waiting with an empty device
      .then(function () { var p = 'prefetch:' + email; return store.delWhere('meta', function (v) { return v.key === p || String(v.key).indexOf(p + ':') === 0; }); })
      .catch(function () {});
  }
  function clearAllCache() {
    return ready.then(function () { return store.delWhere('cache', function () { return true; }); }).catch(function () {});
  }

  /* -------------------------------------------------------------- overlay */
  // Changes waiting in the outbox are shown on the screens they affect, so
  // a teacher who saved attendance offline sees it when reopening the day.
  function pendingFor(fn) {
    if (!session) return [];
    return outboxMem.filter(function (i) { return i.user === session.email && i.status === 'pending' && i.fn === fn; })
      .sort(function (a, b) { return a.createdAt - b.createdAt; });
  }
  // Payments waiting in the outbox, per student: { sid: [{ amount, date, … }] }.
  function pendingFees() {
    var m = {};
    pendingFor('recordFeePayment').forEach(function (i) {
      var p = i.params, sid = String(p.studentID || ''), amt = round2(p.amountPaid);
      if (!sid || !(amt > 0)) return;
      (m[sid] = m[sid] || []).push({ amount: amt, date: p.paymentDate || '', feeType: p.feeType || 'General Payment', method: p.paymentMethod || 'Cash' });
    });
    return m;
  }
  function pendingCanteen() {
    var m = {};
    pendingFor('recordCanteenPayment').forEach(function (i) {
      var p = i.params, sid = String(p.studentID || '');
      if (!sid) return;
      (m[sid] = m[sid] || []).push({ debt: p.mode === 'debt', amount: round2(p.amount), date: p.date || '', method: p.method || 'Cash' });
    });
    return m;
  }
  // Spreads an amount paid over a fee breakdown in its order (arrears first, then the items),
  // as the server does; anything beyond what is owed stays on the last item as credit.
  function allocate(breakdown, amount) {
    if (!Array.isArray(breakdown) || !breakdown.length) return;
    var left = round2(amount);
    if (left < 0) {                                       // a reversal: take back from the last items first
      for (var j = breakdown.length - 1; j >= 0 && left < -0.004; j--) {
        var c0 = breakdown[j], take = Math.min(c0.paid || 0, -left);
        c0.paid = round2((c0.paid || 0) - take); c0.balance = round2((c0.expected || 0) - c0.paid); left = round2(left + take);
      }
      return;
    }
    breakdown.forEach(function (c, i) {
      var room = Math.max(0, round2((c.expected || 0) - (c.paid || 0))), put = Math.min(room, left);
      if (i === breakdown.length - 1) put = left;
      c.paid = round2((c.paid || 0) + put); c.balance = round2(Math.max(0, (c.expected || 0) - c.paid));
      left = round2(left - put);
    });
  }
  function sumPending(list) { return round2((list || []).reduce(function (t, x) { return t + (x.amount || 0); }, 0)); }
  // Same rules as the server (canteenStatus_): owes / prepaid days / clear.
  function canteenStatus(bal, rate) {
    if (bal < -0.004) return { status: 'Owes', days: rate > 0 ? Math.ceil(-bal / rate - 0.0001) : 0, extra: 0 };
    if (bal > 0.004) { var d = rate > 0 ? Math.floor(bal / rate + 0.0001) : 0; return { status: 'Prepaid', days: d, extra: round2(Math.max(0, bal - d * rate)) }; }
    return { status: 'Clear', days: 0, extra: 0 };
  }
  function applyCanteen(bal, list) {
    (list || []).forEach(function (x) { bal = round2(bal + (x.debt ? Math.max(0, -bal) : x.amount)); });
    return bal;
  }
  function feeRowStatus(row, paidKey, balKey, dueKey) {
    return (row[balKey] <= 0.004 || (dueKey && row[dueKey] <= 0)) ? 'Full' : (row[paidKey] > 0 ? 'Partial' : 'Not Paid');
  }
  var OVERLAY = {
    getAllFeeOverview: function (r) {
      var m = pendingFees(); if (!Array.isArray(r) || !Object.keys(m).length) return r;
      r.forEach(function (g) { (g.students || []).forEach(function (st) {
        var add = sumPending(m[st.studentID]); if (!add) return;
        st.totalPaid = round2(st.totalPaid + add); st.balance = round2(st.balance - add);
        st.paymentStatus = feeRowStatus(st, 'totalPaid', 'balance', 'totalDue'); st.pendingSync = add;
      }); });
      return r;
    },
    getClassFeeOverview: function (r) {
      var m = pendingFees(); if (!Array.isArray(r) || !Object.keys(m).length) return r;
      r.forEach(function (st) {
        var add = sumPending(m[st.studentID]); if (!add) return;
        st.totalPaid = round2(st.totalPaid + add); st.balance = round2(st.balance - add);
        st.paymentStatus = feeRowStatus(st, 'totalPaid', 'balance', 'totalDue'); st.pendingSync = add;
      });
      return r;
    },
    getStudentFeeSummary: function (r, p) {
      var list = pendingFees()[String(p.sid)]; if (!r || !r.success || !list) return r;
      var add = sumPending(list);
      r.totalPaid = round2(r.totalPaid + add); r.totalBalance = round2(r.totalBalance - add);
      r.paymentStatus = feeRowStatus(r, 'totalPaid', 'totalBalance', 'totalDue'); r.pendingSync = add;
      allocate(r.breakdown, add);
      r.payments = list.map(function (x) { return { transactionID: null, date: x.date, component: x.feeType, amount: x.amount, receipt: 'waiting to send', method: x.method, reversed: false, pending: true }; })
        .concat(r.payments || []);
      return r;
    },
    getStudentPaymentHistory: function (r, p) {
      var list = pendingFees()[String(p.sid)]; if (!r || !r.success || !list) return r;
      r.payments = list.map(function (x) { return { date: x.date, term: '', academicYear: '', feeType: x.feeType, amount: x.amount, method: x.method,
        receipt: 'waiting to send', transactionID: null, reversed: false, pending: true }; }).concat(r.payments || []);
      return r;
    },
    getCanteenBalances: function (r) {
      var m = pendingCanteen(); if (!r || !Array.isArray(r.students) || !Object.keys(m).length) return r;
      r.students.forEach(function (st) {
        if (!m[st.studentID]) return;
        st.balance = applyCanteen(st.balance, m[st.studentID]);
        var c = canteenStatus(st.balance, st.rate); st.status = c.status; st.days = c.days; st.extra = c.extra; st.pendingSync = true;
      });
      return r;
    },
    getCanteenStudentAccount: function (r, p) {
      var list = pendingCanteen()[String(p.sid)]; if (!r || !r.success || !list) return r;
      var before = r.balance;
      r.balance = applyCanteen(r.balance, list);
      var c = canteenStatus(r.balance, r.rate); r.status = c.status; r.days = c.days; r.extra = c.extra; r.pendingSync = round2(r.balance - before);
      r.transactions = list.map(function (x) { return { txId: null, date: x.date, type: 'PAYMENT', days: 0, amount: x.debt ? 0 : x.amount, method: x.method,
        receipt: '', notes: x.debt ? 'Full debt — waiting to send' : 'Waiting to send', pending: true }; }).concat(r.transactions || []);
      return r;
    },
    getAttendanceForDate: function (r, p) {
      r = r || {};
      pendingFor('markAttendanceBatch').forEach(function (i) {
        if (i.params.date !== p.date) return;
        (i.params.records || []).forEach(function (x) { r[x.studentID] = x.status; });
      });
      return r;
    },
    getCanteenRegister: function (r, p) {
      if (!r || !Array.isArray(r.rows)) return r;
      var pay = pendingCanteen();
      if (Object.keys(pay).length) r.rows.forEach(function (row) { if (pay[row.studentID]) row.base = applyCanteen(row.base, pay[row.studentID]); });
      var m = {};
      pendingFor('saveCanteenRegister').forEach(function (i) {
        if (i.params.date !== p.date) return;
        (i.params.entries || []).forEach(function (e) { m[e.studentID] = e; });
      });
      if (!Object.keys(m).length) return r;
      r.rows.forEach(function (row) { var e = m[row.studentID]; if (e) { row.present = !!e.present; row.credit = !!e.credit; } });
      r.anySaved = true; r.pendingSync = true;
      return r;
    },
    getStudentResults: function (r, p) {
      var rows = Array.isArray(r) ? r : [];
      pendingFor('recordSubjectScoreBatch').forEach(function (i) {
        if (String(i.params.studentID) !== String(p.sid)) return;
        (i.params.scores || []).forEach(function (sc) {
          var row = rows.filter(function (x) { return x.subject === sc.subject; })[0];
          if (!row) { row = { subject: sc.subject }; rows.push(row); }
          row.rawClass = sc.classScore; row.rawExam = sc.examScore; row.total = 'not yet synced';
        });
      });
      return rows;
    },
    getStudentConduct: function (r, p) {
      var last = pendingFor('saveStudentConduct').filter(function (i) { return String(i.params.sid) === String(p.sid); }).pop();
      return last ? { success: true, conduct: last.params.conduct, pendingSync: true } : r;
    }
  };
  function overlay(fn, params, data) {
    try { return OVERLAY[fn] ? OVERLAY[fn](data, withoutToken(params)) : data; } catch (e) { console.warn(e); return data; }
  }

  /* --------------------------------------------------------------- outbox */
  var outboxMem = [];
  var channel = global.BroadcastChannel ? new BroadcastChannel('iss-sync' + NS) : null;
  if (channel) channel.onmessage = function (ev) { if (ev.data === 'outbox-changed') loadOutbox(); };
  function loadOutbox() {
    return ready.then(function () { return store.all('outbox'); }).then(function (all) {
      outboxMem = (all || []).sort(function (a, b) { return a.createdAt - b.createdAt; });
      recount();
      return outboxMem;
    }).catch(function () { return outboxMem; });
  }
  function recount() {
    var mine = session ? outboxMem.filter(function (i) { return i.user === session.email; }) : [];
    setState({
      pending: mine.filter(function (i) { return i.status === 'pending'; }).length,
      failed: mine.filter(function (i) { return i.status === 'failed'; }).length,
      attention: mine.filter(function (i) { return i.status === 'attention'; }).length
    });
  }
  function saveItem(item) {
    return store.put('outbox', item).then(function () {
      var i = outboxMem.findIndex(function (x) { return x.id === item.id; });
      if (i >= 0) outboxMem[i] = item; else outboxMem.push(item);
      recount(); if (channel) channel.postMessage('outbox-changed');
    });
  }
  function removeItem(id) {
    return store.del('outbox', id).then(function () {
      outboxMem = outboxMem.filter(function (x) { return x.id !== id; });
      recount(); if (channel) channel.postMessage('outbox-changed');
    });
  }
  function enqueue(fn, params) {
    if (!session) return Promise.reject(offlineError(fn));
    var rule = QUEUE[fn];
    // Only an entry saved OFFLINE carries the period it was made in; online, the server uses its own.
    if (fn !== 'recordFeePayment') stampPeriod(params);
    var clean = withoutToken(params);
    var item = { id: uid(), user: session.email, fn: fn, params: clean, label: rule.label(clean), createdAt: Date.now(),
                 status: 'pending', attempts: 0, lastError: '', lastTriedAt: null };
    return ready.then(function () { return saveItem(item); }).then(function () {
      registerBackgroundSync();
      emit('queued', item);
      var res = { success: true, queued: true, offline: true, outboxId: item.id, message: QUEUED_MSG };
      if (rule.result) Object.assign(res, rule.result(clean));
      if (!store.persistent) res.message += ' (This browser is not letting the app save data permanently — keep this tab open until it is sent.)';
      return res;
    });
  }
  function registerBackgroundSync() {
    try {
      if (global.navigator && navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) { if (reg.sync) return reg.sync.register('iss-outbox' + NS); }).catch(function () {});
      }
    } catch (e) {}
  }
  function withSendLock(work) {
    if (global.navigator && navigator.locks && navigator.locks.request) {
      return navigator.locks.request('iss-outbox' + NS, { ifAvailable: true }, function (lock) { return lock ? work() : null; });
    }
    return work();
  }
  var flushing = null, flushTimer = null;
  function scheduleFlush(ms) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(function () { flushTimer = null; flush(); }, ms || 0);
  }
  function flush() {
    if (flushing) return flushing;
    if (!session || !session.token) return Promise.resolve({ sent: 0, failed: 0, remaining: state.pending });
    flushing = withSendLock(sendAll).then(function (r) { return r || { sent: 0, failed: 0, remaining: state.pending, busy: true }; })
      .catch(function (e) { console.warn('[ISSApi] sync failed', e); return { sent: 0, failed: 0, remaining: state.pending, error: e.message }; })
      .finally(function () { flushing = null; setState({ syncing: false }); });
    return flushing;
  }
  function sendAll() {
    return loadOutbox().then(function () {
      var me = session && session.email, token = session && session.token;
      var items = outboxMem.filter(function (i) { return i.user === me && i.status === 'pending'; });
      var summary = { sent: 0, failed: 0, attention: 0, remaining: 0, results: [] };
      if (!items.length) return summary;
      setState({ syncing: true });
      var idx = 0;
      function next() {
        if (idx >= items.length || !session || session.email !== me) return finish();
        var item = items[idx++];
        item.attempts = (item.attempts || 0) + 1; item.lastTriedAt = Date.now();
        var params = Object.assign({}, item.params, { token: token });
        return remote(item.fn, params, timeoutFor(item.fn)).then(function (result) {
          markOnline();
          if (result && result.success === false) {
            item.status = 'failed'; item.lastError = result.message || 'The server did not accept this change.';
            summary.failed++;
            return saveItem(item).then(next);
          }
          var blocked = result && Array.isArray(result.blocked) ? result.blocked : [];
          if (blocked.length) {
            item.status = 'attention';
            item.lastError = (result.message || 'Saved with warnings.') + ' — ' + blocked.map(function (b) { return b.name + ': ' + b.reason; }).join('; ');
            summary.attention++;
            return saveItem(item).then(function () { return remember(item, result); }).then(next);
          }
          summary.sent++; summary.results.push({ label: item.label, result: result }); lastWriteAt = Date.now();
          patchBundles(item.fn, item.params, result);
          return removeItem(item.id).then(function () { return remember(item, result); }).then(next);
        }, function (err) {
          if (err && err.offline) {                             // connection lost: keep it, stop for now
            item.lastError = err.message; markUnreachable(err.kind);
            return saveItem(item).then(finish);
          }
          if (err && err.transient) {                           // server busy / hiccup: keep it, retry in a minute
            item.lastError = 'Server busy — will retry automatically. (' + err.message + ')';
            return saveItem(item).then(finish);
          }
          if (/Session expired|Not authenticated/i.test(err && err.message)) {
            item.lastError = 'Waiting for you to sign in again.';
            return saveItem(item).then(function () { emit('auth-required'); return finish(); });
          }
          item.status = 'failed'; item.lastError = (err && err.message) || 'The server did not accept this change.';
          summary.failed++;
          return saveItem(item).then(next);
        });
      }
      function finish() {
        summary.remaining = outboxMem.filter(function (i) { return i.user === me && i.status === 'pending'; }).length;
        if (summary.sent || summary.attention) {
          state.lastSync = Date.now();
          store.put('meta', { key: 'lastSync:' + me, value: state.lastSync }).catch(function () {});
        }
        emit('synced', summary);
        return summary;
      }
      return next();
    });
  }
  function remember(item, result) {
    var key = 'history:' + item.user;
    return store.get('meta', key).then(function (row) {
      var list = (row && row.value) || [];
      list.unshift({ label: item.label, fn: item.fn, at: Date.now(), message: (result && result.message) || 'Sent',
                     ref: result && (result.receiptNumber || result.voucherNumber) || '' });
      return store.put('meta', { key: key, value: list.slice(0, 40) });
    }).catch(function () {});
  }

  /* ------------------------------------------------------------- the call */
  function call(fn, params) {
    params = params || {};
    var rule = QUEUE[fn];
    if (rule && rule.idem && !params.idempotencyKey) params.idempotencyKey = 'idem_' + uid();
    if (rule && rule.stamp) rule.stamp(params);
    var read = isRead(fn);
    var knownOffline = global.navigator && navigator.onLine === false;

    function onNetworkFailure(err) {
      var probing = markUnreachable(err.kind);
      if (read && !NO_CACHE[fn]) return fromCache(fn, params, { kind: state.network });
      if (rule) return enqueue(fn, params);
      if (err.kind === 'timeout' && !read) {
        throw makeError('The server took too long to answer. The change may still have been saved — please check before trying again.', { offline: true, kind: 'timeout' });
      }
      // Internet works but the school server gave no usable answer: say so,
      // instead of "You're offline", so the real cause gets looked at.
      return probing.then(function (net) {
        if (net === 'unreachable') throw makeError(UNREACHABLE_MSG, { offline: true, kind: 'unreachable', name: 'OfflineError' });
        throw offlineError(fn, err.kind);
      });
    }

    if (knownOffline) return ready.then(function () { return onNetworkFailure({ kind: 'network' }); });

    function onLive(result) {
      if (fn !== 'logoutUser') markOnline();
      if (fn === 'getSchoolConfig') notePeriod(result);
      if (read) cachePut(fn, params, result);
      else if (result && result.success !== false) { lastWriteAt = Date.now(); patchBundles(fn, params, result); }
      return result;
    }
    // Older changes waiting in the outbox go first, so a newer change made
    // online can never be overwritten by an older one sent later.
    var before = (!read && !NO_FLUSH_FIRST[fn] && state.pending > 0) ? flush() : Promise.resolve();
    return before.then(function () {
      var live = remote(fn, params, timeoutFor(fn));
      if (!read || NO_CACHE[fn] || !SLOW_MS || !scopeFor(fn) || Date.now() - lastWriteAt < FRESH_AFTER_WRITE_MS) {
        return live.then(onLive).then(function (r) { return read ? overlay(fn, params, clone(r)) : r; });
      }
      // Slow connection: after SLOW_MS show the saved copy (if there is one); the live answer
      // keeps loading and replaces the saved copy for next time.
      return new Promise(function (resolve, reject) {
        var settled = false, timer = setTimeout(function () {
          timer = null;
          savedCopy(fn, params).then(function (e) {
            if (settled || !e) return;
            settled = true;
            if (e.savedAt) setState({ stale: { savedAt: e.savedAt, fn: fn, slow: true } });
            emit('slow', { fn: fn, savedAt: e.savedAt });
            resolve(overlay(fn, params, clone(e.data)));
          });
        }, SLOW_MS);
        live.then(function (r) {
          onLive(r);
          if (timer) clearTimeout(timer);
          if (!settled) { settled = true; resolve(overlay(fn, params, clone(r))); }
        }, function (err) {
          if (timer) clearTimeout(timer);
          if (settled) { if (err && err.offline) markUnreachable(err.kind); return; }
          settled = true; reject(err);
        });
      });
    }).then(null, function (err) {
      if (err && err.offline) return onNetworkFailure(err);
      // Server busy: reads fall back to the saved copy, everyday writes wait in the outbox.
      if (err && err.transient && read && !NO_CACHE[fn]) return fromCache(fn, params, { kind: 'unreachable' }).catch(function () { throw err; });
      if (err && err.transient && rule) return enqueue(fn, params);
      throw err;
    });
  }

  // The offline bundles (every student's scores / fee breakdown) are refreshed only every
  // 30 minutes, so a change saved online is copied into them straight away: going offline
  // right after saving still shows what was saved.
  function patchBundles(fn, params, result) {
    var p = withoutToken(params), sid = String(p.studentID || p.sid || '');
    if (!sid) return;
    var edit = function (bundleFn, change) {
      cacheGet(bundleFn, {}).then(function (e) {
        if (!e || !e.data) return;
        var d = clone(e.data);
        if (change(d) !== false) return store.put('cache', Object.assign({}, e, { data: d }));
      }).catch(function () {});
    };
    if (fn === 'recordSubjectScoreBatch' && Array.isArray(p.scores)) edit('getResultsOffline', function (d) {
      var m = (d.results = d.results || {})[sid] = d.results[sid] || {}, w = d.weights || { classWeight: 30, examWeight: 70 };
      (p.scores || []).forEach(function (sc) {
        var c = parseFloat(sc.classScore), x = parseFloat(sc.examScore);
        if (isNaN(c) || isNaN(x)) return;
        var tot = Math.round((Math.round(c * w.classWeight / 10) / 10 + Math.round(x * w.examWeight / 10) / 10) * 10) / 10;
        m[sc.subject] = [c, x, tot, (m[sc.subject] || [])[3] || null];
      });
    });
    if (fn === 'saveStudentConduct' && p.conduct) edit('getResultsOffline', function (d) { (d.conduct = d.conduct || {})[sid] = p.conduct; });
    if (fn === 'recordFeePayment' && result && !result.duplicate) edit('getFeeSummariesOffline', function (d) {
      var st = d.students && d.students[sid], amt = round2(p.amountPaid);
      if (!st || !(amt > 0)) return false;
      st.totalPaid = round2(st.totalPaid + amt); st.totalBalance = round2(st.totalBalance - amt);
      st.paymentStatus = feeRowStatus(st, 'totalPaid', 'totalBalance', 'totalDue');
      allocate(st.breakdown, amt);
    });
    if (fn === 'writeOffFees' && result && result.success && !result.duplicate) {
      var woAmt = round2(p.amount), woItem = String(p.component || '').toLowerCase();
      edit('getFeeSummariesOffline', function (d) {
        var st = d.students && d.students[sid];
        if (!st || !(woAmt > 0)) return false;
        st.totalBalance = round2(st.totalBalance - woAmt); st.totalDue = round2(st.totalDue - woAmt);
        st.totalWrittenOff = round2((st.totalWrittenOff || 0) + woAmt);
        st.paymentStatus = feeRowStatus(st, 'totalPaid', 'totalBalance', 'totalDue');
        var left = woAmt, list = (st.breakdown || []).slice();
        var hit = woItem ? list.filter(function (b) { return String(b.component).toLowerCase() === woItem; }) : list.slice().reverse();
        hit.forEach(function (b) {
          var t = Math.min(left, Math.max(0, b.balance || 0)); if (!(t > 0)) return;
          b.expected = round2(b.expected - t); b.balance = round2(b.balance - t); b.writtenOff = round2((b.writtenOff || 0) + t); left = round2(left - t);
        });
      });
      edit('getAllFeeOverview', function (d) {
        var hit = false;
        (Array.isArray(d) ? d : []).forEach(function (g) { (g.students || []).forEach(function (x) {
          if (String(x.studentID) !== sid) return;
          x.balance = round2(x.balance - woAmt); x.totalDue = round2(x.totalDue - woAmt); x.writtenOff = round2((x.writtenOff || 0) + woAmt);
          x.paymentStatus = feeRowStatus(x, 'totalPaid', 'balance', 'totalDue'); hit = true;
        }); });
        if (!hit) return false;
      });
    }
    if (fn === 'recordFeePayment' && result && !result.duplicate) edit('getAllFeeOverview', function (d) {
      var amt = round2(p.amountPaid), hit = false;
      if (!Array.isArray(d) || !(amt > 0)) return false;
      d.forEach(function (g) { (g.students || []).forEach(function (x) {
        if (String(x.studentID) !== sid) return;
        x.totalPaid = round2(x.totalPaid + amt); x.balance = round2(x.balance - amt);
        x.paymentStatus = feeRowStatus(x, 'totalPaid', 'balance', 'totalDue'); hit = true;
      }); });
      if (!hit) return false;
    });
  }

  /* ------------------------------------------------------------- prefetch */
  // Keeps an up-to-date offline copy of the screens people use every day.
  function prefetch(list, force) {
    if (!session || state.network !== 'online' || !PREFETCH_MIN) return Promise.resolve(false);
    var conn = global.navigator && navigator.connection;
    if (conn && conn.saveData && !force) return Promise.resolve(false);
    // A tab nobody is looking at does not need fresh data: saves Apps Script quota (daily limits).
    if (!force && global.document && document.visibilityState === 'hidden') return Promise.resolve(false);
    var me = session.email, key = 'prefetch:' + me;
    return store.get('meta', key).then(function (row) {
      if (!force && row && Date.now() - row.value < PREFETCH_MIN * 60000) return false;
      return store.put('meta', { key: key, value: Date.now() }).then(function () {
        var i = 0;
        function step() {
          if (i >= list.length || !session || session.email !== me || state.network !== 'online') return true;
          var job = list[i++], every = job[2] && job[2].everyMinutes, jkey = key + ':' + job[0];
          var run = function () { return call(job[0], Object.assign({ token: session.token }, job[1] || {})); };
          if (!every || force) return run().then(step, step);
          // Heavy jobs (whole-school bundles) run less often than the rest.
          return store.get('meta', jkey).then(function (r) {
            if (r && Date.now() - r.value < every * 60000) return step();
            return run().then(function () { return store.put('meta', { key: jkey, value: Date.now() }); }).then(step, step);
          }, step);
        }
        return step();
      });
    }).catch(function () { return false; });
  }

  /* ----------------------------------------------------------- public API */
  var api = {
    call: call,
    on: on,
    flush: flush,
    ping: ping,
    prefetch: prefetch,
    status: function () { return clone(state); },
    isConfigured: function () { return hasGsr() || !!API_URL; },
    isQueueable: function (fn) { return !!QUEUE[fn]; },
    pendingCount: function () { return state.pending; },
    describeStudent: null,
    nsSuffix: NS,          // appended to every name this copy stores on the device
    setSession: function (s) {
      session = s && s.email && s.token ? { email: String(s.email).toLowerCase(), token: s.token } : null;
      recount();
      if (session) {
        store.get('meta', 'lastSync:' + session.email).then(function (r) { if (r) setState({ lastSync: r.value }); }).catch(function () {});
        if (state.pending) scheduleFlush(800);
      }
    },
    outbox: function () {
      return loadOutbox().then(function (all) { return session ? all.filter(function (i) { return i.user === session.email; }) : []; });
    },
    // Everything still waiting on this device, for every user and in every state
    // (waiting, failed, needs attention). Used before moving to a new address.
    deviceOutboxCount: function () { return loadOutbox().then(function (all) { return (all || []).length; }); },
    otherUsersPending: function () {
      return outboxMem.filter(function (i) { return (!session || i.user !== session.email) && i.status === 'pending'; }).length;
    },
    history: function () {
      if (!session) return Promise.resolve([]);
      return store.get('meta', 'history:' + session.email).then(function (r) { return (r && r.value) || []; }).catch(function () { return []; });
    },
    retry: function (id) {
      var it = outboxMem.filter(function (x) { return x.id === id; })[0];
      if (!it) return Promise.resolve();
      it.status = 'pending'; it.lastError = '';
      return saveItem(it).then(function () { return flush(); });
    },
    discard: function (id) { return removeItem(id); },
    exportOutbox: function () {
      return api.outbox().then(function (items) {
        return JSON.stringify({ exportedAt: new Date().toISOString(), user: session && session.email, app: 'iSmartSchool', items: items }, null, 2);
      });
    },
    clearUserCache: clearUserCache,
    clearAllCache: clearAllCache,
    storageInfo: function () {
      var est = global.navigator && navigator.storage && navigator.storage.estimate ? navigator.storage.estimate() : Promise.resolve(null);
      var per = global.navigator && navigator.storage && navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(false);
      return Promise.all([est, per, ready.then(function () { return store.all('cache'); }).catch(function () { return []; })]).then(function (r) {
        var mine = session ? r[2].filter(function (e) { return e.user === session.email; }) : [];
        var oldest = mine.reduce(function (m, e) { return Math.min(m, e.savedAt || Infinity); }, Infinity);
        return { usage: r[0] && r[0].usage, quota: r[0] && r[0].quota, persisted: !!r[1], savedScreens: mine.length,
                 oldest: isFinite(oldest) ? oldest : null, deviceStorage: store.persistent };
      });
    },
    requestPersistentStorage: function () {
      try { if (navigator.storage && navigator.storage.persist) return navigator.storage.persist(); } catch (e) {}
      return Promise.resolve(false);
    }
  };

  ready.then(function () { setState({ persistent: store.persistent }); loadOutbox(); purgeOldCache();
    // After every script on the page has run, so it can see which app.js is loaded.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', removeSharedLegacyData); else removeSharedLegacyData();
  });

  // Versions before per-school storage kept everything in one shared
  // database and one shared sign-in slot. Remove them so no school's data
  // lingers where another school's copy could read it. A database that
  // still holds unsent changes is kept (and reported) rather than lost.
  function removeSharedLegacyData() {
    if (!NS) return;
    // An older app.js (uploaded without the matching api.js) still keeps its
    // sign-in here: leave it alone rather than sign the user out on every load.
    if (global.App && App._SESSION_KEY === 'iss-session') { console.warn('[ISSApi] app.js is older than api.js — upload the matching app.js.'); return; }
    try { localStorage.removeItem('iss-session'); sessionStorage.removeItem('iss-session'); } catch (e) {}
    if (!global.indexedDB || !indexedDB.databases) return;
    indexedDB.databases().then(function (list) {
      if (!list.some(function (d) { return d.name === 'iss-offline'; })) return;
      var req = indexedDB.open('iss-offline');
      req.onsuccess = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('outbox')) { db.close(); indexedDB.deleteDatabase('iss-offline'); return; }
        var c = db.transaction('outbox', 'readonly').objectStore('outbox').count();
        c.onsuccess = function () {
          db.close();
          if (c.result === 0) indexedDB.deleteDatabase('iss-offline');
          else console.warn('[ISSApi] An older shared offline database still holds ' + c.result + ' unsent change(s); it was kept.');
        };
      };
    }).catch(function () {});
  }
  if (state.network === 'offline') startRetryLoop();

  // The service worker asks open pages to send the outbox (Background Sync).
  if (global.navigator && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      if (ev.data && ev.data.type === 'FLUSH_OUTBOX') { if (state.network === 'online') flush(); else ping(); }
    });
  }
  // Retry pending changes every minute while online (covers brief server hiccups).
  setInterval(function () { if (state.network === 'online' && state.pending && !flushing) flush(); }, 60000);

  global.ISSApi = api;
})(window);
