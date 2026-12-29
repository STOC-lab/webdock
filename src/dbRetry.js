'use strict';
/**
 * MySQL の一時的な失敗の扱い(倉庫の取り込み・自動取り込み・夜間フォーム探しで共通)。
 *   ロックの失敗(1213 デッドロック / 1205 ロック待ち時間切れ): withRetry で少し待ってやり直す。
 *     1205 はふつう失敗した文だけ、1213 はトランザクション全体が取り消される。このため withRetry に渡すのは
 *     「自動コミットの1文」か「トランザクションの最初から最後まで全部」だけにする(トランザクションの途中の1文だけは渡さない)。
 *   接続の失敗(つながらない・切れた・サーバー停止中): ここではやり直さない。isTransient で見分けて、次の回に回す。
 */

const LOCK_ERRNOS = new Set([1213, 1205]); // ER_LOCK_DEADLOCK / ER_LOCK_WAIT_TIMEOUT
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'ER_CON_COUNT_ERROR', 'ER_SERVER_SHUTDOWN',
]);
// 1040 接続数の上限 / 1053 サーバー停止中 / 1203 ユーザーの接続数の上限 / 2002・2003・2006・2013 接続できない・切れた / 4031 無通信で切断
const TRANSIENT_ERRNOS = new Set([1040, 1053, 1203, 2002, 2003, 2006, 2013, 4031]);
const EXIT_TEMPFAIL = 75; // 取り込みの子プロセスが「一時的な失敗。あとでやり直せる」と知らせる終了コード

const isLockError = (e) => !!e && LOCK_ERRNOS.has(e.errno);

/** 接続の失敗か(e.cause に元のエラーがあれば、それも見る) */
function isTransient(e) {
  if (!e) return false;
  if (TRANSIENT_CODES.has(e.code) || TRANSIENT_ERRNOS.has(e.errno)) return true;
  if (/connection is in closed state/i.test(String(e.message || ''))) return true;
  return e.cause && e.cause !== e ? isTransient(e.cause) : false;
}

/** 既定値。テストは sleep を差し替える */
const DEFAULTS = {
  attempts: 5,
  baseMs: 200,
  sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
  random: Math.random,
  log: (m) => console.error(m),
};

/** fn を実行する。ロックの失敗だけ、だんだん長く待って(ばらつきを入れて)やり直す。ほかの失敗はそのまま投げる */
async function withRetry(fn, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (!isLockError(e) || attempt >= o.attempts) throw e;
      const ms = o.baseMs * 2 ** (attempt - 1) + Math.floor(o.random() * o.baseMs);
      o.log(`ロックの競合(${e.errno})のため、${ms}ミリ秒待ってやり直します(${attempt}/${o.attempts - 1})`);
      await o.sleep(ms);
    }
  }
}

module.exports = { isLockError, isTransient, withRetry, EXIT_TEMPFAIL, DEFAULTS };
