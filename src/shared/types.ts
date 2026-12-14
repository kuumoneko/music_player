export type AppRPCType = {
    requests: {
            getMusicData: {
                params: {
                    type: MusicType, source: MusicSource, id: string
                },
                response: Track | Playlist | Artist | null
            },
            searchMusic: {
                params: { type: MusicType, source: MusicSource, query: string },
                response: { tracks: Track[], playlists: Playlist[], artists: Artist[], continuation?: string }
            },
            searchMore: {
                params: { type: MusicType, source: MusicSource, query: string, continuation: string },
                response: { tracks: Track[], playlists: Playlist[], artists: Artist[], continuation?: string }
            },
            getHomeData: {
                params: {},
                response: {
                    artists: Artist[],
                    playlists: Playlist[],
                    tracks: Track[],
                    newTracks: Track[],
                }
            },
            getHomeFeed: {
                params: {},
                response: {
                    sections: HomeFeedSection[],
                }
            },
            getHomeFeedSnapshot: {
                params: {},
                response: HomeFeedSnapshot
            },
            getHomeFeedSections: {
                params: { keys: HomeFeedSectionKey[] },
                response: { updates: HomeFeedSectionUpdate[] }
            },
            getIsLocal: {
                params: null,
                response: boolean
            },
            downloadMusic: {
                params: null,
                response: string
            },
            getDownloadStatus: {
                params: null,
                response: { data: string, track: string }
            },
            toggleQuitOnClose: {
                params: null,
                response: null
            },
            isQuitOnClose: {
                params: null,
                response: boolean
            },
            togglePlayPause: {
                params: null,
                response: null
            },
            getUserData: {
                params: keyof UserData,
                response: UserData[keyof UserData]
            },
            setUserData: {
                params: { key: keyof UserData, data: any },
                response: unknown
            },
            getPlayingData: {
                params: null,
                response: {
                    shuffle: Shuffle,
                    repeat: Repeat,
                    isPlaying: boolean,
                    isLoading: boolean,
                    playedTrack: string[],
                    current: {
                        time: number, duration: number
                    },
                    abLoop: { a: number, b: number } | null
                }
            },
            next: {
                params: null,
                response: null
            },
            previous: {
                params: null,
                response: null
            },
            seekTo: {
                params: number,
                response: null
            },
            setAbLoop: {
                params: { a: number, b: number } | null,
                response: null
            },
            setSleep: { params: SleepMode, response: null },
            getSleep: { params: null, response: SleepMode },
            isHasDiscordRPC: {
                params: null,
                response: boolean | string
            },
            connectDiscordRPC: {
                params: null,
                response: string // username
            },
            disconnectDiscordRPC: {
                params: null,
                response: null
            },
            getQueueData: {
                params: string[],
                response: (Track | Playlist | Artist | null)[]
            },
            sendError: {
                params: Error,
                response: void
            },
            addToBatchQueue: {
                params: { source: MusicSource, type: MusicType, id: string },
                response: null
            },
            playNext: {
                params: { track: Track },
                response: boolean
            },
            getImageDataUri: {
                params: string,
                response: string | null
            },
            createPlaylist: {
                params: { name: string },
                response: Playlist
            },
            deletePlaylist: {
                params: { id: string },
                response: void
            },
            getUserPlaylists: {
                params: {},
                response: Playlist[]
            },
            addToPlaylist: {
                params: { playlistId: string, track: Track },
                response: void
            },
            removeFromPlaylist: {
                params: { playlistId: string, trackId: string },
                response: void
            },
            getYoutubeApiKeys: {
                params: null,
                response: string[]
            },
            addYoutubeApiKey: {
                params: { key: string },
                response: string[]
            },
            removeYoutubeApiKey: {
                params: { key: string },
                response: string[]
            },
            importYoutubeApiKeys: {
                params: { keys: string[] },
                response: string[]
            },
            getYtCookies: {
                params: null,
                response: string
            },
            setYtCookies: {
                params: { cookies: string },
                response: string
            },
            clearYtCookies: {
                params: null,
                response: string
            },
            resolveThumbnailUrl: {
                params: { id: string, type: MusicType },
                response: string | null
            },
            getGoogleAuthStatus: {
                params: null,
                response: GoogleAuthState
            },
            saveGoogleCredentials: {
                params: { clientId: string, clientSecret: string },
                response: void
            },
            clearGoogleCredentials: {
                params: null,
                response: void
            },
            signInWithGoogle: {
                params: null,
                response: { success: boolean; authUrl?: string; port?: number }
            },
            signOut: {
                params: null,
                response: void
            },
            getUserYoutubePlaylists: {
                params: null,
                response: Playlist[]
            },
            getUserYoutubeSubscriptions: {
                params: null,
                response: Artist[]
            },
            getUserYoutubePlaylistTracks: {
                params: { playlistId: string },
                response: Track[]
            },
            writeLog: {
                params: { type: "info" | "error", source?: string, message: string },
                response: void
            },
            rehashLocalFiles: {
                params: null,
                response: void
            },
            getPoTokenStatus: {
                params: null,
                response: { enabled: boolean; lastMintAt: string | null; lastError: string | null }
            },
            setPoTokenEnabled: {
                params: { enabled: boolean },
                response: boolean
            }
        },
        messages: {
            timeUpdate: { time: number; isPlaying: boolean }
            playerStateChange: { isPlaying: boolean; isLoading: boolean; duration: number; isLived: boolean }
            currentTrackChanged: { source: string; id: string; title: string; thumbnail: string; artist: string; artistId: string }
            settingsChanged: { shuffle: Shuffle; repeat: Repeat; volume: number }
            /** A-B loop range for the current track; nulls clear it. */
            abLoopChanged: { a: number | null; b: number | null }
            queueChanged: {
                manualQueue: string[];
                upcoming: string[];
                playQueue: string[];
                batchQueue: string[];
                nextfrom: string;
                playedTrack: string[];
            }
            error: { message: string; stack?: string; transient?: boolean; id?: string }
            /** Playback hit a transient failure and is being recovered. */
            "player-retrying": { id: string; attempt: number; error?: string; time?: number }
            /** Backoff tick for an in-flight playback retry. */
            "network-retry": { id: string; attempt: number; error?: string; time?: number; delayMs?: number }
            /** Playback recovered after a transient network failure. */
            "network-restored": { id?: string; attempt?: number; time?: number; recovered: boolean }
        }
}

export enum MusicType {
    Artist = "artist",
    Playlist = "playlist",
    Track = "track",
    Local = "local"
}

export enum MusicSource {
    Youtube = "youtube",
    Local = "local"
}

export enum Shuffle {
    Disable = 0,
    Enable = 1
}

export enum Repeat {
    Disable = 0,
    One = 1,
    All = 2
}

export enum SleepMode {
    no = "nosleep",
    five = "after 5 minutes",
    ten = "after 10 minutes",
    fifteen = "after 15 minutes",
    thirty = "after 30 minutes",
    fortyfive = "after 45 minutes",
    hour = "after 1 hour",
    eot = "end of this track"
}

export interface Artist {
    name: string,
    id: string,
    source: MusicSource,
    tracks: Track[],
    thumbnail: string,
    playlistId: string,
    lastFetched?: number,
    cacheTtl?: number,
    etag?: string
}

export interface Playlist {
    name: string,
    id: string,
    source: MusicSource,
    tracks?: Track[],
    ids?: string[],
    addedAt?: string[],
    thumbnail: string,
    duration: number,
    itemCount?: number,
    lastFetched?: number,
    etag?: string
}

export interface Track {
    name: string,
    id: string,
    artist: { id: string, name: string }[],
    source: MusicSource,
    thumbnail: string,
    duration: number,
    releasedDate: string,
    index?: number,
    fileModifiedAt?: number,
    youtubeTrackId?: string,
    etag?: string,
    deleted?: boolean
}

export interface SearchResult {
    tracks: Track[],
    playlists: Playlist[],
    artists: Artist[],
    // InnerTube pagination token; omitted when the provider has no further page (or the
    // result came from cache - cached tokens are deliberately stripped, they go stale).
    continuation?: string
}

export interface HomeFeedSection {
    title: string;
    type: "trending" | "subscriptions" | "continue_listening" | "recently_played" | "pinned_artists" | "pinned_playlists" | "pinned_tracks" | "pinned_new_tracks" | "mixed";
    items: (Track | Artist | Playlist)[];
    itemType: "track" | "artist" | "playlist";
}

export type HomeFeedSectionKey =
    | "recently_played"
    | "pinned_artists"
    | "pinned_playlists"
    | "pinned_tracks"
    | "browse"
    | "pinned_new_tracks";

export type HomeFeedSectionStatus = "pending" | "ready" | "error";

// Full replacement for one key. `browse` may yield several HomeFeedSection rows,
// so an update always carries the whole array for its key and merges by key only.
export interface HomeFeedSectionUpdate {
    key: HomeFeedSectionKey;
    status: HomeFeedSectionStatus;
    sections: HomeFeedSection[];
    error?: string;
    at: number;
    loadVersion: number;
}

export interface HomeFeedSnapshot {
    version: string;
    sections: Partial<Record<HomeFeedSectionKey, HomeFeedSection[]>>;
    pending: HomeFeedSectionKey[];
    failed: HomeFeedSectionKey[];
}

export enum Status {
    idle = "idle",
    downloading = "downloading",
    done = "done",
    env = "env",
    prepare = "prepare",
    error = "error"
}

export interface GoogleTokens {
    access_token: string;
    refresh_token: string;
    expiry_date: number;
    scope: string;
    token_type: string;
}

export type GoogleAuthReason = "expired" | "revoked" | "manual";

export interface GoogleAuthState {
    isSignedIn: boolean;
    email?: string;
    expiresAt?: number;
    reason?: GoogleAuthReason;
}

export interface UserData {
    repeat: Repeat,
    shuffle: Shuffle,
    volume: number,
    currentPlaying: {
        source: MusicSource, id: string, title: string, thumbnail: string, artist: string, artistId: string, index?: number
    },
    nextfrom: string,
    playedTrack: string[],
    QuitOnClose: boolean,
    closeToTray: boolean,
    current: {
        duration: number, isLived: boolean
    },
    isPlaying: boolean,
    isLoading: boolean,
    playQueue: string[],
    manualQueue: string[],
    batchQueue: string[],
    folder: string,
    pin: string[],
    downloadQueue: string[],
    ytSignatureTimestamp: number,
    ytPlayerId?: string,
    youtubeApiKeys: string[],
    equalizerBands: EqualizerBand[],
    equalizerEnabled: boolean,
    googleOAuthTokens?: GoogleTokens,
    googleUserEmail?: string,
    googleAuthFailureReason?: GoogleAuthReason,
    ytCookies?: string,
    youtubePlaylists?: Playlist[],
    youtubePlaylistsEtag?: string,
    youtubeSubscriptions?: Artist[],
    youtubeSubscriptionsEtag?: string,
    brokenPins?: Record<string, { at: number, name: string }>,
    homeFeedSectionsVersion?: string,
    homeFeedSections?: { sections: HomeFeedSection[], at: number },
    homeFeedProgressive?: {
        version: string,
        pinKey: string,
        at: number,
        sections: Partial<Record<HomeFeedSectionKey, HomeFeedSection[]>>,
        failed: HomeFeedSectionKey[]
    },
    themeMode?: "system" | "light" | "dark",
    dynamicAccent?: boolean,
    showMiniPlayer?: boolean,
    recentSearches?: string[],
    windowSize?: { width: number, height: number, isMaximized: boolean },
    uiState?: { page: string }
    /** Internal: backup of stale values cleared during startup validation. */
    __stale_nextfrom_backup?: string;
    __stale_batchQueue_backup?: unknown[];
}

export interface System {
    isLocal: boolean | null,
    isDiscord: boolean | null,
    appPort: number | null,
    DiscordClientId: string,
    googleClientId?: string,
    googleClientSecret?: string,
    youtubeApiKeys?: string[],
    botguardEnabled?: boolean
}

export interface EqualizerBand {
    freq: number;
    gain: number;
}

export interface DownloadItem {
    id: string[],
    title: string,
    metadata: {
        artist: string,
        year: string,
        thumbnail: string,
        source: string
    }
}
