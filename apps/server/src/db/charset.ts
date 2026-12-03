import type { Pool } from 'mysql2/promise';

const CHARSET = 'utf8mb4';
const COLLATION = 'utf8mb4_bin';

/**
 * Refuses to migrate a database whose defaults would store text in 3-byte `utf8` (emoji fail to insert) or
 * compare it case-insensitively (`openid`, category names and object keys would collide). Design D1.
 */
export async function requireUtf8mb4Bin(pool: Pick<Pool, 'query'>) {
  const [rows] = await pool.query('SELECT @@character_set_database AS charset, @@collation_database AS collation');
  const [row] = rows as { charset: string; collation: string }[];
  if (row?.charset !== CHARSET || row.collation !== COLLATION) {
    throw new Error(
      `数据库字符集必须是 ${CHARSET}、排序规则必须是 ${COLLATION}，当前为 ${row?.charset}/${row?.collation}：` +
      `请执行 ALTER DATABASE <库名> CHARACTER SET ${CHARSET} COLLATE ${COLLATION}，或在云托管控制台修改参数后重试`,
    );
  }
}
