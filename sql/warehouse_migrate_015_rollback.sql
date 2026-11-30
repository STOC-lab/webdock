-- warehouse_migrate_015.sql の取り消し。お店発見伝の申込の取り込み表を消す(取り込んだ申込・判定・STOC列の印もすべて消えるので、消す前にバックアップを取ること)。
-- 実行: mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_015_rollback.sql
-- 先に cron(/etc/cron.d/webdock-omiseni-listings)を外しておくこと。他の表には触らない。
DROP TABLE IF EXISTS stoc_master.omiseni_listing_requests;
