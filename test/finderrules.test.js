'use strict';
// 夜間フォーム探し専用の追加ルール(--finder-rules)と night-census のテスト。DB・ネット不要(偽のDB)。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { compileRules } = require('../src/rules');
const P = require('../cli/warehouse-promote');
const fnd = require('../cli/find-forms');
const nc = require('../cli/night-census');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);
const throws = (fn, re, msg) => { let m = ''; try { fn(); } catch (e) { m = e.message; } ok(re.test(m), msg + ' : ' + m); };

const NAME = '夜間フォーム探し';
const rulesDir = path.join(__dirname, '..', 'rules');
const rawBase = JSON.parse(fs.readFileSync(path.join(rulesDir, '問い合わせ営業.json'), 'utf8'));
const ov = JSON.parse(fs.readFileSync(path.join(rulesDir, NAME + '.overrides.json'), 'utf8'));
const row = (o) => ({ name: '山田', category_main: '美容院', phone: '078-000-0000', website_url: 'https://example.com/', ...o });

(async () => {
  // ---- 重ね方(一時フォルダのルール) ----
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-rules-'));
    const put = (f, v) => fs.writeFileSync(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
    put('b.json', { exclude: { name: ['店', '支店'], category: ['病院', '花屋', '介護'] } });
    put('b.overrides.json', { remove: { name: ['店'] }, add: { category: ['=バー'] }, keep: { category: ['動物病院'] } });
    put('x.overrides.json', { remove: { category: ['花屋', '=バー'] }, add: { name: ['営業所'] }, keep: { category: ['介護タクシー'] } });
    const plain = P.loadRules('b', { dir });
    const merged = P.loadRules('b', { dir, extraOverrides: 'x' });
    eq([plain.exclude.category, plain.exclude.name], [['病院', '花屋', '介護', '=バー'], ['支店']], '追加なしは従来どおり');
    eq([merged.exclude.category, merged.exclude.name, merged.keep.category], [['病院', '介護'], ['支店', '営業所'], ['動物病院', '介護タクシー']], '基本の overrides のあとに重ねる(remove は基本の add にも効く)');
    eq(P.loadRules('b', { dir }), plain, '追加ありで読んだあとも、追加なしは変わらない');
    const c = compileRules(merged);
    eq([c(row({ category_main: '花屋' })), c(row({ category_main: '動物病院' })), c(row({ category_main: '介護タクシー' }))], [null, null, null], 'remove と keep が効く');
    eq([c(row({ category_main: '病院' })).keyword, c(row({ name: 'A営業所' })).keyword], ['病院', '営業所'], '残りは除外のまま・add が効く');

    throws(() => P.loadRules('b', { dir, extraOverrides: 'nothing' }), /見つかりません/, '無いファイル');
    for (const [label, body] of [['JSONでない', '{'], ['配列', []], ['空', {}], ['綴り違いの項目', { removes: {} }], ['一覧でない', { remove: { category: '花屋' } }], ['知らない列', { remove: { gyoshu: ['a'] } }]]) {
      put('bad.overrides.json', body);
      throws(() => P.loadRules('b', { dir, extraOverrides: 'bad' }), /壊れています/, '壊れたファイル: ' + label);
    }
    throws(() => P.loadRules('b', { dir, extraOverrides: '../x' }), /名前が正しくありません/, 'パスは指定できない');
    throws(() => P.loadRules(null, { extraOverrides: 'x' }), /ルールなし/, 'ルールなしには重ねない');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- 実際のルール ----
  {
    for (const [col, list] of Object.entries(ov.remove)) {
      eq(list.filter((w) => !rawBase.exclude[col].includes(w)), [], `remove.${col} は基本ルールにある語と同じ綴り`);
      eq(list.length, new Set(list).size, `remove.${col} に重複なし`);
    }
    const base = compileRules(P.loadRules(undefined));
    const loose = compileRules(P.loadRules(undefined, { extraOverrides: NAME }));
    for (const c of ['介護', '障害者', 'デイケアサービス', '老人ホーム', 'コンサルタント', 'IT コンサルタント', '衣料品店', '花屋', '製造元', 'コンクリート製造業者', '弁当', '運送会社', 'カウンセラー', 'アウトドア スポーツ用品店']) {
      ok(base(row({ category_main: c })) !== null, '送信用ルールでは除外のまま: ' + c);
      eq(loose(row({ category_main: c })), null, 'フォーム探しでは通る: ' + c);
    }
    eq([loose(row({ name: '介護の山田' })), loose(row({ name: '放課後クラブ山田' }))], [null, null], '屋号の介護・放課後は通る');
    for (const o of [{ website_url: 'https://www.instagram.com/a' }, { website_url: 'https://beauty.hotpepper.jp/a' }, { website_url: 'https://www.facebook.com/a' }, { phone: '0078-000-000' }, { phone: '' },
      { name: '山田 姫路支店' }, { name: '山田営業所' }, { name: 'イオン姫路' }, { name: '山田事業所' }, { name: '山田組合' }, { name: '山田駐車場' }, { name: '社会福祉法人やまだ' },
      { category_main: '病院' }, { category_main: '学校' }, { category_main: '公園' }, { category_main: '役所' }, { category_main: '駐車場' }, { category_main: 'スーパーマーケット' }, { category_main: 'ドラッグストア' }, { category_main: '医療･福祉カウンセラー' }]) {
      ok(loose(row(o)) !== null, 'フォーム探しでも除外のまま: ' + JSON.stringify(o));
    }
  }

  // ---- find-forms の引数・対象の取り出し ----
  {
    const A = ['--source', 'warehouse', '--night'];
    eq([fnd.parseArgs(A).finderRules, fnd.parseArgs([...A, '--finder-rules', NAME]).finderRules], [null, NAME], '--finder-rules');
    for (const bad of [[...A, '--finder-rules'], [...A, '--finder-rules', '--loop'], ['--finder-rules', NAME], ['--source', 'warehouse', '--finder-rules', NAME], [...A, '--category', '製造', '--finder-rules', NAME], [...A, '--size-only', '--finder-rules', NAME]]) {
      throws(() => fnd.parseArgs(bad), /finder-rules/, '不正な引数 ' + bad.join(' '));
    }
    throws(() => fnd.getRuleCheck('無いルール'), /見つかりません/, '無いファイルはエラー');
    const rows = [{ id: 2, ...row({ category_main: '花屋' }) }, { id: 1, ...row() }];
    const pool = { query: async () => [rows] };
    const fetch1 = (finderRules) => fnd.fetchPrioritized(pool, { recheckDays: 90, errorRetryDays: 7, night: true, source: 'warehouse', category: [], finderRules, log: () => {} }, 10, { cursor: null });
    eq([(await fetch1(null)).map((r) => r.id), (await fetch1(NAME)).map((r) => r.id), (await fetch1(null)).map((r) => r.id)], [[1], [2, 1], [1]], '追加ルールを付けたときだけ対象が広がる');
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'cli', 'find-forms.js'), ...A, '--loop', '--finder-rules', '無いルール'], { encoding: 'utf8', timeout: 30000 });
    eq(run.status, 1, '無いファイルなら起動しない');
    ok(/追加ルールのファイルが見つかりません/.test(run.stderr), 'エラーの文言: ' + run.stderr);
  }

  // ---- night-census ----
  {
    const opts = nc.parseArgs(['--finder-rules', NAME, '--prefecture', '福岡県']);
    eq([opts.night, opts.source, opts.finderRules, opts.prefecture], [true, 'warehouse', NAME, '福岡県'], 'census の引数');
    for (const bad of [['--loop'], ['--limit', '5'], ['--category', 'x']]) throws(() => nc.parseArgs(bad), /不明なオプション/, 'census の不正な引数 ' + bad[0]);
    const q = fnd.buildWarehouseTargetQuery({ ...opts, limit: 5, priority: true, includeNoPhone: true });
    const q0 = fnd.buildWarehouseTargetQuery({ ...opts, limit: 5, priority: true });
    eq(q0.sql.replace("\n  AND phone IS NOT NULL AND phone REGEXP '[0-9]'", ''), q.sql, '電話番号の条件以外は夜間の対象と同じ');
    ok(/merged_into IS NOT NULL/.test(q.sql) && q0.sql !== q.sql, '統合済みは除く');

    const pages = [
      [{ id: 5, form_status: 'unknown', prefecture: '福岡県', ...row() }, { id: 4, form_status: 'unknown', prefecture: '福岡県', ...row({ category_main: '花屋' }) }],
      [{ id: 3, form_status: 'error', prefecture: null, ...row({ phone: null }) }, { id: 2, form_status: 'no_form', prefecture: null, ...row({ website_url: 'https://instagram.com/x' }) }],
      [{ id: 1, form_status: 'unknown', prefecture: null, ...row() }],
    ];
    const calls = [];
    const pool = { query: async (sql, params) => { calls.push({ sql, params }); return [pages[calls.length - 1] || []]; } };
    const loose = fnd.getRuleCheck(NAME);
    const st = await nc.census({ pool, opts, check: loose.check, baseCheck: fnd.getRuleCheck().check, isNoPhone: loose.isNoPhone, pageSize: 2, pageDelayMs: 0 });
    eq([st.total, st.unchecked, st.noPhone, st.excluded, st.passing, st.basePassing], [5, 3, 1, 1, 3, 2], '件数');
    eq([...st.reasons], [['登録URL: instagram', 1]], '外れた理由');
    eq([...st.prefectures], [['福岡県', 2], ['(都道府県なし)', 1]], '県');
    eq(calls.map((c) => c.sql.includes('AND id < ?')), [false, true, true], '2ページ目から id で続きを読む');
    ok(calls.every((c) => /^\s*SELECT/.test(c.sql)), '読むだけ');
    const text = nc.formatReport(st, { rulesName: '問い合わせ営業', finderRules: NAME });
    ok(/調べる対象の店 5 \(うち未調査 3 \/ 再調査 2\)/.test(text) && /追加ルールなし 2 → 追加ルールあり 3/.test(text) && /登録URL: instagram/.test(text), '出力: ' + text);
    const st2 = await nc.census({ pool: { query: async () => [pages[0]] }, opts, check: fnd.getRuleCheck().check, isNoPhone: loose.isNoPhone, pageDelayMs: 0 });
    eq([st2.passing, st2.excluded, st2.basePassing], [1, 1, null], '追加ルールなし(比較の行は出さない)');
    ok(!/比較/.test(nc.formatReport(st2, { rulesName: '問い合わせ営業' })), '比較の行なし');
  }

  console.log(`finderrules: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
