import db from "../setup.ts"

const deleteStmt = db.prepare(`
  DELETE FROM playlist_tracks
  WHERE playlist_id = $playlist_id AND track_id = $track_id
`);

const decrementItemCountStmt = db.prepare(`
    UPDATE playlists SET itemCount = MAX(itemCount - 1, 0) WHERE id = $playlist_id;
`);

export default function removeTrackFromPlaylist(playlistId: string, trackId: string): void {
    const res = deleteStmt.run({ $playlist_id: playlistId, $track_id: trackId });
    if (res.changes > 0) {
        decrementItemCountStmt.run({ $playlist_id: playlistId });
    }
}
