-- お店発見伝(omiseni-go.jp)の無料掲載の申込を取り込む表。何度実行しても安全。
-- 適用: mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_015.sql   (先に warehouse_migrate_010.sql を適用しておくこと。stoc_wh は stoc_master の全権限を持つのでそのまま作れる)
-- 取り消し: sql/warehouse_migrate_015_rollback.sql
-- この移行だけでは動きは変わらない(表を使うのは cli/import-omiseni-listings.js)。
--
-- omiseni_listing_requests: お店発見伝の無料掲載申込(1申込1行。id はお店発見伝側の uuid)
--   申込内容の列(applied_at〜marketing_opt_in, fetched_at): cli/import-omiseni-listings.js が取り込むたびに更新する。applied_at は日本時間
--   判定の列(shop_id〜match_note): 「倉庫から問い合わせを送った店(webdock_sends)からの申込か」の判定結果。cli/import-omiseni-listings.js が書く
--     shop_id=倉庫 shops.id / send_id=その申込より前の、その店の最新の送信(webdock_sends.id) / match_method='id'(source_id から店IDが取れた) か 'phone'(電話番号が1店だけと一致)
--     match_note=判定しなかった理由(例: 電話が複数の店と一致(3店))
--   STOC列(stoc_store_id〜stoc_note): STOC営業管理が店を登録して印を付けるときに書く。WEBドックは書かない(取り込みでも消さない)
SET @db = 'stoc_master';

CREATE TABLE IF NOT EXISTS stoc_master.omiseni_listing_requests (
  id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  applied_at DATETIME NOT NULL,
  company_name VARCHAR(255) NULL,
  representative VARCHAR(255) NULL,
  phone VARCHAR(64) NULL,
  phone_digits VARCHAR(20) NULL,
  email VARCHAR(255) NULL,
  industry VARCHAR(100) NULL,
  entered_by VARCHAR(10) NULL,
  source VARCHAR(20) NULL,
  source_id VARCHAR(40) NULL,
  marketing_opt_in TINYINT NULL,
  fetched_at DATETIME NOT NULL,
  shop_id BIGINT NULL,
  send_id BIGINT UNSIGNED NULL,
  match_method VARCHAR(10) NULL,
  matched_at DATETIME NULL,
  match_note VARCHAR(255) NULL,
  stoc_store_id BIGINT NULL,
  stoc_linked_at DATETIME NULL,
  stoc_note VARCHAR(255) NULL,
  KEY idx_applied (applied_at),
  KEY idx_phone_digits (phone_digits),
  KEY idx_shop (shop_id),
  KEY idx_shop_linked (shop_id, stoc_linked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
