'use strict';
/**
 * データベースの一時的な失敗の扱いと、手動と自動の取り込みが重ならないことのテスト(DB・ネットワーク不要)。
 *   ロックの競合のやり直し / 仕上げ(結び付け)だけの失敗は注意つきの成功 / 接続できないときは次の回 /
 *   画面からの開始と自動取り込みの重なり / ログの理由と秘密の伏せ字 / 夜間フォーム探しの書き込み
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const R = require('../src/dbRetry');
const IM = require('../src/inboxImport');
const CLI = require('../cli/inbox-import');
const { carryFormsStep, linkStep } = require('../cli/warehouse-import');
const { makeWarehouseWriter } = require('../cli/find-forms');
const { importFile } = require('../src/sourceListings');
const { registerAdminWarehouse, parseImportSummary } = require('../src/adminWarehouse');
const { acquireLock, releaseLock } = require('../cli/import-send-results');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);
const dbErr = (errno, code) => Object.assign(new Error('x' + (errno || code)), errno ? { errno } : { code });

R.DEFAULTS.sleep = async () => {};
R.DEFAULTS.log = () => {};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retrytest-'));
const ROOT = path.join(__dirname, '..');

/** 本物の cli/warehouse-import.js を、偽のDBで動かす */
let seq = 0;
function runWarehouse(fake, args = [], header = '屋号,電話番号,CID,口コミ数', rows = ['店A,0791234567,111,5', '店B,0797654321,222,7'], extra = []) {
  const dir = fs.mkdtempSync(path.join(tmp, 'wh-'));
  fs.writeFileSync(path.join(dir, 'gmp_t.csv'), [header, ...rows].join('\n'));
  const stateFile = path.join(tmp, `state-${++seq}.json`);
  const r = spawnSync(process.execPath, ['-r', './test/fixtures/fake-mysql.js', 'cli/warehouse-import.js', ...(args.length ? args : ['--root', dir]), ...extra],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FAKE_FAIL: fake, FAKE_STATE: stateFile } });
  const lines = (r.stdout + r.stderr).split('\n').filter(Boolean);
  let state = null; try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* なし */ }
  return { code: r.status, lines, state, result: IM.parseResultLine(lines), judge: IM.judgeResult({ code: r.status, lines }) };
}

(async () => {
  // ---- やり直しの部品 ----
  {
    const waits = [];
    let n = 0;
    eq(await R.withRetry(async () => { if (++n < 3) throw dbErr(1213); return 'ok'; }, { sleep: async (ms) => waits.push(ms), random: () => 0.5 }), 'ok', '1213 が2回なら3回目で成功');
    eq(waits, [300, 500], '待ちはだんだん長く、ばらつきを足す');
    n = 0;
    eq(await R.withRetry(async () => { if (++n < 2) throw dbErr(1205); return n; }), 2, '1205 もやり直す');
    for (const e of [dbErr(1062), dbErr(1142), dbErr(1064), dbErr(null, 'ECONNREFUSED')]) {
      n = 0;
      await R.withRetry(async () => { n++; throw e; }).catch(() => {});
      eq(n, 1, '1213・1205 以外はやり直さない: ' + e.message);
    }
    n = 0;
    await R.withRetry(async () => { n++; throw dbErr(1213); }).catch(() => {});
    eq(n, 5, '続くときは5回でやめる');
    ok(['ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR'].every((c) => R.isTransient(dbErr(null, c))) && R.isTransient(dbErr(1053)), '接続の失敗は一時的');
    ok(R.isTransient(new Error('x', { cause: dbErr(null, 'ECONNREFUSED') })), '包んだエラーの原因も見る');
    ok(![dbErr(1213), dbErr(1045), dbErr(1064), new Error('ヘッダに「屋号」列がありません')].some(R.isTransient), '権限・文法・中身の誤りは一時的ではない');
  }

  // ---- 本物の取り込み(偽のDB) ----
  {
    const clean = runWarehouse('');
    eq([clean.code, clean.judge.ok, clean.state.shops.length, clean.state.history, clean.result.inserted, clean.result.warning], [0, true, 2, 2, 2, ''], '失敗なし');
    const d = runWarehouse('upsert:1213:2,history:1205:1,link:1213:2,run:1213:1');
    eq([d.code, d.judge.ok, d.result.inserted, d.result.warning], [0, true, 2, ''], 'デッドロックが1〜2回なら成功');
    eq([d.state.shops.length, d.state.history, d.state.tries.upsert, d.state.tries.history, d.state.tries.link], [2, 2, 3, 2, 3], 'やり直しても履歴・新規は二重にならない');
    const l = runWarehouse('link:1213:99');
    eq([l.code, l.judge.ok, l.state.tries.link], [0, true, 5], '結び付けだけがずっとデッドロック → 成功');
    ok(/次の取り込みで行います/.test(l.result.warning) && /次の取り込みで行います/.test(parseImportSummary(l.lines).warning), '注意が結果JSONに残り、画面でも読める');
    const p = runWarehouse('link:1142:99');
    eq([p.code, p.judge.ok, p.state.tries.link], [1, false, 1], '権限のエラーはやり直さず失敗のまま');
    ok(/エラー: /.test(p.judge.reason) && !p.judge.reason.includes('himitsu123'), '理由にエラーの行が入り、パスワードは伏せる');
    const rowsDead = runWarehouse('upsert:1213:99');
    eq([rowsDead.judge.ok, !!rowsDead.judge.transient, rowsDead.result.errors], [false, false, 1], '店の行がずっと入らないときは失敗');
    for (const f of ['connect:ECONNREFUSED:1', 'upsert:PROTOCOL_CONNECTION_LOST:1', 'history:ETIMEDOUT:1', 'link:PROTOCOL_CONNECTION_LOST:1', 'run:ECONNRESET:1']) {
      const c = runWarehouse(f);
      eq([c.code, c.judge.ok, c.judge.transient], [75, false, true], '接続の失敗は終了コード75: ' + f);
    }
    const bad = runWarehouse('', [], '名前,電話番号');
    eq([bad.code, bad.judge.ok, !!bad.judge.transient], [0, false, false], 'CSVの中身の誤りは一時的ではない');
    eq(runWarehouse('link:1213:2', ['--link-only']).code, 0, '営業管理とつなぐ: デッドロックはやり直して成功');
    eq(runWarehouse('link:1213:99', ['--link-only']).code, 1, '営業管理とつなぐ: ずっと続けば失敗');
  }

  // ---- 結び付けの確認・フォームの引き継ぎ・取り込みの記録 ----
  {
    const once = runWarehouse('stores:1213:2');
    eq([once.code, once.judge.ok, once.result.warning, once.state.tries.stores, once.state.tries.link], [0, true, '', 3, 1], '最初の確認のデッドロックはやり直して結び付ける');
    const held = runWarehouse('stores:1213:99');
    eq([held.code, held.judge.ok, held.state.tries.stores, held.state.tries.link || 0], [0, true, 5, 0], '最初の確認がずっと競合 → 注意つき成功');
    ok(/次の取り込みで行います/.test(held.result.warning), '注意の文(次の取り込みで)');
    for (const no of ['1142', '1146']) {
      const s = runWarehouse(`stores:${no}:99`);
      eq([s.code, s.judge.ok, s.state.tries.stores, s.state.tries.link || 0], [0, true, 1, 0], '権限なし・表なしは飛ばして成功: ' + no);
      ok(/結び付けを飛ばしました\(権限を確認してください\)/.test(s.result.warning), '飛ばしたことが結果JSONに載る');
      ok(/飛ばしました/.test(IM.viewRecord({ ok: true, warning: s.result.warning }).warning) && /飛ばしました/.test(parseImportSummary(s.lines).warning), '記録と画面で気づける');
    }
    let n = 0;
    const zero = await linkStep({ query: async (sql) => (/MIN\(id\)/.test(sql) ? [[{ lo: null }]] : [[{ c: null }]]) }, () => { n++; });
    eq(zero, 0, '対象0件は null ではなく 0');

    const carry = runWarehouse('carry:1213:99', [], undefined, undefined, ['--carry-forms']);
    eq([carry.code, carry.judge.ok, carry.result.warning, carry.result.rows], [1, false, '', 2], '引き継ぎの失敗は注意に置き換えず失敗。結果JSONは出る');
    const carryOk = runWarehouse('carry:1213:1', [], undefined, undefined, ['--carry-forms']);
    eq([carryOk.code, carryOk.judge.ok, carryOk.result.warning], [0, true, ''], '引き継ぎの1回のデッドロックはやり直して成功');

    eq(runWarehouse('').state.runErrors, null, '正常な回の errors は空');
    const f = runWarehouse('link:1142:99').state.runErrors;
    ok(/fake 1142/.test(f) && f.includes('password=***') && !f.includes('himitsu123'), '例外で終わった回は errors に理由(秘密は伏せる)');
    const both = runWarehouse('link:1142:99', [], '名前,電話番号').state.runErrors;
    ok(/屋号/.test(both) && /fake 1142/.test(both), 'ファイルの誤りと例外の両方が残る');
  }

  // ---- 食べログ・HPB の書き込みのやり直し ----
  {
    const csv = path.join(tmp, 'hpb_r.csv');
    fs.writeFileSync(csv, '店舗コード,店舗名,電話番号,住所,緯度,経度\nA1,店,0791234567,兵庫県姫路市,34.8,134.6\nA2,店2,0791234568,兵庫県姫路市,34.8,134.6\nA1,店,0791234567,兵庫県姫路市,34.8,134.6\n');
    let tries = 0;
    const written = [];
    const pool = { query: async (sql) => {
      if (/^SELECT shop_code/.test(sql)) return [[{ shop_code: 'A2' }]];
      if (/^INSERT INTO stoc_master\.source_import_runs/.test(sql)) return [{ insertId: 1 }];
      if (/ON DUPLICATE KEY UPDATE/.test(sql)) { if (++tries === 1) throw dbErr(1213); written.push(sql); }
      return [{}];
    } };
    const s = await importFile({ source: 'hpb', file: csv, pool });
    eq([s.errors, s.rows, s.inserted, s.updated, s.duplicates, tries, written.length], [0, 3, 1, 1, 1, 2, 1], '食べログ・HPB: デッドロックはやり直し、件数は二重にならない');
  }

  // ---- フォームの引き継ぎ・夜間フォーム探し・食べログ/HPB ----
  {
    let n = 0;
    const pool = { query: async (sql) => { if (/MIN\(id\)/.test(sql)) return [[{ lo: 1, hi: 1 }]]; if (++n === 2) throw dbErr(1213); return [{ affectedRows: 1 }]; } };
    eq([await carryFormsStep(pool, () => {}), n], [{ urls: 1, emails: 1, channels: 1 }, 4], 'フォームの引き継ぎ: 失敗した1文だけやり直す');
    let m = 0;
    const wp = { query: async () => [[{ n: 1 }]], execute: async () => { if (++m === 1) throw dbErr(1213); return [{}]; } };
    await makeWarehouseWriter(wp)({ id: 1 }, { status: 'no_form', emails: [] });
    eq(m, 2, '夜間フォーム探し: デッドロックで負けても書き直す');
    const tsv = path.join(tmp, 'hpb_x.csv');
    fs.writeFileSync(tsv, '店舗コード,店舗名,電話番号,住所,緯度,経度\nA1,店,0791234567,兵庫県姫路市,34.8,134.6\n');
    let thrown = null;
    await importFile({ source: 'hpb', file: tsv, pool: { query: async () => { throw dbErr(null, 'ECONNREFUSED'); } } }).catch((e) => { thrown = e.code; });
    eq(thrown, 'ECONNREFUSED', '食べログ・HPB: 接続の失敗はファイルの誤りにしない');
  }

  // ---- 自動取り込み: 次の回にやり直す ----
  const NOW = new Date(2026, 11, 29, 13, 15, 0);
  const good = { code: 0, lines: ['取り込み結果JSON: {"rows":10,"inserted":1,"errors":0}'] };
  const down = { code: 75, lines: ['エラー: connect ECONNREFUSED 127.0.0.1:3306'] };
  const mk = () => {
    const root = fs.mkdtempSync(path.join(tmp, 'ib-'));
    const env = { inbox: path.join(root, 'inbox'), logFile: path.join(root, 'log.jsonl'), answer: () => down, calls: [], logs: [] };
    env.put = (name, ageMin, body = 'x'.repeat(50)) => {
      const f = path.join(env.inbox, 'stoc', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body);
      const t = new Date(NOW.getTime() - ageMin * 60000); fs.utimesSync(f, t, t); return f;
    };
    env.run = () => { env.calls = []; env.logs = []; return IM.run({ inboxDir: env.inbox, logFile: env.logFile }, {
      now: () => NOW, memAvailableMb: () => 4000, importRunning: () => false, lock: () => true, unlock: () => {}, log: (m) => env.logs.push(m),
      runImport: async ({ pattern }) => { env.calls.push(pattern); return env.answer(pattern); },
    }); };
    env.has = (...p) => fs.existsSync(path.join(env.inbox, ...p));
    env.records = () => fs.readFileSync(env.logFile, 'utf8').trim().split('\n').map(JSON.parse);
    return env;
  };
  {
    const env = mk();
    env.put('gmp_a.csv', 100); env.put('gmp_b.csv', 50);
    for (let i = 1; i <= 3; i++) {
      const r = await env.run();
      eq([r.status, r.retried, r.failed, env.calls], ['dbdown', 1, 0, ['gmp_a.csv']], `接続できない ${i}回目: 残して、残りのファイルは試さない`);
      ok(env.has('stoc', 'gmp_a.csv') && env.has('stoc', 'gmp_b.csv') && !env.has('_error'), `${i}回目: 受け取りフォルダに残る`);
    }
    ok(env.logs.some((l) => /次の回にやり直します\(3\/3/.test(l) && /ECONNREFUSED/.test(l)), 'ログに理由と回数');
    const v = IM.viewRecord(env.records().pop());
    ok(v.retryLater && !v.ok && /ECONNREFUSED/.test(v.reason), '記録: 次の回にやり直し・理由');
    const r4 = await env.run();
    eq([r4.failed, r4.retried, env.calls], [1, 0, ['gmp_a.csv']], '3回やり直しても駄目なら _error。残りはこの回は試さない');
    ok(env.has('_error', 'stoc__gmp_a.csv') && env.has('stoc', 'gmp_b.csv'), '_error へ');
    eq(fs.readdirSync(path.join(env.inbox, '_work')), [], '回数の記録は片づく');
    IM.requeueError(env.inbox, 'stoc__gmp_a.csv');
    eq((await env.run()).retried, 1, '戻したファイルは、また最初から数える');
    env.answer = () => good;
    const r5 = await env.run();
    eq([r5.processed, fs.readdirSync(path.join(env.inbox, '_work'))], [2, []], '直れば取り込んで、回数の記録も消す');
  }
  {
    const env = mk();
    env.put('gmp_a.csv', 100);
    await env.run(); await env.run(); await env.run();
    env.put('gmp_a.csv', 90, 'y'.repeat(60));
    eq((await env.run()).retried, 1, '送り直された同じ名前のファイルは数え直す');
    for (const f of fs.readdirSync(path.join(env.inbox, '_work'))) fs.writeFileSync(path.join(env.inbox, '_work', f), '{こわれた');
    eq((await env.run()).retried, 1, '回数の記録が壊れていても落ちない');
  }
  {
    const env = mk();
    env.put('gmp_a.csv', 100); env.put('gmp_b.csv', 50);
    env.answer = (p) => (p === 'gmp_a.csv' ? { code: 0, lines: ['  エラー gmp_a.csv: ヘッダに「屋号」列がありません', '取り込み結果JSON: {"rows":0,"errors":1}'] } : good);
    const r = await env.run();
    eq([r.failed, r.processed, r.retried], [1, 1, 0], 'CSVの誤りはすぐ _error、次のファイルは続ける');
    ok(env.logs.some((l) => /取り込み失敗/.test(l) && /屋号/.test(l)), 'ログの失敗の行に理由');
  }
  {
    const env = mk();
    env.put('gmp_a.csv', 100);
    env.answer = () => ({ code: 0, lines: ['取り込み結果JSON: ' + JSON.stringify({ rows: 10, errors: 0, warning: '結び付けは次の取り込みで行います' })] });
    await env.run();
    ok(env.has('_done') && !env.has('_error') && env.logs.some((l) => /取り込み完了。注意: 結び付け/.test(l)), '注意つきの成功は _done へ');
    ok(IM.viewRecord(env.records()[0]).warning.includes('次の取り込み'), '注意が記録に残る');
  }
  {
    const secret = 'エラー: connect mysql://stoc_wh:himitsu@127.0.0.1/db password=abc123 (using password: YES)';
    const masked = IM.errorLineOf([secret]);
    ok(!/himitsu|abc123/.test(masked) && masked.includes('using password: YES'), '接続文字列とパスワードは伏せる');
    eq(IM.maskSecrets('a zzsecret b', { WH_DB_PASS: 'zzsecret' }), 'a *** b', '設定のパスワードそのものも伏せる');
    ok(IM.errorLineOf(['エラー: ' + 'あ'.repeat(500)]).length === 150, '長さを切る');
    ok(/Deadlock/.test(IM.viewRecord({ ok: false, reason: '終了コード 1', errorTail: ['エラー: Deadlock found'] }).reason), '前の形式の記録も理由が読める');
  }

  // ---- 画面からの開始と自動取り込み ----
  {
    const proc = fs.mkdtempSync(path.join(tmp, 'proc-'));
    fs.mkdirSync(path.join(proc, '5'));
    fs.writeFileSync(path.join(proc, '5', 'cmdline'), 'node\0cli/inbox-import.js\0');
    eq([CLI.anyImportRunning(proc), CLI.importRunning(proc)], [true, false], '画面の確認は inbox-import も数える(自動取り込み側は自分を数えない)');

    const lockPath = path.join(tmp, 'auto.lock');
    let running = false, lockedAtStart = null;
    const started = [];
    const jobs = { running: () => null, list: () => [], get: () => null, start: (s) => { lockedAtStart = fs.existsSync(lockPath); started.push(s); return { ok: true, id: started.length }; } };
    const app = express();
    registerAdminWarehouse(app, {
      password: 'pw-test-123456', allowIps: '203.0.113.10', secret: 's', jobs,
      uploadDir: path.join(tmp, 'up'), exportDir: path.join(tmp, 'ex'), inboxDir: path.join(tmp, 'adm-inbox'), inboxLog: path.join(tmp, 'adm.jsonl'),
      listingStats: async () => [], autoImport: { lock: () => acquireLock(lockPath), unlock: () => releaseLock(lockPath), running: () => running },
    });
    const server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    const base = `http://127.0.0.1:${server.address().port}/admin/warehouse`;
    const req = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o, headers: { 'X-Real-IP': '203.0.113.10', ...(o.headers || {}) } });
    const URLENC = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const login = await req('/login', { method: 'POST', headers: URLENC, body: 'password=pw-test-123456' });
    const cookie = String(login.headers.get('set-cookie')).split(';')[0];
    const csrf = /name="_csrf" value="([0-9a-f]+)"/.exec(await (await req('/link', { headers: { cookie } })).text())[1];
    const link = () => req('/link', { method: 'POST', headers: { ...URLENC, cookie }, body: `_csrf=${csrf}` });
    const upload = () => {
      const fd = new FormData();
      fd.append('_csrf', csrf);
      fd.append('files', new Blob(['屋号\nあ\n']), 'gmp_a.csv');
      return req('/import', { method: 'POST', headers: { cookie }, body: fd });
    };

    acquireLock(lockPath); // 自動取り込みがロックを持っている
    for (const r of [await link(), await upload()]) {
      eq(r.status, 409, '自動が動いている(ロック中)は始めない');
      ok((await r.text()).includes('自動取り込みが動いています'), '画面に案内');
    }
    ok(fs.existsSync(lockPath), '断ったときは相手のロックを外さない');
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(lockPath, old, old);
    eq((await link()).status, 303, '落ちて残った古いロックでは止まらない');
    running = true;
    eq((await link()).status, 409, 'ロックがなくても取り込みのプロセスがあれば始めない');
    ok(!fs.existsSync(lockPath), '確認のあとロックは外す');
    running = false;
    lockedAtStart = null;
    eq((await upload()).status, 303, '自動が終われば始められる');
    eq([lockedAtStart, fs.existsSync(lockPath), started.length], [true, false, 2], '開始はロックを持ったまま行い、すぐ外す');
    server.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`retry: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
