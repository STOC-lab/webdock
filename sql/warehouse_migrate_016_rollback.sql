-- warehouse_migrate_016.sql の取り消し。食べログ・HPBの掲載の表を消す(取り込んだ掲載と初回検知の日時もすべて消えるので、消す前にバックアップを取ること)。
-- 実行: mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_016_rollback.sql
-- 先に自動取り込みの cron(/etc/cron.d/webdock-inbox-import)を止めるか、PC側から食べログ・HPBを送るのをやめること。他の表には触らない。
DROP TABLE IF EXISTS stoc_master.tabelog_listings;
DROP TABLE IF EXISTS stoc_master.hpb_listings;
DROP TABLE IF EXISTS stoc_master.source_import_runs;
