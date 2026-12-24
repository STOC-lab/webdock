'use strict';
/**
 * 食べログ・HPB の TSV の取り込み(src/sourceListings.js・cli/source-import.js)と、自動取り込みの振り分けのテスト。DB・ネットワーク不要(DBは偽物)。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const SL = require('../src/sourceListings');
const IM = require('../src/inboxImport');
const CLI = require('../cli/inbox-import');
const SCLI = require('../cli/source-import');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'source-'));

const TB_HEAD = '店舗コード 店名 ジャンル TEL 予約専用TEL 郵便番号 住所 交通手段 営業時間 定休日 予算(お店より) 予算(ユーザーより) 支払い方法 領収書 サービス料・チャージ 席数 個室 貸切 禁煙・喫煙 駐車場 空間・設備 携帯電話 コース ドリンク 料理 利用シーン ロケーション サービス お子様同伴 ホームページ 公式アカウント オープン日 店舗状況 備考 予約可否 評価 口コミ件数 有料会員 公式アイコン 店舗緯度 店舗経度 口コミページURL 詳細ページURL 取得日時'.split(' ');
const HPB_HEAD = '店舗コード 店舗名 店舗名カナ 紹介文 条件等 分類 電話番号 郵便番号 住所 アクセス・道案内 営業時間 定休日 支払い方法 お店のホームページ カット価格 設備／席数 スタッフ数 駐車場 こだわり条件 備考 サロン平均点 口コミ数 ページURL 緯度 経度 エリア 取得日時'.split(' ');
const rowOf = (head, o) => head.map((h) => (o[h] === undefined ? '' : /[\t\r\n"]/.test(o[h]) ? '"' + o[h].replace(/"/g, '""') + '"' : o[h]));
const tsv = (head, objs) => [head, ...objs.map((o) => rowOf(head, o))].map((r) => r.join('\t')).join('\r\n') + '\r\n';
const HPB1 = { 店舗コード: 'slnH000000001', 店舗名: '美容室テスト', 店舗名カナ: 'ビヨウシツテスト', 紹介文: '1行目\n2行目\tタブと"引用符"', 分類: 'ヘアサロン', 電話番号: '079-000-0000', 郵便番号: '670-0945', 住所: '兵庫県姫路市北条1', お店のホームページ: 'https://example.jp/', サロン平均点: '4.85', 口コミ数: '1,234件', 緯度: '34.8251', 経度: '134.6912', エリア: '姫路', 取得日時: '2026/12/24 10:05' };
const TB1 = { 店舗コード: '28000001', 店名: '食堂テスト', ジャンル: '定食', TEL: '０７９－２２２－３３３３', 予約専用TEL: '050-1111-2222 (予約専用)', 住所: '大阪府大阪市北区1', オープン日: '2023年4月12日', 評価: '3.45', 口コミ件数: '12', 店舗緯度: '34.70', 店舗経度: '135.50', ドリンク: '日本酒あり' };
// Shift_JIS(CP932)への変換は、TextDecoder の逆引き表を作る(依存を増やさないため)
function toSjis(str) {
  const dec = new TextDecoder('shift_jis');
  const map = new Map();
  for (let hi = 0x81; hi <= 0xfc; hi++) for (let lo = 0x40; lo <= 0xfc; lo++) { const c = dec.decode(Uint8Array.of(hi, lo)); if (c.length === 1 && c !== '\ufffd' && !map.has(c)) map.set(c, [hi, lo]); }
  for (let b = 0xa1; b <= 0xdf; b++) map.set(dec.decode(Uint8Array.of(b)), [b]);
  const out = [];
  for (const ch of str) { if (ch.charCodeAt(0) < 0x80) out.push(ch.charCodeAt(0)); else { const v = map.get(ch); if (!v) throw new Error('SJISにできない文字: ' + ch); out.push(...v); } }
  return Buffer.from(out);
}
const write = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };
const readAll = async (f, opts) => { const out = []; for await (const r of SL.readRows(f, opts)) out.push(r); return out; };

/** 偽物のDB。known = すでにある店舗コード */
function fakePool({ known = [], missingTable = false } = {}) {
  const calls = [];
  const have = new Set(known);
  return {
    calls,
    upserts: () => calls.filter((c) => /ON DUPLICATE/.test(c.sql)),
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (missingTable) { const e = new Error("Table doesn't exist"); e.code = 'ER_NO_SUCH_TABLE'; throw e; }
      if (/^SELECT shop_code/.test(sql)) return [params[0].filter((c) => have.has(c)).map((c) => ({ shop_code: c }))];
      if (/^INSERT INTO stoc_master.source_import_runs/.test(sql)) return [{ insertId: 7 }];
      return [{}];
    },
  };
}

(async () => {
  // ---- TSV の読み取り ----
  const text = tsv(HPB_HEAD, [HPB1]);
  const variants = { utf8: Buffer.from(text), bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]), sjis: toSjis(text.replace('設備／席数', '設備／席数')) };
  for (const [k, buf] of Object.entries(variants)) {
    const rows = await readAll(write(`hpb_${k}.tsv`, buf));
    eq([rows.length, rows[0][0], rows[1][1], rows[1][3]], [2, '店舗コード', '美容室テスト', HPB1.紹介文], `読み取り(${k}): BOM・文字コード・クォート内の改行とタブ`);
  }
  // 小さい区切りで読んでも同じ(文字・CRLF・"" の途中で切れる)。判定には最初の64KBを使うので、長いファイルで確かめる
  const big = tsv(HPB_HEAD, Array.from({ length: 400 }, (_, i) => ({ ...HPB1, 店舗コード: 'slnH' + i })));
  const bigRows = await readAll(write('hpb_big.tsv', toSjis(big)), { chunkSize: 1001 });
  eq([bigRows.length, bigRows[400][0], bigRows[400][3]], [401, 'slnH399', HPB1.紹介文], '読み取り: 分割して読んでも同じ(SJIS)');
  const chunked = (s) => { const p = SL.createRowParser(); const out = []; for (const c of s) out.push(...p.push(c)); out.push(...p.end()); return out; };
  eq(chunked('a\t"b""c"\r\n\r\n"d\ne"\tf'), [['a', 'b"c'], ['d\ne', 'f']], '読み取り: 1文字ずつ・空行は捨てる・最後の改行なし');
  eq(chunked('a\tb"c\t"x"y\n'), [['a', 'b"c', 'xy']], '読み取り: 途中の引用符はそのまま');
  let msg = ''; try { chunked('a\t"閉じない\nb\tc\n'); } catch (e) { msg = e.message; }
  ok(/閉じていない/.test(msg), '読み取り: 引用符の閉じ忘れはエラー(黙って行を飲み込まない)');

  // ---- 見出し・行の正規化 ----
  const rev = [...HPB_HEAD].reverse();
  const header = SL.mapHeader(rev, 'hpb');
  eq(header.missing, [], '見出し: 列の順番が変わっても読める');
  const h = SL.toRecord(rowOf(rev, HPB1).map((v) => v.replace(/^"([\s\S]*)"$/, '$1').replace(/""/g, '"')), header, 'hpb');
  eq([h.shop_code, h.name, h.tel_digits, h.prefecture, h.rating, h.review_count, h.lat, h.lng, h.has_homepage, h.fetched_at, h.area], ['slnH000000001', '美容室テスト', '0790000000', '兵庫県', 4.85, 1234, 34.8251, 134.6912, 1, '2026-12-24 10:05:00', '姫路'], 'HPB の行');
  eq(JSON.parse(h.extra).紹介文, HPB1.紹介文, '残りの列は extra(JSON)');
  ok(!('店舗名' in JSON.parse(h.extra)) && !('条件等' in JSON.parse(h.extra)), 'extra: 列にした項目と空の値は入れない');
  eq(SL.mapHeader(TB_HEAD, 'tabelog').missing, [], '食べログの43列');
  eq(HPB_HEAD.length, 27, 'HPBの見出しの数');
  const th = SL.mapHeader(TB_HEAD, 'tabelog');
  const t = SL.toRecord(rowOf(TB_HEAD, TB1), th, 'tabelog');
  eq([t.tel_digits, t.reserve_tel_digits, t.prefecture, t.open_date, t.open_date_precision, t.open_date_raw, t.rating, t.review_count, t.has_homepage, t.homepage_url], ['0792223333', '05011112222', '大阪府', '2023-04-12', 'day', '2023年4月12日', 3.45, 12, 0, null], '食べログの行');
  eq(JSON.parse(t.extra), { ドリンク: '日本酒あり' }, '食べログの extra');
  eq(SL.mapHeader(HPB_HEAD.filter((x) => x !== '電話番号' && x !== '緯度'), 'hpb').missing, ['電話番号', '緯度'], '必須の列がない');
  eq(SL.toRecord(rowOf(TB_HEAD, TB1).slice(0, 10), th, 'tabelog'), null, '列が足りない行は取り込まない');
  eq(SL.toRecord([...rowOf(TB_HEAD, TB1), 'はみ出し'], th, 'tabelog'), null, '列が多い行は取り込まない');
  ok(SL.toRecord([...rowOf(TB_HEAD, TB1), ''], th, 'tabelog'), '末尾の空欄は許す');
  eq(SL.toRecord(rowOf(TB_HEAD, { ...TB1, 店舗コード: '' }), th, 'tabelog'), null, '店舗コードがない行は取り込まない');

  // ---- 値の読み取り ----
  for (const [v, d, p] of [['2023年4月12日', '2023-04-12', 'day'], ['2023年4月', '2023-04-01', 'month'], ['2023年4月上旬', '2023-04-01', 'month'], ['2023年4月12日オープン', '2023-04-12', 'day'], ['2023/04/12', '2023-04-12', 'day'], ['2023-4-2', '2023-04-02', 'day'], ['2023.4.2', '2023-04-02', 'day'], ['2023/04', '2023-04-01', 'month'], ['２０２３年４月', '2023-04-01', 'month']]) eq(SL.parseOpenDate(v), { date: d, precision: p }, 'オープン日 ' + v);
  eq(SL.parseOpenDate('1879年2月1日'), { date: '1879-02-01', precision: 'day' }, 'オープン日: 1900年より前の老舗も読む');
  for (const v of ['', '2023年', '1191年', '2023年2月30日', '2023年13月', '令和5年4月', '不明', '2023/04-12', null]) eq(SL.parseOpenDate(v).date, null, 'オープン日は読めなければ null ' + v);
  eq(['3.45', '-', '', '6', 'なし', '５'].map(SL.parseRating), [3.45, null, null, null, null, 5], '評価');
  eq(['12', '1,234件', '0件', '158人', '-人', '-', '約10', ''].map(SL.parseCount), [12, 1234, 0, 158, null, null, null, null], '口コミ件数');
  eq(['079-000-0000', '+81-79-000-0000', '(079)000-0000', '0120-000-000 / 079-111-1111', 'なし', '12345', ''].map(SL.telDigits), ['0790000000', '0790000000', '0790000000', '0120000000', null, null, null], '電話の数字化');

  // ---- upsert の SQL ----
  for (const s of ['tabelog', 'hpb']) {
    const sql = SL.upsertSql(s, 2);
    const [ins, upd] = sql.split('ON DUPLICATE KEY UPDATE');
    ok(/first_seen_at/.test(ins) && !/first_seen_at/.test(upd), s + ': first_seen_at は更新しない');
    ok(/last_seen_at = NOW\(\)/.test(upd) && /seen_count = seen_count \+ 1/.test(upd) && /last_file = VALUES\(last_file\)/.test(upd) && !/shop_code =/.test(upd), s + ': 更新する列');
    ok(!/stoc_master\.shops/.test(sql), s + ': shops には書かない');
    const sqlFile = fs.readFileSync(path.join(__dirname, '..', 'sql', 'warehouse_migrate_016.sql'), 'utf8');
    const def = new RegExp(`CREATE TABLE IF NOT EXISTS ${SL.SPECS[s].table} \\(([\\s\\S]*?)\\n\\) ENGINE`).exec(sqlFile)[1];
    for (const c of [...SL.columnsOf(SL.SPECS[s]), 'first_seen_at', 'last_seen_at', 'last_file', 'seen_count']) ok(new RegExp('^\\s+' + c + ' ', 'm').test(def), `${s}: SQL に ${c} の列がある`);
  }
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'sourceListings.js'), 'utf8');
  ok(!/(INTO|UPDATE|FROM)\s+stoc_master\.shops/.test(code), '取り込みの部品は shops に触らない');

  // ---- ファイルの取り込み(偽物のDB) ----
  const many = Array.from({ length: 2500 }, (_, i) => ({ ...HPB1, 店舗コード: 'slnH' + i }));
  {
    const pool = fakePool({ known: ['slnH0', 'slnH1'] });
    const r = await SL.importFile({ source: 'hpb', file: write('hpb_many.tsv', tsv(HPB_HEAD, [...many, HPB1, HPB1, { ...HPB1, 店舗コード: 'slnH5' }, { 店舗名: 'コードなし' }])), pool });
    eq([r.files, r.rows, r.inserted, r.updated, r.duplicates, r.skipped, r.errors], [1, 2504, 2499, 2, 2, 1, 0], '件数(新規・更新・重複・スキップ)');
    eq(pool.upserts().length, 4, '1000行ずつまとめて upsert(重複の分は別の文)');
    const again = pool.upserts().filter((c) => !/seen_count = seen_count/.test(c.sql));
    eq(again.length, 1, '前のまとまりに出た店舗コードは、seen_count を増やさず上書き');
    eq(pool.upserts()[0].params.length, 1000 * (SL.columnsOf(SL.SPECS.hpb).length + 1), 'パラメータの数');
    ok(pool.calls.some((c) => /UPDATE stoc_master.source_import_runs/.test(c.sql)), '記録を書く');
  }
  {
    const pool = fakePool();
    const r = await SL.importFile({ source: 'hpb', file: write('hpb_dry.tsv', tsv(HPB_HEAD, [HPB1])), pool, dryRun: true });
    eq([r.inserted, r.errors, pool.calls.every((c) => /^SELECT/.test(c.sql))], [1, 0, true], 'dry-run: 読み取りだけ');
    const r2 = await SL.importFile({ source: 'hpb', file: path.join(tmp, 'hpb_dry.tsv'), pool: fakePool({ missingTable: true }), dryRun: true });
    eq([r2.inserted, r2.errors], [1, 0], 'dry-run: 表がなくても件数を出す');
    const r3 = await SL.importFile({ source: 'hpb', file: path.join(tmp, 'hpb_dry.tsv'), pool: fakePool({ missingTable: true }) });
    ok(r3.errors === 1 && /migrate_016/.test(r3.message), '表がなければ失敗(適用の案内)');
  }
  {
    const pool = fakePool();
    const r = await SL.importFile({ source: 'hpb', file: write('hpb_nocol.tsv', tsv(HPB_HEAD.filter((x) => x !== '緯度'), [HPB1])), pool });
    ok(r.errors === 1 && /必須の列がありません: 緯度/.test(r.message) && pool.calls.length === 0, '必須の列がなければ失敗(何も書かない)');
    eq((await SL.importFile({ source: 'hpb', file: write('hpb_empty.tsv', ''), pool })).errors, 1, '空のファイルは失敗');
    const r2 = await SL.importFile({ source: 'hpb', file: write('hpb_broken.tsv', HPB_HEAD.join('\t') + '\nx\ty\nz\n'), pool });
    ok(r2.errors === 1 && /半分/.test(r2.message), 'ほとんどの行が読めなければ失敗');
    const bad = Buffer.concat([Buffer.from(tsv(HPB_HEAD, many)), Buffer.from([0xff, 0xfe, 0x0a])]);
    eq((await SL.importFile({ source: 'hpb', file: write('hpb_badutf.tsv', bad), pool: fakePool() })).errors, 1, '途中の壊れた文字は失敗');
  }

  // ---- 振り分け ----
  eq(['gmp_a.csv', 'gmp_a.zip', 'tabelog_osaka_1.tsv', 'hpb_x.TSV', 'tabelog_a.csv', 'hpb_a.zip', 'gmp_a.tsv', '.tmp_hpb_a.tsv', 'other.tsv', 'tb_csv_20261126_164108.csv', '美容サロン一覧_20261126_180748.csv', 'tb_csv_1.tsv', '美容サロン一覧_1.zip', 'tb_1.csv'].map(IM.kindOfName), ['gbp', 'gbp', 'tabelog', 'hpb', 'tabelog', null, null, null, null, 'tabelog', 'hpb', 'tabelog', null, null], 'ファイル名 → 取り込み方');
  eq([IM.prefectureFromName('tabelog_osaka_1.tsv'), IM.prefectureFromName('hpb_兵庫県_1.tsv')], ['大阪府', '兵庫県'], '県名(tabelog / hpb)');
  eq(IM.splitErrorName('hpb__hpb_a.tsv'), { pc: 'hpb', name: 'hpb_a.tsv' }, '_error の名前(hpb)');
  const job = { root: '/r', pattern: 'hpb_a.tsv', kind: 'hpb' };
  eq(CLI.importArgs(job).slice(1), ['--source', 'hpb', '--file', path.join('/r', 'hpb_a.tsv')], '子プロセスの引数(hpb)');
  ok(CLI.importArgs(job)[0].endsWith('source-import.js'), 'source-import.js を使う');
  eq(CLI.importArgs({ root: '/r', pattern: 'gmp_a.csv', kind: 'gbp' }).slice(1), ['--root', '/r', '--pattern', 'gmp_a.csv'], '子プロセスの引数(GBP は今まで通り)');
  eq(SCLI.parseArgs(['--source', 'hpb', '--file', 'a.tsv', '--dry-run']), { source: 'hpb', file: 'a.tsv', dryRun: true, batch: 1000 }, '引数');
  for (const a of [['--file', 'a'], ['--source', 'x', '--file', 'a'], ['--source', 'hpb'], ['--source', 'toString', '--file', 'a']]) { let m = null; try { SCLI.parseArgs(a); } catch (e) { m = e.message; } ok(m, '引数の誤り ' + a.join(' ')); }
  {
    const proc = fs.mkdtempSync(path.join(tmp, 'proc-'));
    fs.mkdirSync(path.join(proc, '5'));
    fs.writeFileSync(path.join(proc, '5', 'cmdline'), ['node', '/var/www/webdock/cli/source-import.js'].join('\0'));
    eq(CLI.importRunning(proc), true, '手で実行中の source-import も「他の取り込み中」');
  }
  {
    const inbox = path.join(tmp, 'inbox');
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const put = (pc, name, age) => { const f = path.join(inbox, pc, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); const t2 = new Date(now - age * 60000); fs.utimesSync(f, t2, t2); };
    put('tabelog', 'tabelog_osaka_1.tsv', 50); put('hpb', 'hpb_hyogo_1.tsv', 40); put('note', 'hpb_nara_1.tsv', 30); put('stoc', 'gmp_nara_1.csv', 20);
    const calls = [];
    const logFile = path.join(tmp, 'log.jsonl');
    const res = await IM.run({ inboxDir: inbox, logFile }, {
      now: () => now, memAvailableMb: () => 4000, importRunning: () => false, lock: () => true, unlock: () => {}, log: () => {},
      runImport: async (j) => { calls.push([j.kind, j.pattern]); return j.pattern.startsWith('hpb_nara') ? { code: 0, lines: ['取り込み結果JSON: {"rows":0,"errors":1,"message":"必須の列がありません: 緯度"}'] } : { code: 0, lines: ['取り込み結果JSON: {"rows":3,"inserted":2,"updated":1,"errors":0}'] }; },
    });
    eq([res.processed, res.failed], [3, 1], 'tabelog・hpb フォルダとPCフォルダの両方を取り込む');
    eq(calls, [['tabelog', 'tabelog_osaka_1.tsv'], ['hpb', 'hpb_hyogo_1.tsv'], ['hpb', 'hpb_nara_1.tsv'], ['gbp', 'gmp_nara_1.csv']], 'ファイル名で振り分ける');
    ok(fs.existsSync(path.join(inbox, '_error', 'note__hpb_nara_1.tsv')), '失敗は _error');
    const recs = IM.readLogTail(logFile, 10).map(IM.viewRecord).reverse();
    eq(recs.map((r) => r.kindLabel), ['食べログ', 'HPB', 'HPB', 'GBP'], '記録の種類');
    ok(/必須の列がありません/.test(recs[2].reason), '失敗の理由が記録に出る');
    eq(IM.viewRecord({ file: 'gmp_a.zip/gmp_b.csv' }).kind, 'gbp', '種類のない古い記録は GBP');
  }

  // ---- 収集ツールの実物と同じ形(CSV・全項目クォート)。中身は架空 ----
  {
    const csv = (rows) => rows.map((r) => r.map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\r\n') + '\r\n';
    const head = TB_HEAD.map((h) => ({ 領収書: '領収書（適格簡易請求書）', 店舗緯度: '店舗緯度（世界測地系）', 店舗経度: '店舗経度（世界測地系）' }[h] || h));
    eq(head.length, 44, '食べログの実物は44列');
    const tbRow = (o) => head.map((h) => ({ 店舗コード: '90000001', 店名: '架空食堂, 本店', TEL: '不明の為情報お待ちしております', 予約専用TEL: '050-0000-0000', 住所: '兵庫県架空市1-1', 口コミ件数: '158人', 評価: '3.05', オープン日: '2024年5月1日', '店舗緯度（世界測地系）': '34.81234567890123', '店舗経度（世界測地系）': '134.6912345678901', '領収書（適格簡易請求書）': '可', 備考: '1行目\n2行目,カンマ', 取得日時: '2026/11/16 10:43:22', ...o })[h] || '');
    const tbFile = write('tb_csv_20261116_104322.csv', toSjis(csv([head, tbRow({}), tbRow({ 店舗コード: '90000002', 口コミ件数: '-人', TEL: '079-000-0000' })])));
    const rows = await readAll(tbFile);
    eq([rows.length, rows[0].length, rows[1][1]], [3, 44, '架空食堂, 本店'], 'CSV(Shift_JIS): カンマを含む項目');
    const th2 = SL.mapHeader(rows[0], 'tabelog');
    eq(th2.missing, [], '食べログの実物の見出し(緯度経度の別名)');
    const a = SL.toRecord(rows[1], th2, 'tabelog');
    eq([a.tel, a.tel_digits, a.reserve_tel_digits, a.review_count, a.lat, a.lng, a.fetched_at, a.open_date], ['不明の為情報お待ちしております', null, '05000000000', 158, 34.81234567890123, 134.6912345678901, '2026-11-16 10:43:22', '2024-05-01'], '食べログの実物の形の値');
    eq(JSON.parse(a.extra)['領収書（適格簡易請求書）'], '可', '列にしない見出しは extra');
    eq(SL.toRecord(rows[2], th2, 'tabelog').review_count, null, '「-人」は null');
    eq(SL.mapHeader(head.map((h) => h.replace('世界測地系', '日本測地系')), 'tabelog').missing, ['店舗緯度', '店舗経度'], '知らない測地系の列は受け付けない');
    const hpbFile = write('美容サロン一覧_20261126_181009.csv', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv([HPB_HEAD, HPB_HEAD.map((h) => ({ 店舗コード: 'slnH900000001', 店舗名: '架空サロン', 住所: '兵庫県架空市2-2', 取得日時: '2026-11-26 18:10:09' })[h] || '')]))]));
    const hr = await readAll(hpbFile);
    const h1 = SL.toRecord(hr[1], SL.mapHeader(hr[0], 'hpb'), 'hpb');
    eq([h1.name, h1.lat, h1.lng, h1.tel_digits, h1.review_count, h1.fetched_at], ['架空サロン', null, null, null, null, '2026-11-26 18:10:09'], 'HPB: 値が空(緯度経度など)でも取り込める');
    const r = await SL.importFile({ source: 'hpb', file: hpbFile, pool: fakePool() });
    eq([r.rows, r.inserted, r.skipped, r.errors], [1, 1, 0, 0], 'HPB の実物の形のファイル');
  }

  // ---- PC側スクリプト(静的な確認) ----
  const ps = fs.readFileSync(path.join(__dirname, '..', 'tools', 'pc', 'gmp-upload.ps1'), 'utf8');
  const psCode = ps.split('\r\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  ok(/^\$Sources = @\(\)$/m.test(psCode), 'PC: $Sources の既定は空');
  ok(/if \(\$Sources\.Count -eq 0\) \{ \$Sources = @\(@\{ Dir = \$SrcDir; Pattern = 'gmp_\*\.csv'; Remote = \(\$RemoteBase \+ '\/' \+ \$PcName\) \}\) \}/.test(psCode), 'PC: 空なら今までの $SrcDir / $PcName');
  ok(/foreach \(\$src in \$Sources\)/.test(psCode) && /Join-Path \$src\.Dir '_送信済み\.txt'/.test(psCode) && /-Filter \$src\.Pattern/.test(psCode) && /\$src\.Remote \+ '\/' \+ \$safe/.test(psCode), 'PC: フォルダごとに送る・送信済みは Dir ごと');
  ok(!/exit 0 \}\s*\n\s*Write-Log \('送るファイル /.test(psCode), 'PC: 1つのフォルダに何もなくても次へ進む');
  ok(/function Get-ContentPref/.test(psCode) && /\$kind \+ '_' \+ \$p \+ '_' \+ \$when \+ \$ext/.test(psCode), 'PC: 収集ツールの名前は tabelog_ / hpb_ に直し、県は中身から読む');
  for (const x of ["Pattern = 'tb_csv_*.csv'", "Pattern = '美容サロン一覧_*.csv'", "Remote = '/inbox/tabelog'"]) ok(ps.includes(x), 'PC: 設定例 ' + x);
  ok(/\$kind \+ '_' \+ \$PrefEn\[\$i\]/.test(psCode), 'PC: tabelog / hpb もローマ字の名前にする');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`source: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
