import { Pool, types } from 'pg';

types.setTypeParser(20, (val: string) => Number(val));

const globalForPg = globalThis as typeof globalThis & { __chirperPool?: Pool };

export const pool =
  globalForPg.__chirperPool ??
  new Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://bench:bench@127.0.0.1:54329/chirper',
    max: 20,
  });

globalForPg.__chirperPool = pool;

export interface ChirpRow {
  id: number;
  text: string;
  author_id: number;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  author_username: string;
}

export function formatChirp(row: ChirpRow) {
  return {
    id: row.id,
    text: row.text,
    author_id: row.author_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    author: {
      id: row.author_id,
      username: row.author_username,
    },
  };
}

export async function queryFeed(beforeParam: string | null, afterParam: string | null) {
  const before = beforeParam ? Number(beforeParam) : null;
  const after = afterParam ? Number(afterParam) : null;

  if (after && Number.isSafeInteger(after) && after > 0) {
    const res = await pool.query<ChirpRow>({
      name: 'chirps_after',
      text: `SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.id > $1
             ORDER BY c.id ASC
             LIMIT 51`,
      values: [after],
    });
    const hasPrev = res.rows.length > 50;
    const rows = (hasPrev ? res.rows.slice(0, 50) : res.rows).reverse();
    const firstId = rows[0]?.id;
    const lastId = rows[rows.length - 1]?.id;
    return {
      data: rows.map(formatChirp),
      next_page_url: lastId ? `/api/v1/chirps?before=${lastId}` : null,
      prev_page_url: hasPrev && firstId ? `/api/v1/chirps?after=${firstId}` : null,
    };
  }

  if (before && Number.isSafeInteger(before) && before > 0) {
    const res = await pool.query<ChirpRow>({
      name: 'chirps_before',
      text: `SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.id < $1
             ORDER BY c.id DESC
             LIMIT 51`,
      values: [before],
    });
    const hasNext = res.rows.length > 50;
    const rows = hasNext ? res.rows.slice(0, 50) : res.rows;
    const firstId = rows[0]?.id;
    const lastId = rows[rows.length - 1]?.id;
    return {
      data: rows.map(formatChirp),
      next_page_url: hasNext && lastId ? `/api/v1/chirps?before=${lastId}` : null,
      prev_page_url: firstId ? `/api/v1/chirps?after=${firstId}` : null,
    };
  }

  const res = await pool.query<ChirpRow>({
    name: 'chirps_latest',
    text: `SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
           FROM chirps c
           JOIN authors a ON a.id = c.author_id
           ORDER BY c.id DESC
           LIMIT 51`,
  });
  const hasNext = res.rows.length > 50;
  const rows = hasNext ? res.rows.slice(0, 50) : res.rows;
  const lastId = rows[rows.length - 1]?.id;
  return {
    data: rows.map(formatChirp),
    next_page_url: hasNext && lastId ? `/api/v1/chirps?before=${lastId}` : null,
    prev_page_url: null,
  };
}

export async function queryDetail(id: number) {
  const res = await pool.query<ChirpRow>({
    name: 'chirp_detail',
    text: `SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
           FROM chirps c
           JOIN authors a ON a.id = c.author_id
           WHERE c.id = $1`,
    values: [id],
  });
  const row = res.rows[0];
  return row ? formatChirp(row) : null;
}
