'use strict';
/**
 * テスト専用: node -r test/fixtures/fake-mysql.js cli/warehouse-import.js … で、mysql2/promise を偽物に差し替える(DB不要)。
 *   FAKE_FAIL="種類:エラー:回数,…"  種類 = connect / upsert / history / stores(stoc_sales.stores の確認) / link / carry / run(import_runs の最後の書き込み)
 *                                   エラー = errno(数字)か code(文字)。回数 = 何回目まで失敗するか
 *   FAKE_STATE=<パス>              終わりに、実行した回数と書き込んだ行数をJSONで書く
 */
const fs = require('fs');
const Module = require('module');

const fails = String(process.env.FAKE_FAIL || '').split(',').filter(Boolean).map((s) => { const [kind, err, n] = s.split(':'); return { kind, err, left: Number(n) }; });
const state = { tries: {}, shops: [], history: 0 };
function hit(kind) {
  state.tries[kind] = (state.tries[kind] || 0) + 1;
  const f = fails.find((x) => x.kind === kind && x.left > 0);
  if (!f) return;
  f.left--;
  const e = new Error(f.err === '1213' ? 'Deadlock found when trying to get lock; try restarting transaction' : `fake ${f.err} password=himitsu123`);
  if (/^\d+$/.test(f.err)) e.errno = Number(f.err); else e.code = f.err;
  throw e;
}
const save = () => { if (process.env.FAKE_STATE) fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); };

async function query(sql, params = []) {
  if (/^SELECT 1 FROM stoc_master\.shops/.test(sql)) { hit('connect'); return [[{ 1: 1 }]]; }
  if (/information_schema\.COLUMNS WHERE TABLE_SCHEMA='stoc_sales'/.test(sql)) return [[{ c: 'utf8mb4_bin' }]];
  if (/information_schema\.(COLUMNS|STATISTICS)/.test(sql) && /IN \(/.test(sql)) return [[{ n: 2 }]];
  if (/information_schema/.test(sql)) return [[{ n: 1 }]];
  if (/^INSERT INTO stoc_master\.import_runs/.test(sql)) return [{ insertId: 1 }];
  if (/^UPDATE stoc_master\.import_runs/.test(sql)) { hit('run'); state.runErrors = params[5]; return [{}]; }
  if (/^SELECT 1 FROM stoc_sales\.stores/.test(sql)) { hit('stores'); return [[{ 1: 1 }]]; }
  if (/^INSERT( IGNORE)? INTO stoc_sales\./.test(sql)) { hit('carry'); return [{ affectedRows: 1 }]; }
  if (/^INSERT INTO stoc_master\.shops /.test(sql)) {
    hit('upsert');
    const width = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').length - 2; // first_seen_at・last_seen_at は NOW()
    for (let i = 0; i < params.length; i += width) if (!state.shops.includes(params[i])) state.shops.push(params[i]);
    return [{}];
  }
  if (/^INSERT INTO stoc_master\.shop_metrics_history/.test(sql)) { hit('history'); state.history += params.length / 4; return [{}]; }
  if (/^SELECT id, cid, fallback_key FROM/.test(sql)) return [state.shops.map((cid, i) => ({ id: i + 1, cid, fallback_key: null }))];
  if (/MIN\(id\) AS lo/.test(sql)) return [[{ lo: 1, hi: 10 }]];
  if (/^UPDATE stoc_master\.shops w JOIN/.test(sql)) { hit('link'); return [{ affectedRows: 1 }]; }
  return [[]];
}

const fake = { createPool: () => ({ query, execute: query, end: async () => save(), pool: { on() {} } }) };
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'mysql2/promise' ? fake : load.call(this, request, ...rest); };
require('../../src/dbRetry').DEFAULTS.sleep = async () => {};
