'use strict';
// 倉庫の管理画面のテスト(DB不要)。偽の作業実行係・偽の件数取得を差し込んで確認する。
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const { registerAdminWarehouse, buildPromoteArgs, buildB2bScanArgs, buildStocSentScanArgs, buildListOnlyArgs, sanitizeFileName, extractZip, clientIp } = require('../src/adminWarehouse');
const { createJobRunner } = require('../src/adminJobs');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const BASE = '/admin/warehouse';
const PASS = 'correct-horse-battery';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'admtest-'));

// 偽の作業実行係
function fakeJobs() {
  const started = [];
  let busy = false;
  return {
    started,
    setBusy(b) { busy = b; },
    start(spec) {
      if (busy) return { ok: false, runningId: 1, message: '別の作業が実行中です。' };
      started.push(spec);
      return { ok: true, id: started.length };
    },
    get: (id) => (Number(id) <= started.length ? { id: Number(id), title: started[id - 1].title, status: 'success', startedAt: Date.now(), endedAt: Date.now(), exitCode: 0, meta: started[id - 1].meta || {}, form: started[id - 1].form || null, log: ['ok'], lineCount: 1 } : null),
    list: () => [],
    running: () => null,
  };
}

let bootSeq = 0;
async function boot(opts = {}) {
  const app = express();
  const jobs = fakeJobs();
  const uploadDir = fs.mkdtempSync(path.join(tmp, 'up-'));
  const exportDir = fs.mkdtempSync(path.join(tmp, 'ex-'));
  const inboxDir = fs.mkdtempSync(path.join(tmp, 'ib-'));
  const inboxLog = path.join(tmp, 'inbox-log-' + (bootSeq + 1) + '.jsonl');
  let statsCalls = 0;
  const r = registerAdminWarehouse(app, {
    password: PASS, allowIps: '203.0.113.10', secret: 'test-secret', jobs, autoImport: { lock: () => true, unlock: () => {}, running: () => false }, uploadDir, exportDir, inboxDir, inboxLog, lastFormFile: path.join(tmp, 'lastform-' + (++bootSeq) + '.json'),
    listingStats: async () => [{ source: 'tabelog', label: '食べログ', ready: true, total: 1234, recent: 56, prefs: [{ prefecture: '兵庫県', n: 1000 }] }, { source: 'hpb', label: 'HPB', ready: false, total: 0, recent: 0, prefs: [] }],
    statsStore: null, nightStore: { schedule: async () => ({ start: 22, end: 6, enabled: true, from: null, tableReady: true }), save: async () => {}, stats: async () => ({ since: '2026-01-01 22:00:00', totals: {}, rows: [], reasons: [] }) }, queryStats: async () => { statsCalls++; return { total: 3, rows: [{ prefecture: '兵庫県', total: 3, web: 2, linked: 1, form: 1, sizeChecked: 0, small: 0, large: 0 }], sizeAvailable: true }; },
    ...opts,
  });
  const server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  const port = server.address().port;
  const ctx = { server, jobs, uploadDir, exportDir, inboxDir, inboxLog, r, calls: () => statsCalls };
  ctx.req = (p, o = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    redirect: 'manual', ...o, headers: { 'X-Real-IP': '203.0.113.10', ...(o.headers || {}) },
  });
  return ctx;
}
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const form = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) (Array.isArray(v) ? v : [v]).forEach((x) => p.append(k, x)); return p.toString(); };
const URLENC = { 'Content-Type': 'application/x-www-form-urlencoded' };

async function login(ctx, ip) {
  const res = await ctx.req(BASE + '/login', { method: 'POST', headers: { ...URLENC, ...(ip ? { 'X-Real-IP': ip } : {}) }, body: form({ password: PASS }) });
  return { res, cookie: cookieOf(res) };
}
async function csrfOf(ctx, cookie) {
  const html = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
  const m = /name="_csrf" value="([0-9a-f]+)"/.exec(html);
  return m && m[1];
}

// 最小のZIPを手で作る(圧縮なし)。zip-slip の名前もそのまま入れられる
function makeZip(entries) {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, data] of entries) {
    const nb = Buffer.from(name, 'utf8'); const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); centrals.push(cd, nb);
    off += 30 + nb.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

function multipart(fields, files) {
  const b = 'XBOUNDARYX';
  const parts = [];
  for (const [k, v] of fields) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const [name, data] of files) parts.push(Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'), data, Buffer.from('\r\n')]));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'Content-Type': 'multipart/form-data; boundary=' + b } };
}

(async () => {
  // ---- 純粋関数 ----
  eq(sanitizeFileName('gmp_兵庫県_20261024.csv'), 'gmp_兵庫県_20261024.csv', '日本語名は残す');
  eq(sanitizeFileName('../x.csv'), null, '..は不可');
  eq(sanitizeFileName('a/b.csv'), null, '区切り不可');
  eq(sanitizeFileName('a\\b.csv'), null, '円記号不可');
  eq(sanitizeFileName('a.exe'), null, '拡張子');
  eq(sanitizeFileName('.hidden.csv'), null, '隠しファイル不可');

  const exportDir = '/x/exports';
  const NOW = new Date(2026, 9, 25, 10, 15, 0);
  const meo = buildPromoteArgs({ pref: ['東京都', '大阪府'], preset: 'meo', form_found: '1', size: 'none', limit: '3000' }, { mode: 'make', exportDir, now: NOW });
  eq(meo.args, ['cli/warehouse-promote.js', '--prefecture', '東京都,大阪府', '--rules', 'MEO用', '--form-found', '--limit', '3000', '--out', '/x/exports/meo_20261025-101500.csv', '--mark'], 'MEO用 make');
  const b2b = buildPromoteArgs({ pref: '兵庫県', preset: 'b2b', main_category: '', size: 'exclude_large', form_found: '1' }, { mode: 'make', exportDir, now: NOW });
  eq(b2b.args.slice(0, 7), ['cli/warehouse-promote.js', '--prefecture', '兵庫県', '--main-category', '製造,加工,建設,工事,工務店,板金,鉄工,製作所,塗装,設備,機械,金属,工場,整備', '--no-rules', '--form-found'], '工場用の先頭');
  eq(b2b.args.slice(7), ['--exclude-large', '--limit', '5000', '--out', '/x/exports/kojo_20261025-101500.csv', '--mark'], '工場用の後ろ');
  const rep = buildPromoteArgs({ pref: ['兵庫県'], preset: 'b2b', main_category: '製造、建設 工事', size: 'small_only' }, { mode: 'report', exportDir, now: NOW });
  eq(rep.args, ['cli/warehouse-promote.js', '--prefecture', '兵庫県', '--main-category', '製造,建設,工事', '--no-rules', '--small-only', '--limit', '5000', '--report-only'], '件数確認は--outも--markもなし');
  ok(buildPromoteArgs({ pref: [], preset: 'meo' }, { mode: 'report', exportDir, now: NOW }).error, '県なしはエラー');
  ok(buildPromoteArgs({ pref: ['存在県'] }, { mode: 'report', exportDir, now: NOW }).error, '不正な県');
  ok(buildPromoteArgs({ pref: ['東京都'], limit: '-1' }, { mode: 'report', exportDir, now: NOW }).error, '不正な上限');
  ok(buildPromoteArgs({ pref: ['東京都'], limit: '5;rm' }, { mode: 'report', exportDir, now: NOW }).error, '上限に文字列');

  // 診断して文面も作る(batch-scan へ渡す引数)
  const sc = buildB2bScanArgs({ pref: ['兵庫県', '大阪府'], main_category: '製造、建設', size: 'exclude_large', form_found: '1', limit: '2000' }, { exportDir, now: NOW });
  eq(sc.args, ['cli/batch-scan.js', '--source', 'warehouse', '--template', 'b2b', '--prefecture', '兵庫県,大阪府', '--main-category', '製造,建設', '--form-found', '--exclude-large', '--limit', '2000', '--concurrency', '5', '--out', '/x/exports/b2b_scan_20261025-101500.csv', '--single-out', '/x/exports/b2b_20261025-101500'], '診断引数');
  eq(sc.singleDir, 'b2b_20261025-101500', '診断: 出力フォルダ名');
  ok(!sc.args.includes('--group-out') && !sc.args.includes('--dry-run-stoc'), '診断: group-out なし・STOC登録は既定で行う');
  ok(!sc.args.includes('--mark'), '診断に--markなし');
  ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.csv$/.test(sc.exportFile), '診断CSV名はダウンロード可能な名前');
  ok(buildB2bScanArgs({ pref: [] }, { exportDir, now: NOW }).error, '診断: 県なし');
  ok(buildB2bScanArgs({ pref: ['東京都'], limit: '1;x' }, { exportDir, now: NOW }).error, '診断: 不正な上限');
  ok(buildB2bScanArgs({ pref: ['東京都'] }, { exportDir, now: NOW }).args.includes('製造,加工,建設,工事,工務店,板金,鉄工,製作所,塗装,設備,機械,金属,工場,整備'), '診断: 既定の業種');

  // 倉庫から直接(送り方 direct): 引数・日数・対象外の6県
  {
    const d = buildB2bScanArgs({ pref: ['大阪府', '京都府'], main_category: '製造', send_mode: 'direct' }, { exportDir, now: NOW });
    eq(d.args.slice(-4), ['--with-page', '--direct', '--min-days-since-sent-wh', '30'], '直接: 専用ページ付き・既定30日');
    eq([d.direct, d.withPage, d.days], [true, true, 30], '直接: 戻り値');
    eq(buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'direct', direct_days: '0' }, { exportDir, now: NOW }).days, 0, '直接: 0日も指定できる');
    ok(buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'direct', with_page: '' }, { exportDir, now: NOW }).withPage, '直接: with_page を外しても専用ページは必ず付く');
    for (const p of ['兵庫県', '岡山県', '徳島県', '香川県', '愛媛県', '高知県']) {
      ok(buildB2bScanArgs({ pref: ['大阪府', p], send_mode: 'direct' }, { exportDir, now: NOW }).error, `直接: ${p}は拒否`);
      ok(!buildB2bScanArgs({ pref: [p] }, { exportDir, now: NOW }).error, `営業管理経由: ${p}は今までどおり選べる`);
    }
    for (const bad of ['-1', '3651', '1.5', 'abc', '30;x']) ok(buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'direct', direct_days: bad }, { exportDir, now: NOW }).error, `直接: 日数 ${bad} は不正`);
    eq(buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'stoc', direct_days: 'abc' }, { exportDir, now: NOW }).args, buildB2bScanArgs({ pref: ['大阪府'] }, { exportDir, now: NOW }).args, '営業管理経由では日数を見ない・引数は今までどおり');
  }

  // 業種グループ: グループ選択 + 追加キーワードが --main-category に入る。何も選ばず空なら今までの既定と同じ
  {
    const DEF = '製造,加工,建設,工事,工務店,板金,鉄工,製作所,塗装,設備,機械,金属,工場,整備';
    const mc = (a) => a[a.indexOf('--main-category') + 1];
    eq(mc(buildB2bScanArgs({ pref: ['大阪府'], industry_group: ['beauty'], main_category: '' }, { exportDir, now: NOW }).args), '美容院,美容室,ヘアサロン,理容,床屋,ネイル,まつげ,アイラッシュ', '診断: グループだけ');
    eq(mc(buildB2bScanArgs({ pref: ['大阪府'], industry_group: 'beauty', main_category: 'ネイル、歯科' }, { exportDir, now: NOW }).args), '美容院,美容室,ヘアサロン,理容,床屋,ネイル,まつげ,アイラッシュ,歯科', '診断: 文字列1つのグループ+追加・重複なし');
    eq(mc(buildB2bScanArgs({ pref: ['大阪府'] }, { exportDir, now: NOW }).args), DEF, '診断: 何も選ばず空=今までの既定');
    eq(mc(buildB2bScanArgs({ pref: ['大阪府'], industry_group: ['factory'], main_category: '' }, { exportDir, now: NOW }).args), DEF, '診断: factoryだけ=今までの既定と同じ');
    eq(mc(buildB2bScanArgs({ pref: ['大阪府'], industry_group: ['zzz'] }, { exportDir, now: NOW }).args), DEF, '診断: 未知のグループだけ=既定');
    eq(mc(buildListOnlyArgs({ pref: ['大阪府'], industry_group: ['food'] }, { exportDir, now: NOW }).args).split(',').slice(0, 3), ['飲食', 'レストラン', '食堂'], '送信リスト: グループ');
    eq(mc(buildListOnlyArgs({ pref: ['大阪府'], industry_group: ['factory'] }, { exportDir, now: NOW, dryRun: true }).args), DEF, '件数を数える: factory=既定');
    eq(mc(buildPromoteArgs({ pref: ['大阪府'], preset: 'b2b', industry_group: ['reform'], main_category: 'ネイル' }, { mode: 'report', exportDir, now: NOW }).args).split(',').slice(-1), ['ネイル'], 'CSV作成: グループ+追加');
    eq(mc(buildPromoteArgs({ pref: ['大阪府'], preset: 'b2b' }, { mode: 'report', exportDir, now: NOW }).args), DEF, 'CSV作成: 何も選ばず空=既定');
    ok(!buildPromoteArgs({ pref: ['大阪府'], preset: 'meo', industry_group: ['beauty'] }, { mode: 'report', exportDir, now: NOW }).args.includes('--main-category'), 'MEO用はグループを見ない');
    ok(buildB2bScanArgs({ pref: ['大阪府'], industry_group: ['beauty'], main_category: 'あ'.repeat(21) }, { exportDir, now: NOW }).error, '追加キーワードが長すぎるとエラー');
    const allGroups = require('../src/industryGroups').INDUSTRY_GROUPS.map((g) => g.id);
    const all = buildB2bScanArgs({ pref: ['大阪府'], industry_group: allGroups }, { exportDir, now: NOW });
    ok(!all.error, '業種グループを全部選んでもエラーにならない');
    eq(mc(all.args).split(',').length, 74, '全グループ: 74語が --main-category に入る');
    const many = Array.from({ length: 81 }, (_, i) => '語' + i).join('、');
    ok(buildB2bScanArgs({ pref: ['大阪府'], main_category: many }, { exportDir, now: NOW }).error, '81語はエラー');
    ok(!buildB2bScanArgs({ pref: ['大阪府'], main_category: many.split('、').slice(0, 80).join('、') }, { exportDir, now: NOW }).error, '80語はOK');
  }

  // IPの判定: 外から直接つないだ相手のヘッダは信用しない
  const fakeReq = (peer, h) => ({ socket: { remoteAddress: peer }, headers: h });
  eq(clientIp(fakeReq('198.51.100.7', { 'x-forwarded-for': '203.0.113.10', 'x-real-ip': '203.0.113.10' })), '198.51.100.7', '非loopbackの偽ヘッダは無視');
  eq(clientIp(fakeReq('::ffff:198.51.100.7', { 'x-real-ip': '203.0.113.10' })), '198.51.100.7', 'IPv4射影も正規化して無視');
  eq(clientIp(fakeReq('::ffff:127.0.0.1', { 'x-real-ip': '203.0.113.10' })), '203.0.113.10', 'loopbackならX-Real-IP');
  eq(clientIp(fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 203.0.113.10' })), '203.0.113.10', 'XFFは最後(nginxが付けた分)');

  // ZIP
  const zdir = fs.mkdtempSync(path.join(tmp, 'z-'));
  const zp = path.join(zdir, 'a.zip');
  fs.writeFileSync(zp, makeZip([['sub/gmp_兵庫県_1.csv', Buffer.from('a')], ['readme.txt', Buffer.from('b')], ['gmp_大阪_1.csv', Buffer.from('c')], ['other/gmp_兵庫県_1.csv', Buffer.from('d')]]));
  const outDir = fs.mkdtempSync(path.join(tmp, 'zo-'));
  const ex = extractZip(zp, outDir);
  eq(ex.saved.sort(), ['gmp_兵庫県_1.csv', 'gmp_兵庫県_1_2.csv', 'gmp_大阪_1.csv'].sort(), 'zip: csvだけ・平らに・重複は連番');
  eq(ex.skipped, 1, 'zip: csv以外は除外');
  for (const bad of ['../evil.csv', '/etc/evil.csv', 'a/../../evil.csv', 'C:/evil.csv', '..\\evil.csv']) {
    fs.writeFileSync(zp, makeZip([[bad, Buffer.from('x')]]));
    let msg = null; try { extractZip(zp, fs.mkdtempSync(path.join(tmp, 'zs-'))); } catch (e) { msg = e.message; }
    ok(msg, 'zip-slip拒否: ' + bad);
  }
  ok(!fs.existsSync(path.join(zdir, 'evil.csv')) && !fs.existsSync(path.join(tmp, 'evil.csv')), 'zip-slip: 外にファイルが出ていない');
  fs.writeFileSync(zp, makeZip([['gmp_a.csv', Buffer.alloc(100)]]));
  let big = null; try { extractZip(zp, fs.mkdtempSync(path.join(tmp, 'zb-')), { maxEntry: 10 }); } catch (e) { big = e.message; }
  ok(big, 'zip: サイズ上限');

  // 作業実行係(本物): 同時に1つだけ・ログ取得
  const runner = createJobRunner();
  const j1 = runner.start({ title: 'a', args: ['-e', 'console.log("hello");console.error("err");setTimeout(()=>{},400)'] });
  const j2 = runner.start({ title: 'b', args: ['-e', '1'] });
  ok(j1.ok, '1つ目は開始'); eq(j2.ok, false, '実行中は2つ目を断る');
  await new Promise((r) => setTimeout(r, 900));
  const s1 = runner.get(j1.id);
  eq(s1.status, 'success', '終了したら成功'); ok(s1.log.includes('hello') && s1.log.includes('err'), 'stdout/stderr両方を記録');
  const j3 = runner.start({ title: 'c', args: ['-e', 'process.exit(3)'] });
  await new Promise((r) => setTimeout(r, 500));
  eq(runner.get(j3.id).status, 'failed', '失敗の記録'); eq(runner.get(j3.id).exitCode, 3, '終了コード');
  for (let i = 0; i < 25; i++) { runner.start({ title: 'n' + i, args: ['-e', '1'] }); await new Promise((r) => setTimeout(r, 60)); }
  ok(runner.list().length <= 20, '履歴は20件まで');

  // ---- 画面(HTTP) ----
  // 合言葉なし/許可IPなし → 404
  {
    const app = express();
    registerAdminWarehouse(app, { password: '', allowIps: '203.0.113.10', jobs: fakeJobs() });
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const res = await fetch(`http://127.0.0.1:${s.address().port}${BASE}/login`, { headers: { 'X-Real-IP': '203.0.113.10' } });
    eq(res.status, 404, '合言葉なしは404');
    s.close();
    const app2 = express();
    registerAdminWarehouse(app2, { password: PASS, allowIps: '', jobs: fakeJobs() });
    const s2 = await new Promise((r) => { const x = app2.listen(0, '127.0.0.1', () => r(x)); });
    const res2 = await fetch(`http://127.0.0.1:${s2.address().port}${BASE}/login`, { headers: { 'X-Real-IP': '203.0.113.10' } });
    eq(res2.status, 404, 'ADMIN_ALLOW_IPSなしは404');
    s2.close();
  }

  const ctx = await boot();
  try {
    // IP制限(ログインより前)
    eq((await ctx.req(BASE + '/login', { headers: { 'X-Real-IP': '198.51.100.9' } })).status, 404, '許可外IPは404(ログイン画面も)');
    eq((await ctx.req(BASE + '/login', { method: 'POST', headers: { ...URLENC, 'X-Real-IP': '198.51.100.9' }, body: form({ password: PASS }) })).status, 404, '許可外IPはログインPOSTも404');
    eq((await ctx.req(BASE + '/login', { headers: { 'X-Real-IP': '::ffff:203.0.113.10' } })).status, 200, 'IPv4射影表記も許可');
    eq((await ctx.req('/admin/other')).status, 404, '/admin配下のその他は404');

    // ログイン
    eq((await ctx.req(BASE + '/')).status, 302, '未ログインはログインへ');
    const bad = await ctx.req(BASE + '/login', { method: 'POST', headers: URLENC, body: form({ password: 'nope' }) });
    eq(bad.status, 401, '失敗は401');
    const { res: okRes, cookie } = await login(ctx);
    eq(okRes.status, 303, '成功は303');
    const sc = okRes.headers.get('set-cookie');
    ok(/HttpOnly/.test(sc) && /SameSite=Strict/.test(sc) && /Max-Age=43200/.test(sc), 'クッキー属性');
    ok(!/Secure/.test(sc), 'httpではSecureなし');
    eq((await ctx.req(BASE + '/', { headers: { cookie } })).status, 200, 'ログイン後に状況が見える');
    eq((await ctx.req(BASE + '/', { headers: { cookie: cookie.slice(0, -3) + 'abc' } })).status, 302, '改ざんクッキーは無効');
    // 期限切れ(署名が正しくても期限が過ぎたら無効)
    const old = cookie.replace(/=(\d+)\./, '=1000000000000.');
    eq((await ctx.req(BASE + '/', { headers: { cookie: old } })).status, 302, '期限切れ/改ざん');

    // 状況は保存した集計を読むだけ(画面を開いても集計しない)
    await ctx.req(BASE + '/', { headers: { cookie } });
    await ctx.req(BASE + '/', { headers: { cookie } });
    eq(ctx.calls(), 0, '画面を開いても集計は走らない');
    const html0 = await (await ctx.req(BASE + '/', { headers: { cookie } })).text();
    ok(html0.includes('まだ集計がありません'), '集計前の案内');
    ok(!html0.includes('1分ごとに更新'), '1分ごとに更新の文言は無い');
    const csrf0 = (/name="_csrf" value="([0-9a-f]+)"/.exec(html0) || [])[1];
    eq((await ctx.req(BASE + '/stats/refresh', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ back: 'status' }) })).status, 403, '今すぐ更新: CSRFなしは拒否');
    const rf = await ctx.req(BASE + '/stats/refresh', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ back: 'status', _csrf: csrf0 }) });
    eq([rf.status, rf.headers.get('location')], [303, BASE + '/'], '今すぐ更新はすぐ画面へ戻る');
    while (ctx.r.statsRefresher.isRunning()) await new Promise((r) => setTimeout(r, 5));
    eq(ctx.calls(), 1, '今すぐ更新で集計が1回走る');
    const html1 = await (await ctx.req(BASE + '/', { headers: { cookie } })).text();
    ok(html1.includes('時点の集計') && html1.includes('兵庫県') && html1.includes('今すぐ更新'), '保存した結果と時点・ボタンを表示');
    await ctx.req(BASE + '/', { headers: { cookie } });
    eq(ctx.calls(), 1, '開き直しても集計は増えない');

    // CSRF
    const csrf = await csrfOf(ctx, cookie);
    ok(csrf && csrf.length === 32, 'CSRFトークンがフォームにある');
    const body = { pref: '兵庫県', preset: 'meo', size: 'none', action: 'report' };
    eq((await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form(body) })).status, 403, 'CSRFなしは拒否');
    eq((await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ ...body, _csrf: 'f'.repeat(32) }) })).status, 403, 'CSRF不一致は拒否');
    eq(ctx.jobs.started.length, 0, '拒否時は作業を始めない');
    const okPost = await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ ...body, _csrf: csrf }) });
    eq(okPost.status, 303, 'CSRF正しければ作業開始'); eq(okPost.headers.get('location'), BASE + '/jobs/1', 'ジョブ画面へ');
    eq(ctx.jobs.started[0].args, ['cli/warehouse-promote.js', '--prefecture', '兵庫県', '--rules', 'MEO用', '--limit', '5000', '--report-only'], '件数確認の引数');
    ok(!ctx.jobs.started[0].args.includes('--mark'), '件数確認に--markなし');
    const make = await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['兵庫県'], preset: 'b2b', size: 'exclude_large', action: 'make', form_found: '1', _csrf: csrf }) });
    eq(make.status, 303, 'CSV作成開始');
    const a = ctx.jobs.started[1].args;
    ok(a.includes('--mark') && a.includes('--out') && a.includes('--exclude-large') && a.includes('--no-rules') && !a.includes('--report-only'), 'CSV作成の引数');
    ok(a[a.indexOf('--out') + 1].startsWith(ctx.exportDir + path.sep), '出力先は設定フォルダ');
    // つなぐ
    eq((await ctx.req(BASE + '/link', { method: 'POST', headers: { ...URLENC, cookie }, body: form({}) })).status, 403, 'つなぐもCSRF必須');
    await ctx.req(BASE + '/link', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ _csrf: csrf }) });
    eq(ctx.jobs.started[2].args, ['cli/warehouse-import.js', '--link-only', '--carry-forms'], 'つなぐの引数');
    // 業種グループ(HTTP経由): 選んだグループ+追加キーワードがジョブの --main-category になる
    {
      const mcOf = (j) => j.args[j.args.indexOf('--main-category') + 1];
      const n0 = ctx.jobs.started.length;
      await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['大阪府'], preset: 'b2b', size: 'none', action: 'scan', industry_group: ['beauty', 'food'], main_category: '歯科', _csrf: csrf }) });
      const g = mcOf(ctx.jobs.started[n0]).split(',');
      ok(g[0] === '美容院' && g.includes('洋菓子') && g[g.length - 1] === '歯科' && g.length === 8 + 16 + 1, '診断: グループ2つ+追加がジョブ引数に入る');
      await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['大阪府'], preset: 'b2b', size: 'none', action: 'listonly', industry_group: ['reform'], main_category: '', _csrf: csrf }) });
      eq(mcOf(ctx.jobs.started[n0 + 1]).split(',').length, 15, '送信リスト: グループがジョブ引数に入る');
      await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['大阪府'], preset: 'b2b', size: 'none', action: 'listcount', industry_group: ['beauty'], _csrf: csrf }) });
      ok(mcOf(ctx.jobs.started[n0 + 2]).startsWith('美容院,') && ctx.jobs.started[n0 + 2].args.includes('--count-only'), '件数を数える: 同じ合成が効く');
      await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['大阪府'], preset: 'b2b', size: 'none', action: 'listonly', main_category: '', _csrf: csrf }) });
      eq(mcOf(ctx.jobs.started[n0 + 3]), '製造,加工,建設,工事,工務店,板金,鉄工,製作所,塗装,設備,機械,金属,工場,整備', '何も選ばず空=今までの既定と同じ引数');
      // 画面: 初回は factory だけ選択・追加欄は空。エラーで戻ったら選択と追加キーワードを復元
      const first = await (await ctx.req(BASE + '/export?reset=1', { headers: { cookie } })).text();
      ok(/value="factory" checked/.test(first) && !/value="beauty" checked/.test(first) && /name="main_category" rows="3"><\/textarea>/.test(first), '初回: factoryだけチェック・追加欄は空');
      const back = await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: [], preset: 'b2b', size: 'none', action: 'scan', industry_group: ['beauty'], main_category: '歯科', _csrf: csrf }) });
      const bh = await back.text();
      ok(back.status === 400 && /value="beauty" checked/.test(bh) && !/value="factory" checked/.test(bh) && />歯科<\/textarea>/.test(bh), '再表示: 選んだグループと追加キーワードを復元');
    }
    // 取り出し条件の保存と復元(ブラウザの「戻る」で条件が消えない)
    {
      const lf = path.join(tmp, 'lastform-own.json');
      const fresh = await boot({ lastFormFile: lf });
      try {
        const ck = (await login(fresh)).cookie;
        const cs = await csrfOf(fresh, ck);
        const g0 = await (await fresh.req(BASE + '/export', { headers: { cookie: ck } })).text();
        ok(!g0.includes('前回の条件を入れています') && /value="factory" checked/.test(g0), '保存前: 初期状態・注記なし');
        eq((await fresh.req(BASE + '/export?from=1', { headers: { cookie: ck } })).status, 200, '作業が無いときの ?from= もエラーにならない');
        const cond = { pref: ['大阪府', '京都府'], preset: 'b2b', size: 'exclude_large', action: 'listcount', industry_group: ['beauty', 'food'], main_category: '歯科、整体', limit: '1234', send_mode: 'direct', direct_days: '45', param_shop_id: '1', only_failed: '1', _csrf: cs };
        const pr = await fresh.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie: ck }, body: form(cond) });
        eq(pr.status, 303, '条件つきで作業開始');
        const saved = fresh.jobs.started[0].form;
        ok(saved && !('_csrf' in saved) && !('action' in saved), '作業の記録に条件が付く(CSRFと操作名は除く)');
        eq([saved.pref, saved.industry_group, saved.main_category, saved.limit, saved.direct_days], [['大阪府', '京都府'], ['beauty', 'food'], '歯科、整体', '1234', '45'], '条件の中身');
        const lastJson = JSON.parse(fs.readFileSync(lf, 'utf8'));
        eq(lastJson.main_category, '歯科、整体', '「最後の条件」がファイルに残る');
        const chk = (h, m) => {
          ok(/name="pref" value="大阪府" checked/.test(h) && /name="pref" value="京都府" checked/.test(h) && !/name="pref" value="東京都" checked/.test(h), m + ': 県');
          ok(/value="beauty" checked/.test(h) && /value="food" checked/.test(h) && !/value="factory" checked/.test(h), m + ': 業種グループ');
          ok(/>歯科、整体<\/textarea>/.test(h), m + ': 追加キーワード');
          ok(/value="1234"/.test(h) && /value="45"/.test(h) && /name="send_mode" value="direct" checked/.test(h) && /name="size" value="exclude_large" checked/.test(h), m + ': 上限・日数・送り方・規模');
          ok(/name="param_shop_id" value="1" checked/.test(h), m + ': お店発見伝用のチェック');
          ok(/name="only_failed" value="1" checked/.test(h), m + ': 前に送れなかった店だけを送る(再送用)のチェック');
        };
        const hf = await (await fresh.req(BASE + '/export?from=1', { headers: { cookie: ck } })).text();
        chk(hf, '?from=');
        ok(hf.includes('#1 の条件を入れています'), '?from= の注記');
        const hl = await (await fresh.req(BASE + '/export', { headers: { cookie: ck } })).text();
        chk(hl, '前回条件');
        ok(hl.includes('前回の条件を入れています') && hl.includes('/export?reset=1'), '前回条件の注記と初期化リンク');
        const hr = await (await fresh.req(BASE + '/export?reset=1', { headers: { cookie: ck } })).text();
        ok(!/name="param_shop_id"[^>]*checked/.test(hr) && !/name="only_failed"[^>]*checked/.test(hr) && /value="factory" checked/.test(hr) && !/value="beauty" checked/.test(hr) && !/name="pref" value="大阪府" checked/.test(hr) && !hr.includes('前回の条件を入れています'), 'reset=1: 初期状態');
        const hx = await fresh.req(BASE + '/export?from=999', { headers: { cookie: ck } });
        const hxt = await hx.text();
        ok(hx.status === 200 && /value="factory" checked/.test(hxt) && !hxt.includes('の条件を入れています'), '存在しないジョブID: 初期状態');
        const hy = await fresh.req(BASE + '/export?from=abc', { headers: { cookie: ck } });
        eq(hy.status, 200, '不正なジョブID: エラーにならない');
        const jp = await (await fresh.req(BASE + '/jobs/1', { headers: { cookie: ck } })).text();
        ok(jp.includes(BASE + '/export?from=1') && jp.includes('条件を足して作り直す'), 'ジョブ画面に戻るリンク');
        // 電話営業リストは保存しない・リンクも出さない
        await fresh.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie: ck }, body: form({ action: 'phonelist', pref: ['兵庫県'], _csrf: cs }) });
        const pj = fresh.jobs.started.length;
        const jp2 = await (await fresh.req(BASE + '/jobs/' + pj, { headers: { cookie: ck } })).text();
        ok(!jp2.includes('/export?from='), '条件の無い作業(電話営業リスト等)にはリンクを出さない');
        const hl2 = await (await fresh.req(BASE + '/export', { headers: { cookie: ck } })).text();
        ok(/name="pref" value="大阪府" checked/.test(hl2), '電話営業リストは前回条件を上書きしない');
      } finally { fresh.server.close(); }
    }
    // 実行中は断る
    ctx.jobs.setBusy(true);
    const busy = await ctx.req(BASE + '/link', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ _csrf: csrf }) });
    eq(busy.status, 409, '実行中は409'); ok((await busy.text()).includes('別の作業が実行中'), '実行中メッセージ');
    ctx.jobs.setBusy(false);
    // ログアウトもCSRF必須
    eq((await ctx.req(BASE + '/logout', { method: 'POST', headers: { ...URLENC, cookie }, body: form({}) })).status, 403, 'ログアウトもCSRF');

    // ジョブ画面/JSON
    eq((await ctx.req(BASE + '/jobs/1', { headers: { cookie } })).status, 200, 'ジョブ画面');
    const jj = await (await ctx.req(BASE + '/jobs/2/json', { headers: { cookie } })).json();
    eq(jj.status, 'success', 'ジョブJSON');
    eq((await ctx.req(BASE + '/jobs/99/json', { headers: { cookie } })).status, 404, '無いジョブ');

    // ダウンロード
    fs.writeFileSync(path.join(ctx.exportDir, 'meo_20261025-101500.csv'), Buffer.from([0x95, 0xba]));
    fs.writeFileSync(path.join(ctx.exportDir, 'secret.txt'), 'x');
    fs.writeFileSync(path.join(tmp, 'outside.csv'), 'x');
    const dl = await ctx.req(BASE + '/exports/meo_20261025-101500.csv', { headers: { cookie } });
    eq(dl.status, 200, 'ダウンロード可');
    eq(dl.headers.get('content-type'), 'text/csv; charset=Shift_JIS', 'content-type');
    ok(/^attachment; filename="meo_20261025-101500.csv"$/.test(dl.headers.get('content-disposition')), 'attachment');
    eq(Buffer.from(await dl.arrayBuffer()).length, 2, '中身');
    for (const bad of ['..%2Foutside.csv', '%2e%2e%2foutside.csv', 'secret.txt', 'a%5Cb.csv', '%00.csv']) {
      const r = await ctx.req(BASE + '/exports/' + bad, { headers: { cookie } });
      eq(r.status, 404, 'ダウンロード拒否: ' + bad);
    }
    eq((await ctx.req(BASE + '/exports/meo_20261025-101500.csv')).status, 302, '未ログインはダウンロード不可');
    ok((await (await ctx.req(BASE + '/export', { headers: { cookie } })).text()).includes('meo_20261025-101500.csv'), '一覧に出る');

    // 電話営業リスト(別フォーム・preset なしでも始まる)
    {
      const html = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(html.includes('電話営業リスト(点数 × ブログ・お知らせの更新)') && html.includes('value="phonelist"') && html.includes('id="phoneform"'), '電話営業リスト: フォームが出る');
      ok(/name="pref" value="兵庫県" checked/.test(html.split('id="phoneform"')[1]), '電話営業リスト: 既定は兵庫県だけチェック');
      const before = ctx.jobs.started.length;
      const pp = await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['兵庫県'], action: 'phonelist', _csrf: csrf }) });
      eq(pp.status, 303, '電話営業リスト: 開始');
      const ps = ctx.jobs.started[ctx.jobs.started.length - 1];
      eq([ctx.jobs.started.length, ps.title, ps.args[0]], [before + 1, '電話営業リストを作る', 'cli/phone-list.js'], '電話営業リスト: 作業の中身');
      ok(/^phone_list_\d{8}-\d{6}\.csv$/.test(ps.meta.exportFile), '電話営業リスト: meta.exportFile');
      const pbad = await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ action: 'phonelist', _csrf: csrf }) });
      eq(pbad.status, 400, '電話営業リスト: 県なしは400');
      fs.writeFileSync(path.join(ctx.exportDir, ps.meta.exportFile), '\uFEFFx');
      const pd = await ctx.req(BASE + '/exports/' + ps.meta.exportFile, { headers: { cookie } });
      eq(pd.headers.get('content-type'), 'text/csv; charset=UTF-8', '電話営業リスト: UTF-8で配信');
      const jp = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(jp.includes(ps.meta.exportFile) && jp.includes('電話営業リスト(UTF-8)'), '電話営業リスト: 作業画面にダウンロードリンク');
    }

    // 送り方「倉庫から直接」(PR-2): 画面の選択肢・サーバー側の拒否・job の meta
    {
      const page = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(/name="send_mode" value="stoc" checked/.test(page) && /name="send_mode" value="direct"/.test(page), '送り方の選択肢(営業管理経由が既定)');
      ok(/name="direct_days"[^>]*value="30"/.test(page), '直接送信の日数の既定は30');
      ok(page.includes('const DIRECT_NG') || page.includes('var DIRECT_NG = ["兵庫県","岡山県","徳島県","香川県","愛媛県","高知県"]'), '画面: 対象外の6県を無効化する');
      const before = ctx.jobs.started.length;
      const post = (o) => ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', action: 'scan', _csrf: csrf, ...o }) });
      const ng = await post({ pref: ['大阪府', '兵庫県'], send_mode: 'direct' });
      eq([ng.status, ctx.jobs.started.length], [400, before], '直接: 兵庫県が含まれたらサーバー側で拒否(jobは始まらない)');
      ok((await ng.text()).includes('兵庫県'), '直接: 拒否の理由に県名');
      const sent = await post({ pref: ['大阪府'], preset: 'stocsent', send_mode: 'direct', limit_stoc: '10' });
      eq([sent.status, ctx.jobs.started.length], [400, before], '送信成功済みの店は「直接」を選べない(サーバー側)');
      const dd = await post({ pref: ['大阪府', '京都府'], send_mode: 'direct', direct_days: '30' });
      eq(dd.status, 303, '直接: 開始');
      const spec = ctx.jobs.started[ctx.jobs.started.length - 1];
      ok(spec.args.includes('--direct') && spec.args[spec.args.indexOf('--min-days-since-sent-wh') + 1] === '30' && spec.args.includes('--with-page'), '直接: 引数に --direct・日数・専用ページ');
      eq([spec.meta.direct, spec.meta.withPage], [true, true], '直接: job の meta に direct: true');
      ok(/倉庫から直接/.test(spec.title), '直接: job のタイトル');
      const dj = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(dj.includes('倉庫から直接(営業管理には登録しません)'), '直接: 作業画面に「営業管理には登録しません」');
      const nd = await post({ pref: ['大阪府'], send_mode: 'direct', direct_days: '-1' });
      eq(nd.status, 400, '直接: 日数が不正');
      const st = await post({ pref: ['兵庫県'] });
      eq(st.status, 303, '営業管理経由(既定)は兵庫県も選べる');
      ok(!ctx.jobs.started[ctx.jobs.started.length - 1].args.includes('--direct') && !ctx.jobs.started[ctx.jobs.started.length - 1].meta.direct, '営業管理経由の引数・metaは今までどおり');
    }

    // 送信リストだけ作る(診断なし・倉庫から直接)
    {
      const page = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(page.includes('value="listonly"') && page.includes('送信リストだけ作る(診断なし・倉庫から直接)'), '画面: 送信リストだけ作るボタン');
      const before = ctx.jobs.started.length;
      const post = (o) => ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', action: 'listonly', _csrf: csrf, ...o }) });
      const ng = await post({ pref: ['大阪府', '兵庫県'] });
      eq([ng.status, ctx.jobs.started.length], [400, before], '送信リスト: 兵庫県はサーバー側で拒否(jobは始まらない)');
      const sp = await post({ pref: ['大阪府'], preset: 'stocsent' });
      eq([sp.status, ctx.jobs.started.length], [400, before], '送信リスト: 送信成功済みの店は拒否');
      const okp = await post({ pref: ['大阪府'], direct_days: '30' });
      eq(okp.status, 303, '送信リスト: 開始');
      const spec = ctx.jobs.started[ctx.jobs.started.length - 1];
      ok(spec.args.includes('--direct') && spec.args.includes('--no-scan') && !spec.args.includes('--with-page') && spec.args.includes('--form-found'), '送信リスト: 引数');
      eq([spec.meta.direct, spec.meta.listOnly, spec.meta.withPage], [true, true, false], '送信リスト: job の meta');
      const lj = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(lj.includes('診断なし・倉庫から直接。営業管理には登録していません。送信結果は毎時自動で倉庫に取り込まれます'), '送信リスト: 作業画面の文言');
    }

    // お店発見伝用([param3] に店IDを入れる)
    {
      const page = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(page.includes('name="param_shop_id"') && page.includes('お店発見伝用([param3] に店IDを入れる)') && page.includes('w123 のような店ID'), '画面: お店発見伝用のチェックと説明');
      ok(!/name="param_shop_id"[^>]*checked/.test(page), '画面: 初期はチェックなし');
      const post = (o) => ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', _csrf: csrf, pref: ['大阪府'], ...o }) });
      const last = () => ctx.jobs.started[ctx.jobs.started.length - 1];
      await post({ action: 'listonly', param_shop_id: '1' });
      ok(last().args.includes('--param3-shop-id') && last().meta.param3ShopId === true, 'お店発見伝用: チェックで --param3-shop-id が付く');
      const withJob = ctx.jobs.started.length;
      const jp = await (await ctx.req(BASE + '/jobs/' + withJob, { headers: { cookie } })).text();
      ok(jp.includes('[param3]: 店ID(本文のURLに &amp;id=[param3] を付けてください)'), 'お店発見伝用: 作業画面の注意');
      await post({ action: 'listonly' });
      ok(!last().args.includes('--param3-shop-id') && !last().meta.param3ShopId, 'お店発見伝用: チェックなしなら付かない');
      const jp0 = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(!jp0.includes('[param3]: 店ID'), 'お店発見伝用: チェックなしなら注意は出ない');
      await post({ action: 'listcount', param_shop_id: '1' });
      ok(!last().args.includes('--param3-shop-id'), 'お店発見伝用: 件数を数えるボタンでは付けない');
      await post({ action: 'make', param_shop_id: '1' });
      ok(!last().args.includes('--param3-shop-id'), 'お店発見伝用: CSVを作るでは付かない');
      await post({ action: 'scan', param_shop_id: '1' });
      ok(!last().args.includes('--param3-shop-id'), 'お店発見伝用: 診断して文面も作るでは付かない');
    }

    // 前に送れなかった店だけを送る(再送用)
    {
      const page = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(page.includes('name="only_failed"') && page.includes('前に送れなかった店だけを送る(再送用)') && page.includes('ふだんはチェックしません。前に送れなかった店はふだんのリストには入りません'), '画面: 再送用のチェックと説明');
      ok(!/name="only_failed"[^>]*checked/.test(page), '画面: 初期はチェックなし');
      const post = (o) => ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', _csrf: csrf, pref: ['大阪府'], ...o }) });
      const last = () => ctx.jobs.started[ctx.jobs.started.length - 1];
      await post({ action: 'listonly', only_failed: '1' });
      ok(last().args.includes('--only-failed') && last().meta.onlyFailed === true && last().title.includes('再送用'), '再送用: 送信リストだけ作る: --only-failed が付く');
      eq(last().form.only_failed, '1', '再送用: 条件の保存(戻るでも消えない)に含まれる');
      await post({ action: 'listcount', only_failed: '1' });
      ok(last().args.includes('--only-failed') && last().args.includes('--count-only') && last().meta.onlyFailed === true, '再送用: 件数を数える: --only-failed が付く');
      await post({ action: 'scan', send_mode: 'direct', only_failed: '1' });
      ok(last().args.includes('--only-failed') && last().args.includes('--direct') && last().meta.onlyFailed === true, '再送用: 診断(倉庫から直接): --only-failed が付く');
      const n = ctx.jobs.started.length;
      const st = await post({ action: 'scan', send_mode: 'stoc', only_failed: '1' });
      eq([st.status, ctx.jobs.started.length], [400, n], '再送用: 診断(営業管理経由)は止める(jobは始まらない)');
      const n2 = ctx.jobs.started.length;
      const ss = await post({ action: 'scan', preset: 'stocsent', nationwide: '1', pref: [], only_failed: '1' });
      eq([ss.status, ctx.jobs.started.length], [400, n2], '再送用: 送信成功済みの店(stocsent)は止める(jobは始まらない)');
      ok(buildStocSentScanArgs({ nationwide: '1', only_failed: '1' }, { exportDir, now: NOW }).error, '再送用: buildStocSentScanArgs はエラーを返す');
      const ss0 = await post({ action: 'scan', preset: 'stocsent', nationwide: '1', pref: [] });
      eq([ss0.status, ctx.jobs.started.length], [303, n2 + 1], '送信成功済みの店: チェックなしなら今までどおり始まる');
      ok(!last().args.includes('--only-failed'), '送信成功済みの店: 引数に --only-failed は付かない');
      for (const act of ['listonly', 'listcount']) {
        await post({ action: act });
        ok(!last().args.includes('--only-failed') && !last().meta.onlyFailed && !last().title.includes('再送用'), `再送用: チェックなしなら付かない(${act})`);
      }
      await post({ action: 'scan', send_mode: 'direct' });
      ok(!last().args.includes('--only-failed'), '再送用: 診断: チェックなしなら付かない');
      // 画面の復元はサーバーの判定(isChecked: '1'・'on'・'true'だけ真)と同じ。'0'・'false' では checked にしない
      for (const [v, want] of [['0', false], ['false', false], ['', false], ['1', true], ['on', true], ['true', true]]) {
        await post({ action: 'listcount', only_failed: v });
        const jid = ctx.jobs.started.length;
        const rp = await (await ctx.req(BASE + '/export?from=' + jid, { headers: { cookie } })).text();
        eq(/name="only_failed"[^>]*checked/.test(rp), want, `再送用: 保存された only_failed=「${v}」の復元(checked=${want})`);
      }
      // 作業画面: 再送用の注意と、除いた件数(件数を数える)
      const cj = await post({ action: 'listcount', only_failed: '1' });
      eq(cj.status, 303, '再送用: 件数を数える開始');
      const sp = last();
      const cd = path.join(ctx.exportDir, sp.meta.singleDir);
      fs.mkdirSync(cd, { recursive: true });
      fs.writeFileSync(path.join(cd, 'result.json'), JSON.stringify({ dryRun: true, listOnly: true, countOnly: true, onlyFailed: true, failedExcluded: 0, count: 5, limit: 0, available: 5, byPref: [['大阪府', 5]], batches: [] }));
      const jp = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(jp.includes('再送用です(前に送れなかった店だけを数えています)') && jp.includes('前に送れなかったので除いた店: 0件'), '再送用: 件数の作業画面');
      fs.writeFileSync(path.join(cd, 'result.json'), JSON.stringify({ dryRun: true, listOnly: true, countOnly: true, failedExcluded: 706, count: 5, limit: 0, available: 5, byPref: [['大阪府', 5]], batches: [] }));
      const jp2 = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
      ok(jp2.includes('前に送れなかったので除いた店: 706件') && !jp2.includes('再送用です'), 'ふだん: 除いた件数を出す・再送用の注意は出ない');
      // 送信リストを作ったとき(送信リストだけ作る・診断あり)の結果画面にも出す
      for (const [act, extra, label] of [['listonly', {}, '送信リストだけ作る'], ['scan', { send_mode: 'direct' }, '診断あり']]) {
        for (const of of [true, false]) {
          await post({ action: act, ...extra, ...(of ? { only_failed: '1' } : {}) });
          const sp2 = last();
          const d2 = path.join(ctx.exportDir, sp2.meta.singleDir);
          fs.mkdirSync(d2, { recursive: true });
          fs.writeFileSync(path.join(d2, 'result.json'), JSON.stringify({ dryRun: false, direct: true, listOnly: act === 'listonly', ...(of ? { onlyFailed: true } : {}), failedExcluded: 706, count: 1, batches: [] }));
          const h = await (await ctx.req(BASE + '/jobs/' + ctx.jobs.started.length, { headers: { cookie } })).text();
          ok(h.includes('前に送れなかったので除いた店: 706件'), `${label}: 結果画面に除いた件数(再送用=${of})`);
          eq(h.includes('再送用です'), of, `${label}: 再送用の注意は再送用のときだけ(再送用=${of})`);
          fs.rmSync(d2, { recursive: true, force: true }); // 後続のテストが同じ秒のフォルダ名を使うので片付ける
        }
      }
    }

    // 送れる件数を数える(記録しない)
    {
      const page = await (await ctx.req(BASE + '/export', { headers: { cookie } })).text();
      ok(page.includes('value="listcount"') && page.includes('送れる件数を数える(記録しない)') && page.includes('送信リストだけ作ると同じ条件で、送れる件数を県ごとに数えます。送信履歴には記録せず、CSVも使いません。'), '画面: 送れる件数を数えるボタンと説明');
      const before = ctx.jobs.started.length;
      const post = (o) => ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', action: 'listcount', _csrf: csrf, ...o }) });
      const ng = await post({ pref: ['大阪府', '兵庫県'] });
      eq([ng.status, ctx.jobs.started.length], [400, before], '件数: 兵庫県は拒否(jobは始まらない)');
      const ng6 = await post({ pref: ['兵庫県', '岡山県', '徳島県', '香川県', '愛媛県', '高知県'] });
      eq([ng6.status, ctx.jobs.started.length], [400, before], '件数: 6県は拒否');
      const okp = await post({ pref: ['大阪府', '京都府'], limit: '3000', direct_days: '30' });
      eq(okp.status, 303, '件数: 開始');
      const spec = ctx.jobs.started[ctx.jobs.started.length - 1];
      ok(spec.args.includes('--dry-run') && spec.args.includes('--count-only') && spec.args.includes('--no-scan') && spec.args.includes('--direct') && spec.args.includes('--form-found'), '件数: 引数に --dry-run --no-scan --direct');
      eq(spec.args[spec.args.indexOf('--limit') + 1], '3000', '件数: 上限はそのまま渡す');
      eq([spec.meta.listOnly, spec.meta.dryRun, spec.meta.countOnly], [true, true, true], '件数: job の meta');
      // 送信リストだけ作る側には --dry-run が付かない
      await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ preset: 'b2b', action: 'listonly', _csrf: csrf, pref: ['大阪府'] }) });
      const lo = ctx.jobs.started[ctx.jobs.started.length - 1];
      ok(!lo.args.includes('--dry-run') && !lo.meta.countOnly, '送信リストだけ作る: --dry-run なし・countOnly なし');
      // 作業画面: 県ごとの表・合計・注意書き。CSVのリンクは出さない
      const cj = ctx.jobs.started.length - 1;
      const cd = path.join(ctx.exportDir, spec.meta.singleDir);
      fs.mkdirSync(cd, { recursive: true });
      fs.writeFileSync(path.join(cd, 'send_DRYRUN.csv'), 'x');
      fs.writeFileSync(path.join(cd, 'まとめ.txt'), 'まとめ');
      fs.writeFileSync(path.join(cd, 'result.json'), JSON.stringify({ dryRun: true, listOnly: true, count: 3000, limit: 3000, available: 4321, byPref: [['大阪府', 3000], ['京都府', 1321]], batches: [{ code: 'DRYRUN', count: 3000, file: 'send_DRYRUN.csv' }] }));
      const jp = await (await ctx.req(BASE + '/jobs/' + cj, { headers: { cookie } })).text();
      ok(jp.includes('都道府県') && jp.includes('送れる件数') && jp.includes('大阪府') && jp.includes('>3000<') && jp.includes('京都府') && jp.includes('>1321<') && jp.includes('合計 4321社'), '件数: 作業画面に県ごとの表と合計');
      ok(jp.includes('数えただけです(記録していません)。送るときは『送信リストだけ作る』を押してください'), '件数: 注意書き');
      fs.writeFileSync(path.join(cd, '要確認_freedial.csv'), 'x');
      const dl = (f) => ctx.req(BASE + '/exports/' + spec.meta.singleDir + '/' + encodeURIComponent(f), { headers: { cookie } });
      eq([(await dl('send_DRYRUN.csv')).status, (await dl('要確認_freedial.csv')).status, (await dl('確認用.csv')).status], [404, 404, 404], '件数: count_ フォルダの送信CSV類は渡さない(残っていても)');
      eq([(await dl('result.json')).status, (await dl('まとめ.txt')).status], [200, 200], '件数: result.json とまとめ.txt は渡す');
      ok(!jp.includes('send_DRYRUN.csv') && !jp.includes('送信ツール用CSV') && !jp.includes('まとめ.txt'), '件数: 送信CSVのリンクは出さない');
      ok(/^count_\d{8}-\d{6}-[0-9a-f]{4}$/.test(spec.meta.singleDir) && spec.meta.singleDir !== lo.meta.singleDir, '件数: フォルダ名は count_ で、送信リストのフォルダと別');
    }

    // グループ別ファイル(診断して文面も作る)
    const scanPost =await ctx.req(BASE + '/export', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ pref: ['兵庫県'], preset: 'b2b', action: 'scan', _csrf: csrf }) });
    eq(scanPost.status, 303, '診断開始');
    const scanSpec = ctx.jobs.started[ctx.jobs.started.length - 1];
    const scanJobId = ctx.jobs.started.length;
    const gdName = scanSpec.meta.singleDir;
    scanSpec.meta.groupDir = gdName; // 旧形式のグループファイルも同じフォルダにあるものとして画面表示を確認する
    ok(/^b2b_\d{8}-\d{6}$/.test(gdName) && scanSpec.args.includes('--single-out') && scanSpec.args.includes('--out'), '診断: --single-out と --out');
    ok(scanSpec.args[scanSpec.args.indexOf('--single-out') + 1] === path.join(ctx.exportDir, gdName), '診断: group-out は設定フォルダ内');
    const gd = path.join(ctx.exportDir, gdName);
    fs.mkdirSync(gd);
    fs.writeFileSync(path.join(gd, 'group_mixed_2件.csv'), '\uFEFFstore_id\r\n1\r\n');
    fs.writeFileSync(path.join(gd, 'group_mixed_2件_確認用.csv'), '\uFEFFstore_id\r\n1\r\n');
    fs.writeFileSync(path.join(gd, 'group_mixed_本文.txt'), 'ご担当者様 <テスト>\n本文です\n');
    fs.writeFileSync(path.join(gd, 'group_mixed_本文_短縮.txt'), '短縮');
    fs.writeFileSync(path.join(gd, 'group_mixed_件名.txt'), '1. 件名');
    fs.writeFileSync(path.join(gd, 'まとめ.txt'), 'まとめ');
    // 単一本文
    const CODE = 'sender_20261026_010203_ab12';
    fs.writeFileSync(path.join(gd, `send_${CODE}.csv`), '\uFEFF送信先URL\r\n');
    fs.writeFileSync(path.join(gd, 'send_DRYRUN.csv'), 'x');
    fs.writeFileSync(path.join(gd, 'send_WD-MIXED-20261025.csv'), 'x');
    fs.writeFileSync(path.join(gd, 'send_sender_20261026_010203_AB12.csv'), 'x');
    fs.writeFileSync(path.join(gd, '確認用.csv'), '\uFEFFstore_id\r\n');
    fs.writeFileSync(path.join(gd, '本文.txt'), '[company]\n<単一本文>\n');
    fs.writeFileSync(path.join(gd, 'result.json'), JSON.stringify({ dryRun: false, count: 7, batches: [{ code: CODE, count: 7, file: `send_${CODE}.csv` }, { code: 'WD-MIXED-20261025', count: 1 }, { code: 'sender_x', count: 1 }] }));
    fs.writeFileSync(path.join(gd, 'secret.txt'), 'x');
    fs.writeFileSync(path.join(gd, 'group_Bad_1件.csv'), 'x');
    fs.writeFileSync(path.join(ctx.exportDir, 'outside.txt'), 'x');
    const jp = await (await ctx.req(BASE + '/jobs/' + scanJobId, { headers: { cookie } })).text();
    ok(jp.includes('group_mixed_2件.csv') && jp.includes('group_mixed_2件_確認用.csv') && jp.includes('readonly') && jp.includes('コピー') && jp.includes('ご担当者様 &lt;テスト&gt;'), 'ジョブ画面: グループ・textarea・コピー・エスケープ');
    ok(!jp.includes('secret.txt') && !jp.includes('group_Bad'), 'ジョブ画面: 不正名は出さない');
    ok(jp.includes(CODE) && jp.includes(`send_${CODE}.csv`) && jp.includes('確認用.csv') && jp.includes('&lt;単一本文&gt;') && jp.includes('id="singlebody"') && jp.includes('登録したバッチコード'), 'ジョブ画面: 単一本文・STOCバッチコード・コピー');
    ok(!jp.includes('WD-MIXED') && !jp.includes('AB12') && !jp.includes('send_DRYRUN.csv'), 'ジョブ画面: 不正・未記載のバッチは出さない');
    ok((await (await ctx.req(BASE + '/export', { headers: { cookie } })).text()).includes(gdName), '取り出し画面: グループフォルダ一覧');
    const gu = (d, f) => BASE + '/exports/' + d + '/' + encodeURIComponent(f);
    const g1 = await ctx.req(gu(gdName, 'group_mixed_本文.txt'), { headers: { cookie } });
    eq(g1.status, 200, 'グループ本文DL');
    eq(g1.headers.get('content-type'), 'text/plain; charset=UTF-8', 'txtはtext/plain UTF-8');
    ok(/^attachment; /.test(g1.headers.get('content-disposition')), 'txtはattachment');
    eq((await ctx.req(gu(gdName, 'group_mixed_2件.csv'), { headers: { cookie } })).headers.get('content-type'), 'text/csv; charset=UTF-8', 'csvはUTF-8');
    eq((await ctx.req(gu(gdName, 'group_mixed_2件_確認用.csv'), { headers: { cookie } })).headers.get('content-type'), 'text/csv; charset=UTF-8', '確認用csvもDLできる');
    eq((await ctx.req(gu(gdName, 'まとめ.txt'), { headers: { cookie } })).status, 200, 'まとめDL');
    const s1 = await ctx.req(gu(gdName, `send_${CODE}.csv`), { headers: { cookie } });
    eq([s1.status, s1.headers.get('content-type')], [200, 'text/csv; charset=UTF-8'], '送信CSVのDL');
    eq((await ctx.req(gu(gdName, '確認用.csv'), { headers: { cookie } })).status, 200, '確認用DL');
    eq((await ctx.req(gu(gdName, '本文.txt'), { headers: { cookie } })).status, 200, '単一本文DL');
    eq((await ctx.req(gu(gdName, 'send_DRYRUN.csv'), { headers: { cookie } })).status, 200, 'DRYRUN送信CSVのDL');
    for (const bad of ['send_WD-MIXED-20261025.csv', 'send_sender_20261026_010203_AB12.csv', 'send_sender_20261026_010203_ab12.txt', 'send_.csv', 'send_DRYRUN-100.csv']) {
      eq((await ctx.req(gu(gdName, bad), { headers: { cookie } })).status, 404, '送信CSV名の厳格化: ' + bad);
    }
    for (const [d, f] of [[gdName, 'secret.txt'], [gdName, 'group_Bad_1件.csv'], [gdName, '..%2Foutside.txt'], [gdName, '%2e%2e%2foutside.txt'], [gdName, 'group_mixed_本文.txt%00'],
      ['..', 'outside.txt'], ['b2b_20261025', 'まとめ.txt'], ['b2b_20990101-000000', 'まとめ.txt'], ['%2e%2e', 'まとめ.txt'], [gdName, 'group_mixed_本文.csv']]) {
      const r = await ctx.req(BASE + '/exports/' + d + '/' + (f.includes('%') ? f : encodeURIComponent(f)), { headers: { cookie } });
      eq(r.status, 404, 'グループDL拒否: ' + d + '/' + f);
    }
    // シンボリックリンクは拒否
    try {
      fs.symlinkSync(path.join(ctx.exportDir, 'outside.txt'), path.join(gd, 'group_cms_件名.txt'));
      eq((await ctx.req(gu(gdName, 'group_cms_件名.txt'), { headers: { cookie } })).status, 404, 'シンボリックリンクは拒否');
    } catch (e) { if (e.code !== 'EPERM') throw e; }
    eq((await ctx.req(gu(gdName, 'group_mixed_本文.txt'))).status, 302, '未ログインはグループDL不可');

    // アップロード
    const goodCsv = Buffer.from('屋号,業種\nA,B\n');
    let mp = multipart([['_csrf', csrf]], [['gmp_兵庫県_20261024.csv', goodCsv]]);
    let up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 303, 'CSVアップロード成功');
    const imp = ctx.jobs.started[ctx.jobs.started.length - 1];
    eq([imp.args[0], imp.args[1], imp.args[3], imp.args[4]], ['cli/warehouse-import.js', '--root', '--pattern', 'gmp_*.csv'], '取り込みの引数');
    ok(!imp.args.includes('--dry-run'), 'ドライランなし');
    const dir = imp.args[2];
    ok(dir.startsWith(ctx.uploadDir + path.sep) && /\/\d{8}-\d{6}$/.test(dir), '保存先は日時フォルダ');
    ok(fs.existsSync(path.join(dir, 'gmp_兵庫県_20261024.csv')), '日本語名で保存');
    // ドライラン + 名前に ../ を入れても外へ出ない
    mp = multipart([['_csrf', csrf], ['dry_run', '1']], [['../../evil/gmp_x.csv', goodCsv]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 303, 'パス付き名は基本名だけ使う');
    const imp2 = ctx.jobs.started[ctx.jobs.started.length - 1];
    ok(imp2.args.includes('--dry-run'), 'ドライラン指定');
    ok(fs.existsSync(path.join(imp2.args[2], 'gmp_x.csv')) && !fs.existsSync(path.join(ctx.uploadDir, '..', 'evil')), '外に出ない');
    // CSRFなしのアップロード
    const before = fs.readdirSync(ctx.uploadDir).length;
    mp = multipart([['_csrf', 'bad']], [['gmp_a.csv', goodCsv]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 403, 'アップロードもCSRF必須'); eq(fs.readdirSync(ctx.uploadDir).length, before, 'CSRF不正なら保存しない');
    // 拡張子違い・名前違い
    mp = multipart([['_csrf', csrf]], [['gmp_a.exe', goodCsv]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 400, '.exeは拒否');
    mp = multipart([['_csrf', csrf]], [['nagasaki.csv', goodCsv]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 400, 'gmp_以外のCSVは拒否');
    // ZIP
    const startedBefore = ctx.jobs.started.length;
    mp = multipart([['_csrf', csrf]], [['all.zip', makeZip([['x/gmp_a.csv', goodCsv], ['x/list.csv', goodCsv]])]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 303, 'ZIPアップロード成功');
    const zdirUp = ctx.jobs.started[ctx.jobs.started.length - 1].args[2];
    eq(fs.readdirSync(zdirUp), ['gmp_a.csv'], 'ZIPはgmp_*.csvだけ展開しzip自体は消す');
    // zip-slip
    const dirsBefore = fs.readdirSync(ctx.uploadDir).length;
    mp = multipart([['_csrf', csrf]], [['evil.zip', makeZip([['../../evil.csv', goodCsv]])]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 400, 'zip-slipは拒否');
    eq(ctx.jobs.started.length, startedBefore + 1, 'zip-slipでは作業を始めない');
    eq(fs.readdirSync(ctx.uploadDir).length, dirsBefore, 'zip-slipの残骸を消す');
    // 実行中のアップロードは断って片付け
    ctx.jobs.setBusy(true);
    const d2 = fs.readdirSync(ctx.uploadDir).length;
    mp = multipart([['_csrf', csrf]], [['gmp_b.csv', goodCsv]]);
    up = await ctx.req(BASE + '/import', { method: 'POST', headers: { cookie, ...mp.headers }, body: mp.body });
    eq(up.status, 409, '実行中のアップロードは409'); eq(fs.readdirSync(ctx.uploadDir).length, d2, '断ったら保存物を消す');
    ctx.jobs.setBusy(false);

    // ログイン回数制限(別IPで)
    const ip = '203.0.113.10';
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const r = await ctx.req(BASE + '/login', { method: 'POST', headers: URLENC, body: form({ password: 'x' + i }) });
      last = r.status;
    }
    eq(last, 429, '失敗が続くと429');
    const right = await ctx.req(BASE + '/login', { method: 'POST', headers: URLENC, body: form({ password: PASS }) });
    eq(right.status, 429, '制限中は正しい合言葉でも429');
    void ip;
  } finally {
    ctx.server.close();
  }

  // ログイン後に最初に開く「状況」は、集計を待たずに表示される(集計が終わらなくても即表示)
  for (const withSaved of [true, false]) {
    let release; const gate = new Promise((r) => { release = r; });
    let started = 0;
    const saved = { total: 9, rows: [{ prefecture: '保存県', total: 9, web: 1, linked: 1, form: 1, sizeChecked: 0, small: 0, large: 0 }], sizeAvailable: true };
    const rows = withSaved ? { status: { value: saved, at: new Date(2026, 10, 12, 9, 5).getTime() } } : {};
    const statsStore = { async readAll() { return rows; }, async write() { return true; } };
    const c = await boot({
      autoRefresh: true, statsStore, now: () => new Date(2026, 10, 12, 9, 30), // 保存時刻(9:05)から25分後に固定
      queryStats: async () => { started++; await gate; return saved; },
    });
    try {
      const { cookie } = await login(c);
      const t0 = Date.now();
      const first = await c.req(BASE + '/', { headers: { cookie } }); // ログイン直後の 303 の行き先
      const html = await first.text();
      ok(Date.now() - t0 < 2000, '集計が終わらなくても状況がすぐ表示される(withSaved=' + withSaved + ')');
      eq(first.status, 200, '状況は200');
      ok(c.r.statsRefresher.isRunning() && started === 1, '集計は裏で1回だけ走っている');
      if (withSaved) ok(html.includes('保存県') && html.includes('9時05分 時点の集計'), '再起動直後: 保存済みの前回の結果と時点を表示する');
      else ok(html.includes('集計中です'), '結果がまだ無ければ「集計中です」を表示する');
      await c.req(BASE + '/', { headers: { cookie } });
      eq(started, 1, '画面を開き直しても集計は増えない');
    } finally {
      release();
      while (c.r.statsRefresher.isRunning()) await new Promise((r) => setTimeout(r, 5));
      c.r.statsRefresher.stop();
      c.server.close();
    }
  }

  // 集計が失敗したとき: 前回の結果が無ければ「前回の結果を表示」とは出さず、あれば出す
  {
    let fail = true;
    const saved = { total: 2, rows: [{ prefecture: '前回県', total: 2, web: 0, linked: 0, form: 0, sizeChecked: 0, small: 0, large: 0 }], sizeAvailable: true };
    const c = await boot({ queryStats: async () => { if (fail) throw new Error('db down'); return saved; } });
    const origErr = console.error; console.error = () => {};
    try {
      const { cookie } = await login(c);
      const csrf = await csrfOf(c, cookie);
      const refresh = async () => { await c.req(BASE + '/stats/refresh', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ back: 'status', _csrf: csrf }) }); while (c.r.statsRefresher.isRunning()) await new Promise((r) => setTimeout(r, 5)); };
      await refresh();
      const h1 = await (await c.req(BASE + '/', { headers: { cookie } })).text();
      ok(h1.includes('読み込めませんでした') && !h1.includes('前回の結果を表示しています'), '初回の集計が失敗: 失敗を表示し、「前回の結果」とは出さない');
      fail = false; await refresh();
      fail = true; await refresh();
      const h2 = await (await c.req(BASE + '/', { headers: { cookie } })).text();
      ok(h2.includes('前回県') && h2.includes('前回の結果を表示しています'), '2回目以降の失敗: 前回の結果を残して表示する');
    } finally { console.error = origErr; c.server.close(); }
  }

  // ---- 自動取り込みの記録・待ちファイル・「もう一度取り込む」 ----
  {
    const c = await boot();
    try {
      const { cookie } = await login(c);
      const csrf = await csrfOf(c, cookie);
      const now = Date.now();
      const put = (rel, body, ageMin) => { const f = path.join(c.inboxDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); const t = new Date(now - ageMin * 60000); fs.utimesSync(f, t, t); return f; };
      put('note/gmp_osaka_20261217-135015.csv', 'a,b\n1,2\n', 30);
      put('stoc/gmp_奈良県_20261218-031308.csv', 'a,b\n', 1); // 届いたばかり
      put('stoc/.tmp_gmp_hyogo_x.csv', 'zzz', 60);          // 送信中(ドット始まり)は出さない
      put('_error/note__gmp_kyoto_20261219-010101.csv', 'x', 90);
      put('_error/toc__gmp_shiga_20261219-020202.csv', 'y', 80);
      fs.mkdirSync(path.dirname(c.inboxLog), { recursive: true });
      const recs = [];
      for (let i = 0; i < 60; i++) recs.push(JSON.stringify({ startedAt: new Date(now - (60 - i) * 60000).toISOString(), pc: 'note', file: `gmp_osaka_${1000 + i}.csv`, ok: i !== 59, rows: 1000 + i, cid: 900, inserted: 7, errors: i === 59 ? 1 : 0, reason: i === 59 ? '取り込みでエラー 1件' : '' }));
      fs.writeFileSync(c.inboxLog, recs.join('\n') + '\nこわれた行\n');
      const html = await (await c.req(BASE + '/import', { headers: { cookie } })).text();
      ok(html.includes('自動取り込みの記録'), '取り込み画面に「自動取り込みの記録」の節がある');
      ok(html.includes('食べログ・HPBの掲載') && html.includes('1,234件') && html.includes('直近7日で初めて見つかった掲載 56件') && html.includes('まだしていません') && html.includes('warehouse_migrate_016.sql'), '食べログ・HPBの掲載の集計と、名寄せがまだの表示');
      ok(html.includes('<th>種類</th>') && html.includes('<td>GBP</td>'), '種類の列');
      ok(html.includes('gmp_osaka_20261217-135015.csv') && html.includes('大阪府'), '待ちファイル: 名前と県(ローマ字から)');
      ok(html.includes('gmp_奈良県_20261218-031308.csv') && html.includes('届いたばかり'), '待ちファイル: 日本語名・届いたばかりの表示');
      ok(!html.includes('.tmp_gmp_hyogo_x.csv'), '待ちファイル: ドット始まりは出さない');
      ok(html.includes('取り込み待ち(2件)'), '待ちファイル: 件数');
      ok(html.includes('gmp_kyoto_20261219-010101.csv') && html.includes('gmp_shiga_20261219-020202.csv') && html.includes('取り込みに失敗したファイル(2件)'), '失敗したファイルの一覧');
      ok((html.match(/もう一度取り込む/g) || []).length >= 2, '「もう一度取り込む」ボタン');
      ok(html.includes('直近50件') && html.includes('gmp_osaka_1059.csv') && html.includes('gmp_osaka_1010.csv') && !html.includes('gmp_osaka_1009.csv'), '記録は直近50件だけ(新しい順・壊れた行は飛ばす)');
      ok(html.includes('失敗(取り込みでエラー 1件)'), '記録: 失敗の状態と理由');
      ok(html.indexOf('gmp_osaka_1059.csv') < html.indexOf('gmp_osaka_1058.csv'), '記録は新しい順');

      const retry = (name, token) => c.req(BASE + '/inbox/retry', { method: 'POST', headers: { ...URLENC, cookie }, body: form({ name, ...(token === null ? {} : { _csrf: token || csrf }) }) });
      let r = await retry('note__gmp_kyoto_20261219-010101.csv', null);
      eq(r.status, 403, 'もう一度取り込む: CSRFなしは403');
      ok(fs.existsSync(path.join(c.inboxDir, '_error/note__gmp_kyoto_20261219-010101.csv')), 'CSRFなしでは動かさない');
      r = await retry('note__gmp_kyoto_20261219-010101.csv', 'deadbeef');
      eq(r.status, 403, 'もう一度取り込む: CSRFが違えば403');
      for (const bad of ['../note__gmp_x.csv', 'note__../gmp_x.csv', 'note__gmp_a/b.csv', '../../etc/passwd', 'note__gmp_a\\b.csv', '.note__gmp_a.csv', 'note__.tmp_gmp_a.csv', 'note__gmp_a.txt', 'gmp_kyoto_20261219-010101.csv', '_done__gmp_a.csv', 'NOTE__gmp_a.csv', '']) {
        r = await retry(bad);
        eq(r.status, 400, 'もう一度取り込む: 不正な名前は拒否 ' + JSON.stringify(bad));
      }
      ok(fs.existsSync(path.join(c.inboxDir, '_error/note__gmp_kyoto_20261219-010101.csv')), '拒否した間は _error のまま');
      r = await retry('note__gmp_nothere.csv');
      eq(r.status, 400, 'もう一度取り込む: ないファイルは400');
      r = await retry('note__gmp_kyoto_20261219-010101.csv');
      eq(r.status, 200, 'もう一度取り込む: 成功');
      const after = await r.text();
      ok(after.includes('次の自動取り込み'), '成功のお知らせ');
      ok(!fs.existsSync(path.join(c.inboxDir, '_error/note__gmp_kyoto_20261219-010101.csv')) && fs.existsSync(path.join(c.inboxDir, 'note/gmp_kyoto_20261219-010101.csv')), '_error から <PC名>/ に戻る');
      ok(after.includes('取り込み待ち(3件)') && after.includes('取り込みに失敗したファイル(1件)'), '戻したあとの件数');
      // 戻し先に同名があれば上書きしない
      put('_error/note__gmp_kyoto_20261219-010101.csv', 'again', 5);
      r = await retry('note__gmp_kyoto_20261219-010101.csv');
      eq(r.status, 200, '同名があっても戻せる');
      eq(fs.readFileSync(path.join(c.inboxDir, 'note/gmp_kyoto_20261219-010101.csv'), 'utf8'), 'x', '同名のファイルは上書きしない');
      ok(fs.existsSync(path.join(c.inboxDir, 'note/gmp_kyoto_20261219-010101_2.csv')), '別の名前(_2)で戻す');
      // ログインしていないPOSTは401
      const anon = await c.req(BASE + '/inbox/retry', { method: 'POST', headers: URLENC, body: form({ name: 'toc__gmp_shiga_20261219-020202.csv', _csrf: csrf }) });
      eq(anon.status, 401, 'ログインなしの「もう一度取り込む」は401');
      // 受け取りフォルダの外(シンボリックリンク)は戻さない
      fs.writeFileSync(path.join(tmp, 'outside.csv'), 'secret');
      fs.symlinkSync(path.join(tmp, 'outside.csv'), path.join(c.inboxDir, '_error/toc__gmp_link.csv'));
      r = await retry('toc__gmp_link.csv');
      eq(r.status, 400, 'リンクは戻さない');
    } finally { c.server.close(); }
  }

  // Secure: プロキシ越しのhttps(X-Forwarded-Proto)のとき
  {
    const app = express();
    app.set('trust proxy', 'loopback');
    registerAdminWarehouse(app, { password: PASS, allowIps: '203.0.113.10', secret: 's', jobs: fakeJobs(), uploadDir: tmp, exportDir: tmp });
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const res = await fetch(`http://127.0.0.1:${s.address().port}${BASE}/login`, { method: 'POST', redirect: 'manual', headers: { ...URLENC, 'X-Real-IP': '203.0.113.10', 'X-Forwarded-Proto': 'https' }, body: form({ password: PASS }) });
    ok(/; Secure/.test(res.headers.get('set-cookie') || ''), 'https越しはSecure');
    s.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`admin: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
