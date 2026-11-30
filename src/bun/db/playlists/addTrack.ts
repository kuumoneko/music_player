import db from "../setup.ts"
import type { Track } from "../../../shared/types.ts";
import writeTracks from "../tracks/write.ts";

const insertTrackStmt = db.prepare(`
  INSERT INTO playlist_tracks (playlist_id, track_id, position, addedAt)
  SELECT $playlist_id, $track_id,
    COALESCE((SELECT MAX(position) + 1 FROM playlist_tracks WHERE playlist_id = $playlist_id), 0),
    datetime('now')
  WHERE NOT EXISTS (SELECT 1 FROM playlist_tracks WHERE playlist_id = $playlist_id AND track_id = $track_id)
`);

const updateItemCountStmt = db.prepare(`
    UPDATE playlists SET itemCount = COALESCE(itemCount, 0) + 1 WHERE id = $playlist_id;
`);

export default function addTrackToPlaylist(playlistId: string, track: Track): void {
    writeTracks([track]);
    const res = insertTrackStmt.run({ $playlist_id: playlistId, $track_id: track.id });
    if (res.changes > 0) {
        updateItemCountStmt.run({ $playlist_id: playlistId });
    }
}
