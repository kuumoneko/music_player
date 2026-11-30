import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseAppArgs } from "../lib/args.ts";

const dataDir = parseAppArgs(process.argv).dataDir || resolve(process.cwd(), "data");
mkdirSync(dataDir, { recursive: true });

const db = new Database(resolve(dataDir, "app_data.sqlite"), { create: true });

db.run("PRAGMA foreign_keys = ON;");

db.run(`
  CREATE TABLE IF NOT EXISTS artists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT CHECK(source IN ('youtube', 'local')),
    thumbnail TEXT,
    playlistId TEXT
  );

  CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT CHECK(source IN ('youtube', 'local')),
    thumbnail TEXT,
    duration INTEGER
  );

  CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT CHECK(source IN ('youtube', 'local')),
    thumbnail TEXT,
    duration INTEGER,
    releasedDate TEXT
  );

  CREATE TABLE IF NOT EXISTS track_artists (
    track_id TEXT,
    artist_id TEXT,
    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE,
    PRIMARY KEY (track_id, artist_id)
  );

  CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id TEXT,
    track_id TEXT,
    FOREIGN KEY(playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE,
    PRIMARY KEY (playlist_id, track_id)
  );

  CREATE TABLE IF NOT EXISTS user_data (
    key TEXT NOT NULL PRIMARY KEY, 
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS system (
    key TEXT NOT NULL PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS search_cache (
    search_key TEXT NOT NULL PRIMARY KEY,
    data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  type TEXT NOT NULL,
  source TEXT,
  message TEXT
  );
`);
db.run(`CREATE INDEX IF NOT EXISTS idx_log_date ON log(date);`);
const commands = [
  `ALTER TABLE tracks DROP COLUMN etag;`,
  `ALTER TABLE playlists DROP COLUMN etag;`,
  `ALTER TABLE artists DROP COLUMN etag;`,
  `ALTER TABLE track_artists DROP COLUMN artist_name;`,
  `ALTER TABLE tracks DROP COLUMN track_index;`,
  `ALTER TABLE tracks ADD COLUMN fileModifiedAt INTEGER;`,
  `ALTER TABLE tracks ADD COLUMN lastCheckedAt INTEGER;`,
  `ALTER TABLE tracks ADD COLUMN youtubeTrackId TEXT;`,
  `ALTER TABLE artists ADD COLUMN lastFetched INTEGER;`,
  `ALTER TABLE playlists ADD COLUMN lastFetched INTEGER;`,
  `ALTER TABLE artists ADD COLUMN cacheTtl INTEGER;`,
  `ALTER TABLE tracks ADD COLUMN etag TEXT;`,
  `ALTER TABLE playlists ADD COLUMN etag TEXT;`,
  `ALTER TABLE artists ADD COLUMN etag TEXT;`,
  `ALTER TABLE log ADD COLUMN source TEXT;`,
  `ALTER TABLE playlist_tracks ADD COLUMN position INTEGER;`,
  `ALTER TABLE playlist_tracks ADD COLUMN addedAt TEXT;`,
  `UPDATE OR IGNORE playlist_tracks SET position = (
    SELECT COUNT(*) FROM playlist_tracks pt2
    WHERE pt2.playlist_id = playlist_tracks.playlist_id
      AND pt2.rowid <= playlist_tracks.rowid
  ) - 1
  WHERE position IS NULL;`,
  `ALTER TABLE tracks ADD COLUMN deleted INTEGER;`,
  `ALTER TABLE playlists ADD COLUMN missingSince INTEGER;`,
  `ALTER TABLE playlists ADD COLUMN itemCount INTEGER;`,
];
for (const sql of commands) {
  try { db.run(sql); } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Re-running a migration is expected: schema drift commands fail on every
    // start once applied, and those are not worth a log row.
    const expected = /duplicate column name|no such column/i.test(message);
    if (expected) continue;
    try {
      db.run("INSERT INTO log (date, type, message) VALUES (datetime('now', 'localtime'), 'error', ?)", [message]);
    } catch { }
  }
}
// Backfill cached itemCount for local playlists created before the column
// existed (or with a NULL value). Restricted to 'local' because YouTube
// playlists may legitimately hold an API-reported count larger than the
// locally cached tracks; leaving those NULL preserves the UI fallback.
try {
  db.run(`
    UPDATE playlists
    SET itemCount = (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = playlists.id)
    WHERE source = 'local' AND itemCount IS NULL;
  `);
} catch { }

db.run(`PRAGMA cache_size = -2000;`);
db.run("PRAGMA shrink_memory;");
db.run("PRAGMA journal_mode = WAL;");

export default db;