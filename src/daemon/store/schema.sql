CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  tool            TEXT NOT NULL,
  cwd             TEXT NOT NULL,
  command         TEXT,
  profile         TEXT,
  pane_id         TEXT,
  tab_label       TEXT,
  cli_session_id  TEXT,
  status          TEXT NOT NULL,
  exit_code       INTEGER,
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  closed_at       INTEGER,
  pinned_at       INTEGER,
  log_root        TEXT
);

CREATE INDEX IF NOT EXISTS sessions_status_idx
  ON sessions(status, last_seen_at);

CREATE TABLE IF NOT EXISTS panes (
  pane_id           TEXT PRIMARY KEY,
  tool              TEXT,
  active_session_id TEXT
);

CREATE TABLE IF NOT EXISTS history (
  tool     TEXT NOT NULL,
  name     TEXT NOT NULL,
  path     TEXT NOT NULL,
  used_at  INTEGER NOT NULL,
  PRIMARY KEY (tool, path)
);

-- 세로탭 그룹: one screen of 2 or 4 slots. Membership lives on the session
-- row (group_id / group_slot), separate from pane_id so the 영역별 탭 layout
-- keeps each tab's original place.
CREATE TABLE IF NOT EXISTS tab_groups (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  layout      TEXT NOT NULL,
  sort_order  INTEGER NOT NULL,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  color       TEXT,
  closed_at   INTEGER
);

-- Small UI values that belong with the tabs (e.g. the screen last shown).
CREATE TABLE IF NOT EXISTS ui_state (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- 탭 예약 작업 (docs/superpowers/specs/2026-12-07-tab-schedule-design.md).
-- session_id follows the tab across reopen (new row id); target_label is the
-- tab's name when the schedule was added, kept for the log after the row goes.
CREATE TABLE IF NOT EXISTS schedules (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  target_label  TEXT,
  kind          TEXT NOT NULL,
  time_hm       TEXT,
  days          INTEGER,
  once_at       INTEGER,
  prompt        TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_slot_at  INTEGER
);

-- One row per run (due, missed or run now); the newest RUNS_KEEP are kept.
CREATE TABLE IF NOT EXISTS schedule_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id    TEXT NOT NULL,
  schedule_name  TEXT NOT NULL,
  target_label   TEXT,
  slot_at        INTEGER NOT NULL,
  manual         INTEGER NOT NULL DEFAULT 0,
  started_at     INTEGER NOT NULL,
  delivered_at   INTEGER,
  session_id     TEXT,
  outcome        TEXT NOT NULL,
  reason         TEXT,
  work_state     TEXT,
  work_end_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_started ON schedule_runs(started_at DESC);