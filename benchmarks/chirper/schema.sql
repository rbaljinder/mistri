-- Exact Chirper benchmark schema & seed adapted from
-- laravel/laravel-framework-benchmarking-2026 (10 authors, 200 chirps).
CREATE DATABASE chirper_auth;

CREATE TABLE authors (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(255) NOT NULL,
  created_at TIMESTAMP,
  updated_at TIMESTAMP
);

CREATE TABLE chirps (
  id BIGSERIAL PRIMARY KEY,
  text VARCHAR(255) NOT NULL,
  author_id BIGINT NOT NULL REFERENCES authors(id),
  created_at TIMESTAMP,
  updated_at TIMESTAMP
);

INSERT INTO authors (id, username, created_at, updated_at)
SELECT g, 'author' || g, '2026-01-01 00:00:00', '2026-01-01 00:00:00'
FROM generate_series(1, 10) AS g;

INSERT INTO chirps (id, text, author_id, created_at, updated_at)
SELECT g, 'Chirp ' || g, ((g - 1) % 10) + 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'
FROM generate_series(1, 200) AS g;

ANALYZE;
