CREATE TABLE task (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  completed BOOLEAN NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  due_on DATE,
  position REAL
);
INSERT INTO task VALUES (1, 'Existing task', 0, '2001-01-01', 1024), (2, 'Finished task', 1, '2001-01-01', 2048);
