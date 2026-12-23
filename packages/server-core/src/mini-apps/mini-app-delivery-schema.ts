/** Core v67. The ledger is not an outbox: no replayable user input is stored here. */
export const miniAppDeliverySchema = {
  mini_app_bindings: `CREATE TABLE \`mini_app_bindings\` (
 \`user_id\` bigint unsigned NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`node_id\` varchar(255) NOT NULL,
  \`conversation_id\` varchar(255) NOT NULL,
  PRIMARY KEY (\`user_id\`,\`app_id\`),
  KEY \`mini_app_binding_app\` (\`app_id\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_deliveries: `CREATE TABLE \`mini_app_deliveries\` (
 \`delivery_id\` char(36) NOT NULL,
  \`user_id\` bigint unsigned NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`request_id\` varbinary(256) NOT NULL,
  \`digest\` char(64) NOT NULL,
  \`callback\` tinyint(1) NOT NULL,
  \`node_id\` varchar(255) NOT NULL,
  \`conversation_id\` varchar(255) NOT NULL,
  \`deadline\` bigint NOT NULL,
  \`status\` varchar(32) NOT NULL,
  \`receipt\` json DEFAULT NULL,
  \`result_digest\` char(64) DEFAULT NULL,
  \`finished_at\` bigint DEFAULT NULL,
  PRIMARY KEY (\`delivery_id\`),
  UNIQUE KEY \`mini_app_request\` (\`user_id\`,\`app_id\`,\`request_id\`),
  KEY \`mini_app_recovery\` (\`finished_at\`,\`node_id\`,\`deadline\`),
  KEY \`mini_app_delivery_app\` (\`app_id\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
};
