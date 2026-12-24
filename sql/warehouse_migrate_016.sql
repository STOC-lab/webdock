-- 食べログ・ホットペッパービューティー(HPB)の掲載を取り込む表(第1段階: 取り込みの土台)。何度実行しても安全。
-- 適用: mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_016.sql   (stoc_wh は stoc_master の全権限を持つのでそのまま使える)
-- 取り消し: sql/warehouse_migrate_016_rollback.sql
-- この移行だけでは動きは変わらない(表を使うのは cli/source-import.js と管理画面の集計)。倉庫の店の表(shops)には触らない。
--
-- tabelog_listings / hpb_listings: 掲載1件1行(キーは掲載元の店舗コード)。同じ店かどうかの判定(名寄せ)は、まだしていない。
--   first_seen_at = 初めて取り込んだ日時(更新では変えない)。last_seen_at・seen_count・last_file は取り込むたびに更新。
--   tel_digits / reserve_tel_digits = 電話番号の数字だけ。lat_cell / lng_cell = 緯度経度を100倍して切り捨てた升目(近くの店を引く索引用)。
--   open_date_precision = 'day'(日まで) / 'month'(月までしか書かれていない。open_date は1日にしている)。
--   extra = 上の列にない項目を { 見出し: 値 } で持つ(空の値は持たない)。
-- source_import_runs: ファイルごとの読込・新規・更新・重複(同じファイルに同じ店舗コード)・スキップ・エラー。

CREATE TABLE IF NOT EXISTS stoc_master.tabelog_listings (
  shop_code VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  genre VARCHAR(255) NULL,
  tel VARCHAR(100) NULL,
  reserve_tel VARCHAR(100) NULL,
  postal VARCHAR(16) NULL,
  address VARCHAR(500) NULL,
  prefecture VARCHAR(10) NULL,
  homepage_url VARCHAR(1000) NULL,
  official_account VARCHAR(1000) NULL,
  open_date_raw VARCHAR(100) NULL,
  open_date DATE NULL,
  open_date_precision VARCHAR(5) NULL,
  business_status VARCHAR(100) NULL,
  rating DECIMAL(3,2) NULL,
  review_count INT NULL,
  paid_member VARCHAR(50) NULL,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  detail_url VARCHAR(1000) NULL,
  fetched_at DATETIME NULL,
  tel_digits VARCHAR(20) NULL,
  reserve_tel_digits VARCHAR(20) NULL,
  has_homepage TINYINT NOT NULL DEFAULT 0,
  extra JSON NULL,
  lat_cell INT GENERATED ALWAYS AS (FLOOR(lat * 100)) VIRTUAL,
  lng_cell INT GENERATED ALWAYS AS (FLOOR(lng * 100)) VIRTUAL,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  last_file VARCHAR(255) NULL,
  seen_count INT NOT NULL DEFAULT 1,
  KEY idx_tel (tel_digits),
  KEY idx_reserve_tel (reserve_tel_digits),
  KEY idx_latlng (lat_cell, lng_cell),
  KEY idx_prefecture (prefecture),
  KEY idx_first_seen (first_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stoc_master.hpb_listings (
  shop_code VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  name_kana VARCHAR(255) NULL,
  category VARCHAR(255) NULL,
  tel VARCHAR(100) NULL,
  postal VARCHAR(16) NULL,
  address VARCHAR(500) NULL,
  prefecture VARCHAR(10) NULL,
  homepage_url VARCHAR(1000) NULL,
  rating DECIMAL(3,2) NULL,
  review_count INT NULL,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  detail_url VARCHAR(1000) NULL,
  area VARCHAR(255) NULL,
  fetched_at DATETIME NULL,
  tel_digits VARCHAR(20) NULL,
  has_homepage TINYINT NOT NULL DEFAULT 0,
  extra JSON NULL,
  lat_cell INT GENERATED ALWAYS AS (FLOOR(lat * 100)) VIRTUAL,
  lng_cell INT GENERATED ALWAYS AS (FLOOR(lng * 100)) VIRTUAL,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  last_file VARCHAR(255) NULL,
  seen_count INT NOT NULL DEFAULT 1,
  KEY idx_tel (tel_digits),
  KEY idx_latlng (lat_cell, lng_cell),
  KEY idx_prefecture (prefecture),
  KEY idx_first_seen (first_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stoc_master.source_import_runs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  source VARCHAR(10) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  started_at DATETIME NOT NULL,
  finished_at DATETIME NULL,
  rows_read BIGINT NOT NULL DEFAULT 0,
  inserted BIGINT NOT NULL DEFAULT 0,
  updated BIGINT NOT NULL DEFAULT 0,
  duplicates BIGINT NOT NULL DEFAULT 0,
  skipped BIGINT NOT NULL DEFAULT 0,
  errors TEXT NULL,
  KEY idx_started (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
