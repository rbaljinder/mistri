import Fastify from 'fastify';
import pg from 'pg';

pg.types.setTypeParser(20, (val) => Number(val));

const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? 'postgres://bench:bench@127.0.0.1:54329/chirper',
  max: 20,
});

function formatChirp(row) {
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

const app = Fastify({ logger: false });

app.get('/hello', async () => ({ hello: 'world' }));

app.get('/api/v1/chirps', async (request) => {
  const before = request.query?.before ? Number(request.query.before) : null;
  const after = request.query?.after ? Number(request.query.after) : null;

  if (after && Number.isSafeInteger(after) && after > 0) {
    const res = await pool.query({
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
    const res = await pool.query({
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

  const res = await pool.query({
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
});

app.get('/api/v1/chirps/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return reply.code(400).send({ error: 'Invalid chirp id' });
  }
  const res = await pool.query({
    name: 'chirp_detail',
    text: `SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
           FROM chirps c
           JOIN authors a ON a.id = c.author_id
           WHERE c.id = $1`,
    values: [id],
  });
  const row = res.rows[0];
  if (!row) {
    return reply.code(404).send({ error: 'Not found' });
  }
  return formatChirp(row);
});

const port = Number(process.env.PORT ?? 43330);
await app.listen({ host: '127.0.0.1', port });
console.log(`Fastify listening on http://127.0.0.1:${port}`);
