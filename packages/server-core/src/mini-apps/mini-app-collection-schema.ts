// Frozen v82 layout. A generation has one summary per record. Each slot is a
// binary tuple including the full key, so continuation is a single range seek.
const slots = Array.from({ length: 8 }, (_, i) => 'sort_' + i);
const scope =
  '  `user_id` bigint unsigned NOT NULL,\n  `app_id` char(36) NOT NULL,\n  `collection_id` varbinary(32) NOT NULL,\n  `generation` int unsigned NOT NULL,\n';
const tail = ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const owner = '`user_id`,`app_id`,`collection_id`,`generation`';
export const collectionSchema = {
  mini_app_collections:
    'CREATE TABLE `mini_app_collections` (\n' +
    scope +
    '  `spec` blob NOT NULL,\n  `checkpoint` varbinary(512) DEFAULT NULL,\n  `state` tinyint unsigned NOT NULL,\n  `started_at` bigint NOT NULL,\n  PRIMARY KEY (' +
    owner +
    '),\n  KEY `by_app` (`app_id`)\n' +
    tail,
  mini_app_indexes:
    'CREATE TABLE `mini_app_indexes` (\n' +
    scope +
    '  `data_key` varbinary(512) NOT NULL,\n  `revision` bigint unsigned NOT NULL,\n  `projection` blob NOT NULL,\n  `expires_at` bigint DEFAULT NULL,\n' +
    slots.map((k) => '  `' + k + '` varbinary(1536) DEFAULT NULL,\n').join('') +
    '  PRIMARY KEY (' +
    owner +
    ',`data_key`),\n  KEY `by_app` (`app_id`),\n' +
    slots.map((k) => '  KEY `' + k + '` (' + owner + ',`' + k + '`)').join(',\n') +
    '\n' +
    tail
};
