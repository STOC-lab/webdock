'use strict';
/**
 * お店発見伝の無料掲載申込の取り込み(src/omiseniListing.js・cli/import-omiseni-listings.js)のテスト。DB・ネットワーク不要(偽の応答・偽の接続)。
 *   確かめること: 電話の数字化(全角・ハイフン・+81) / フリーダイヤル・桁数の除外 / source_id / id一致 / 電話一致(1店) / 複数一致 / 0店 /
 *   60日より前の送信は対象外 / 応答JSONの検証 / next_since のくり返しと重複 / 引数 / 表がないときは止まる
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const OL = require('../src/omiseniListing');
const CLI = require('../cli/import-omiseni-listings');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

(async () => {
  // ---- 電話の数字化 ----
  eq(OL.phoneDigits('079-123-4567'), '0791234567', '数字化: ハイフン');
  eq(OL.phoneDigits('０７９（１２３）４５６７'), '0791234567', '数字化: 全角・括弧');
  eq(OL.phoneDigits(' 090 1234 5678 '), '09012345678', '数字化: 空白');
  eq(OL.phoneDigits('+81 90-1234-5678'), '09012345678', '数字化: +81');
  eq(OL.phoneDigits('＋８１ ７９-１２３-４５６７'), '0791234567', '数字化: 全角の+81');
  eq(OL.phoneDigits('+81 (0)90-1234-5678'), '09012345678', '数字化: +81 (0)');
  eq(OL.phoneDigits(null), '', '数字化: null');
  ok(OL.isMatchablePhone('0791234567'), '10桁は使える');
  ok(OL.isMatchablePhone('09012345678'), '11桁は使える');
  ok(!OL.isMatchablePhone('791234567'), '9桁は使わない');
  ok(!OL.isMatchablePhone('079123456789'), '12桁は使わない');
  ok(!OL.isMatchablePhone(''), '空は使わない');
  ok(!OL.isMatchablePhone('0120123456'), '0120 は使わない');
  ok(!OL.isMatchablePhone('0800123456'), '0800 は使わない');
  ok(!OL.isMatchablePhone('0570123456'), '0570 は使わない');
  eq(OL.shopPhoneNumbers('079-111-2222 / 090-3333-4444、0120-123-456, 079-111-2222'), ['0791112222', '09033334444'], '店の電話欄: 分けて数字化・フリーダイヤルと重複を除く');
  eq(OL.shopPhoneNumbers('079-111-2222,079-222-3333,079-333-4444').length, 3, '店の電話欄: 3つ目以降も使う');

  // ---- source_id ----
  eq(OL.parseSourceId('w123'), 123, 'source_id: w123');
  eq(OL.parseSourceId(' w7 '), 7, 'source_id: 空白');
  eq(OL.parseSourceId('w0'), null, 'source_id: w0 は店IDではない');
  eq(OL.parseSourceId('W123'), null, 'source_id: 大文字は不可');
  eq(OL.parseSourceId('w12a'), null, 'source_id: 英字まじり');
  eq(OL.parseSourceId('w1234567890123'), null, 'source_id: 13桁以上');
  eq(OL.parseSourceId(null), null, 'source_id: null');
  eq(OL.parseSourceId('form1130'), null, 'source_id: form1130');

  // ---- 日時 ----
  eq(OL.isoToJst('2026-11-27T15:00:00Z'), '2026-11-28 00:00:00', '日時: UTC→JST');
  eq(OL.isoToJst('2026-11-27T15:00:00.123Z'), '2026-11-28 00:00:00', '日時: ミリ秒');
  eq(OL.isoToJst('2026-11-27T15:00:00'), '2026-11-28 00:00:00', '日時: zone なしは UTC');
  eq(OL.isoToJst('2026-11-28T00:00:00+09:00'), '2026-11-28 00:00:00', '日時: +09:00');
  eq(OL.isoToJst('きのう'), null, '日時: 読めない');
  eq(OL.minusDays('2026-11-30 12:00:00', 60), '2026-10-01 12:00:00', '60日前');

  // ---- 判定 ----
  const A = '2026-11-30 10:00:00'; // 申込日時
  const shopsHave = new Set([100, 200, 300]);
  const mk = (rows, latest = {}) => ({
    hasShop: (id) => shopsHave.has(id),
    latestSendBefore: (id) => latest[id] || null,
    phoneIndex: OL.buildPhoneIndex(rows),
  });
  const L = (o) => Object.assign({ applied_at: A, source_id: null, phone_digits: '0791234567' }, o);
  // (a) id 一致
  eq(OL.decideMatch(L({ source_id: 'w100' }), mk([], { 100: { sendId: 55 } })), { kind: 'id', shopId: 100, sendId: 55 }, 'id一致: 最新の送信つき');
  eq(OL.decideMatch(L({ source_id: 'w100' }), mk([])), { kind: 'id', shopId: 100, sendId: null }, 'id一致: 送信が無くても id で一致');
  // 店が倉庫にない id → 電話へ
  const idx1 = [{ shop_id: 200, send_id: 7, sent_at: '2026-11-20 09:00:00', phone: '079-123-4567' }];
  eq(OL.decideMatch(L({ source_id: 'w999' }), mk(idx1)), { kind: 'phone', shopId: 200, sendId: 7 }, '店IDが倉庫になければ電話で判定');
  // id が優先(電話が別の店でも id)
  eq(OL.decideMatch(L({ source_id: 'w100' }), mk(idx1)).shopId, 100, 'id が電話より優先');
  // (b) 電話一致1店
  eq(OL.decideMatch(L(), mk(idx1)), { kind: 'phone', shopId: 200, sendId: 7 }, '電話一致: 1店');
  // 同じ店への送信が複数 → 最新の送信、1店として数える
  const idxTwo = idx1.concat([{ shop_id: 200, send_id: 9, sent_at: '2026-11-25 09:00:00', phone: '079-123-4567' }]);
  eq(OL.decideMatch(L(), mk(idxTwo)), { kind: 'phone', shopId: 200, sendId: 9 }, '同じ店に2回送信: 最新の送信で1店');
  // 複数番号の店
  const idxMulti = [{ shop_id: 300, send_id: 8, sent_at: '2026-11-20 09:00:00', phone: '06-1111-2222 / 079-123-4567' }];
  eq(OL.decideMatch(L(), mk(idxMulti)).shopId, 300, '店の電話欄の2つ目と一致');
  // 全角・+81 の申込電話
  eq(OL.decideMatch(L({ phone_digits: OL.phoneDigits('+81 79-123-4567') }), mk(idx1)).kind, 'phone', '申込が +81 でも一致');
  // 複数一致
  const idx2 = idx1.concat([{ shop_id: 300, send_id: 8, sent_at: '2026-11-21 09:00:00', phone: '0791234567' }]);
  eq(OL.decideMatch(L(), mk(idx2)), { kind: 'multi', count: 2, note: '電話が複数の店と一致(2店)' }, '複数一致: 保留と理由');
  // 0店
  eq(OL.decideMatch(L({ phone_digits: '0799999999' }), mk(idx1)), { kind: 'none' }, '0店: 何もしない');
  // 60日より前の送信は対象外(61日前)・ちょうど60日前は対象
  const old = [{ shop_id: 200, send_id: 7, sent_at: '2026-09-30 09:59:59', phone: '0791234567' }];
  eq(OL.decideMatch(L(), mk(old)).kind, 'none', '61日前の送信は対象外');
  const edge = [{ shop_id: 200, send_id: 7, sent_at: '2026-10-01 10:00:00', phone: '0791234567' }];
  eq(OL.decideMatch(L(), mk(edge)).kind, 'phone', 'ちょうど60日前は対象');
  // 申込より後の送信は対象外
  const after = [{ shop_id: 200, send_id: 7, sent_at: '2026-11-30 10:00:01', phone: '0791234567' }];
  eq(OL.decideMatch(L(), mk(after)).kind, 'none', '申込より後の送信は対象外');
  // 古い送信の店と新しい送信の店 → 窓の中は1店だけ
  eq(OL.decideMatch(L(), mk(old.concat([{ shop_id: 300, send_id: 8, sent_at: '2026-11-01 00:00:00', phone: '0791234567' }]))).shopId, 300, '窓の外の店は数えない(窓の中の1店)');
  // フリーダイヤルの申込は照合しない
  const fd = [{ shop_id: 200, send_id: 7, sent_at: '2026-11-20 09:00:00', phone: '0120-123-456' }];
  eq(OL.decideMatch(L({ phone_digits: '0120123456' }), mk(fd)).kind, 'none', 'フリーダイヤルは照合しない');
  eq(OL.decideMatch(L({ phone_digits: null }), mk(idx1)).kind, 'none', '電話なしは照合しない');

  // ---- 応答JSONの検証 ----
  const U1 = '3f2b8a52-0c1d-4e5f-9a7b-1234567890ab', U2 = '4f2b8a52-0c1d-4e5f-9a7b-1234567890ac';
  const row = (o) => Object.assign({ id: U1, created_at: '2026-11-27T15:00:00Z', company_name: 'テスト商店', representative: '山田', phone: '079-123-4567', email: 'a@example.jp', industry: '飲食', entered_by: 'owner', source: 'form1130', source_id: 'w123', marketing_opt_in: true }, o);
  let p = OL.parseExportResponse({ rows: [row(), row({ id: U2, entered_by: null, source_id: null, marketing_opt_in: null, phone: '' })], next_since: null });
  eq(p.rows.length, 2, '検証: 2行');
  eq(p.rows[0].applied_at, '2026-11-28 00:00:00', '検証: 申込日時はJST');
  eq(p.rows[0].phone_digits, '0791234567', '検証: phone_digits');
  eq(p.rows[0].marketing_opt_in, 1, '検証: true→1');
  eq(p.rows[1].marketing_opt_in, null, '検証: null→NULL');
  eq(p.rows[1].phone_digits, null, '検証: 電話が空→NULL');
  eq(p.nextSince, null, '検証: next_since null');
  eq(OL.parseExportResponse({ rows: [row({ entered_by: 'robot' })] }).rows[0].entered_by, null, '検証: entered_by は owner/agent 以外 NULL');
  eq(OL.parseExportResponse({ rows: [row({ company_name: 'あ'.repeat(300) })] }).rows[0].company_name.length, 255, '検証: 長い文字列は列の長さで切る');
  p = OL.parseExportResponse({ rows: [row({ id: 'abc' }), row({ created_at: 'x' }), null, row()], next_since: '2026-11-28T00:00:00Z' });
  eq([p.rows.length, p.invalid, p.nextSince], [1, 3, '2026-11-28T00:00:00Z'], '検証: 不備の行だけ捨てる');
  for (const bad of [null, [], 'x', {}, { rows: 'a' }, { rows: [], next_since: 5 }, { rows: [], next_since: '' }]) {
    let threw = false;
    try { OL.parseExportResponse(bad); } catch { threw = true; }
    ok(threw, '検証: 形が違えば例外 ' + JSON.stringify(bad));
  }

  // ---- 取得のくり返し(next_since・重複) ----
  const calls = [];
  const resp = (json, status = 200) => ({ ok: status < 300, status, json: async () => json });
  const fakeFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const since = new URL(url).searchParams.get('since');
    if (since === '2026-11-26T15:00:00.000Z') return resp({ rows: [row(), row({ id: U2 })], next_since: '2026-11-28T00:00:00Z' });
    if (since === '2026-11-28T00:00:00Z') return resp({ rows: [row({ id: U2, company_name: '更新後' })], next_since: null });
    return resp({ rows: [], next_since: null });
  };
  const got = await OL.fetchAllListings({ url: 'https://example.invalid/export', token: 'T', since: '2026-11-26T15:00:00.000Z', fetchImpl: fakeFetch });
  eq([got.rows.length, got.pages], [2, 2], '取得: 2ページ・重複はまとめて2行');
  eq(got.rows.find((r) => r.id === U2).company_name, '更新後', '取得: 重複はあとのものを採用');
  eq(calls[0].auth, 'Bearer T', '取得: Bearer ヘッダー');
  ok(/[?&]limit=500/.test(calls[0].url) && /since=2026-11-26T15%3A00%3A00.000Z/.test(calls[0].url), '取得: since と limit=500');
  let err = '';
  try { await OL.fetchAllListings({ url: 'https://example.invalid/e', token: 'T', since: 'S', fetchImpl: async () => resp({ rows: [], next_since: 'S' }) }); } catch (e) { err = e.message; }
  ok(/進まない/.test(err), '取得: next_since が進まなければ止める');
  err = '';
  try { await OL.fetchAllListings({ url: 'https://example.invalid/e', token: 'T', since: 'S', fetchImpl: async () => resp({}, 401) }); } catch (e) { err = e.message; }
  ok(/401/.test(err) && /OMISENI_EXPORT_TOKEN/.test(err), '取得: 401 はトークンの確認を案内');
  ok(!/Bearer|T$/.test(err.replace('OMISENI_EXPORT_TOKEN', '')), '取得: エラー文にトークンを出さない');

  // ---- CLI の引数 ----
  eq(CLI.parseArgs([]).since, null, '引数: 既定');
  eq(CLI.parseArgs([]).rematchDays, 7, '引数: rematch 既定7');
  eq(CLI.parseArgs(['--since', '2026-11-27', '--dry-run', '--rematch-days', '3']), { since: '2026-11-26T15:00:00.000Z', dryRun: true, rematchDays: 3 }, '引数: since は日本時間0時');
  eq(CLI.parseArgs(['--since=2026-11-27']).since, '2026-11-26T15:00:00.000Z', '引数: = 形式');
  for (const bad of [['--since', '2026-02-31'], ['--since', 'x'], ['--rematch-days', '-1'], ['--rematch-days', 'a'], ['--foo'], ['--since']]) {
    let threw = false;
    try { CLI.parseArgs(bad); } catch { threw = true; }
    ok(threw, '引数: エラー ' + bad.join(' '));
  }

  // ---- 表がないときは SQL ファイル名を出して止まる(取得もしない) ----
  const msgs = [];
  let fetched = false;
  const noTablePool = { query: async () => { const e = new Error('no table'); e.errno = 1146; throw e; } };
  const code = await CLI.run(noTablePool, CLI.parseArgs([]), { url: 'u', token: 't' }, { out: (m) => msgs.push(m), fetchImpl: async () => { fetched = true; return resp({ rows: [] }); } });
  eq(code, 1, '表なし: 終了コード1');
  ok(msgs.some((m) => m.includes('warehouse_migrate_015.sql')), '表なし: 適用するSQLを表示');
  ok(!fetched, '表なし: 取得しない');

  // ---- 偽の接続で一連の流れ(--dry-run は書かない・個人情報をログに出さない) ----
  const sqlLog = [];
  let inserted = false;
  const flowPool = {
    query: async (sql, params) => {
      sqlLog.push(sql);
      if (/^\s*INSERT INTO stoc_master\.omiseni_listing_requests/.test(sql)) inserted = true;
      if (inserted && /omiseni_listing_requests WHERE id IN/.test(sql) && /shop_id/.test(sql)) return [[{ id: U1, applied_at: '2026-11-28 00:00:00', source_id: 'w123', phone_digits: '0791234567', shop_id: null }]];
      if (/SELECT 1 FROM/.test(sql)) return [[{ 1: 1 }]];
      if (/MAX\(applied_at\)/.test(sql)) return [[{ m: null }]];
      if (/SELECT id FROM stoc_master\.omiseni_listing_requests/.test(sql)) return [[]];
      if (/FROM stoc_master\.omiseni_listing_requests WHERE shop_id IS NULL/.test(sql)) return [[]];
      if (/FROM stoc_master\.omiseni_listing_requests WHERE id IN/.test(sql)) return [[]];
      if (/FROM stoc_master\.shops WHERE id IN/.test(sql)) return [[{ id: 123 }]];
      if (/FROM stoc_master\.webdock_sends WHERE shop_id/.test(sql)) return [[{ id: 77 }]];
      if (/JOIN stoc_master\.shops/.test(sql)) return [[]];
      return [{ affectedRows: 1 }];
    },
  };
  const out2 = [];
  const code2 = await CLI.run(flowPool, CLI.parseArgs(['--dry-run']), { url: 'https://example.invalid/export', token: 'T' }, { out: (m) => out2.push(m), fetchImpl: async () => resp({ rows: [row()], next_since: null }) });
  eq(code2, 0, '流れ: 終了コード0');
  ok(!sqlLog.some((s) => /^\s*(INSERT|UPDATE)/i.test(s)), '--dry-run: 書き込みSQLを出さない');
  const text = out2.join('\n');
  ok(/取得1件・新規1件・id一致1・電話一致0・複数一致で保留0/.test(text), '流れ: まとめの文言 ' + text.split('\n').pop());
  ok(!/079-123-4567|0791234567|a@example\.jp|山田|テスト商店/.test(text), 'ログに電話・メール・名前を出さない');
  ok(/店ID 123/.test(text), 'ログに店IDを出す');
  sqlLog.length = 0;
  out2.length = 0;
  await CLI.run(flowPool, CLI.parseArgs([]), { url: 'https://example.invalid/export', token: 'T' }, { out: (m) => out2.push(m), fetchImpl: async () => resp({ rows: [row()], next_since: null }) });
  ok(sqlLog.some((s) => /INSERT INTO stoc_master\.omiseni_listing_requests/.test(s) && /ON DUPLICATE KEY UPDATE/.test(s)), '本番: upsert する');
  const up = sqlLog.find((s) => /ON DUPLICATE KEY UPDATE/.test(s));
  ok(!/shop_id|send_id|match_|stoc_/.test(up.split('ON DUPLICATE KEY UPDATE')[1]), 'upsert は判定列・STOC列を更新しない');
  ok(sqlLog.some((s) => /UPDATE stoc_master\.omiseni_listing_requests SET shop_id/.test(s)), '本番: 判定を書く');

  // ---- ロック ----
  const lock = path.join(os.tmpdir(), 'omiseni-test-' + process.pid + '.lock');
  const { acquireLock, releaseLock } = require('../cli/import-send-results');
  ok(acquireLock(lock), 'ロック: 取れる');
  ok(!acquireLock(lock), 'ロック: 2つ目は取れない');
  releaseLock(lock);
  ok(!fs.existsSync(lock), 'ロック: 解除');

  console.log(`omiseni.test: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
