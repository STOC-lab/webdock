'use strict';

/**
 * 夜間フォーム探しの残りを数える(読むだけ。DBへは何も書かない)。
 *
 *   node cli/night-census.js                                    (今の業種ルール)
 *   node cli/night-census.js --finder-rules 夜間フォーム探し      (追加ルールを重ねた場合。今のルールの件数も並べて出す)
 *
 * 対象の選び方は find-forms の --night と同じ(buildWarehouseTargetQuery)。ただし電話番号なしの店も読んで数える。
 * オプション: --prefecture 兵庫県,大阪府 / --recheck-days 90 / --error-retry-days 7 / --permanent-retry-days 90 / --retry-needs-browser
 * 接続は WH_DB_*(.env)。
 */

const F = require('./find-forms');

const PAGE = 5000;
const ALLOWED = ['--finder-rules', '--prefecture', '--recheck-days', '--error-retry-days', '--permanent-retry-days'];

function parseArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--retry-needs-browser') continue;
    if (!ALLOWED.includes(argv[i])) throw new Error('不明なオプション: ' + argv[i]);
    i++;
  }
  return F.parseArgs(['--source', 'warehouse', '--night', ...argv]);
}

const top = (map, n = Infinity) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
const add = (map, key) => map.set(key, (map.get(key) || 0) + 1);

/**
 * pool から対象を id の大きい順に pageSize 件ずつ読んで数える。
 * check: 使うルール(null ならルールなし)。baseCheck: 比較用の追加ルールなし(省略可)。
 */
async function census({ pool, opts, check, baseCheck, isNoPhone, pageSize = PAGE, pageDelayMs = 50, onProgress = () => {} }) {
  const st = { total: 0, unchecked: 0, noPhone: 0, excluded: 0, passing: 0, basePassing: baseCheck === undefined ? null : 0, reasons: new Map(), prefectures: new Map() };
  let cursor = null;
  for (;;) {
    const { sql, params } = F.buildWarehouseTargetQuery({ ...opts, night: true, priority: true, includeNoPhone: true, order: 'id', limit: pageSize, cursor });
    const [rows] = await pool.query(sql, params);
    for (const r of rows) {
      cursor = { id: r.id };
      st.total++;
      if (r.form_status === 'unknown') st.unchecked++; // unknown は未調査の行だけが対象に入る
      if (isNoPhone(r.phone)) { st.noPhone++; continue; }
      if (baseCheck !== undefined && !(baseCheck && baseCheck(r))) st.basePassing++;
      const hit = check ? check(r) : null;
      if (hit) { st.excluded++; add(st.reasons, `${hit.column}: ${hit.keyword}`); continue; }
      st.passing++;
      add(st.prefectures, r.prefecture || '(都道府県なし)');
    }
    onProgress(st.total);
    if (rows.length < pageSize) break;
    if (pageDelayMs) await new Promise((res) => setTimeout(res, pageDelayMs));
  }
  return st;
}

function formatReport(st, { rulesName, finderRules }) {
  const lines = [
    `業種ルール: ${rulesName || '(なし)'}${finderRules ? ` ＋ ${finderRules}(フォーム探し用)` : ''}`,
    `調べる対象の店 ${st.total} (うち未調査 ${st.unchecked} / 再調査 ${st.total - st.unchecked})`,
    `電話番号なし ${st.noPhone} / ルールで外れた ${st.excluded} / ルールを通った ${st.passing}`,
  ];
  if (st.basePassing !== null) lines.push(`比較: ルールを通った店は、追加ルールなし ${st.basePassing} → 追加ルールあり ${st.passing}`);
  lines.push('== 外れた理由(多い順25)');
  for (const [k, n] of top(st.reasons, 25)) lines.push(`${String(n).padStart(9)}  ${k}`);
  lines.push('== ルールを通った店の県');
  for (const [k, n] of top(st.prefectures)) lines.push(`${String(n).padStart(9)}  ${k}`);
  return lines.join('\n');
}

async function main() {
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const opts = parseArgs(process.argv.slice(2));
  const rc = F.getRuleCheck(opts.finderRules);
  const baseCheck = opts.finderRules ? F.getRuleCheck().check : undefined;
  const pool = F.createWarehousePool();
  try {
    let shown = 0;
    const st = await census({
      pool, opts, check: rc.check, baseCheck, isNoPhone: rc.isNoPhone,
      onProgress: (n) => { if (n - shown >= 100000) { shown = n; console.error(`${n}件を確認しました`); } },
    });
    console.log(formatReport(st, { rulesName: rc.name, finderRules: opts.finderRules }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('エラー: ' + e.message); process.exit(1); });
}

module.exports = { parseArgs, census, formatReport };
