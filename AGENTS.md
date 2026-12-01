# KuumoApp v7

Windows-only music player (YouTube + local). **Stack**: Bun/TS backend (`src/bun/`) + WinUI 3 C# frontend (`app-winui/KuumoApp/`). No React, no Electrobun (`README.md` is stale).
- **IPC**: WebSocket JSON-RPC; contract in `src/shared/types.ts` (`AppRPCType`).
- **Audio**: `libmpv.dll` + FFmpeg DLLs (`avcodec`/`avformat`) via `bun:ffi` `dlopen` (no yt-dlp/ffmpeg CLI).
- **DB**: `bun:sqlite` (`user_data`, `system` KV tables) at `%APPDATA%\KuumoApp\app_data.sqlite` (shared between `dev` and installed app `F:\KuumoApp`).

## Directory Map
- `src/bun/`: `index.ts` (entry, prints `KUUMO_WS=`), `controllers/` (home, music, search, download), `db/` (barrel `../db/index.ts` only), `music/` (`Player`, `play.ts` mpv EventEmitter, `resolvers`, `youtube/`, `youtube-data-api/index.ts`), `rpc/` (`ws-server.ts`, `handlers.ts`), `ffmpeg/`, `auth/google.ts`, `queue/manager.ts`, `lib/` (`args`, `crypto`, `env`, `retry`), `cache/`, `discord/`
- `src/shared/`: `types.ts` (`AppRPCType`, models, enums), `constants.ts`, `time.ts`, `utils/formatArtist.ts`
- `app-winui/KuumoApp.slnx`:
  - `KuumoApp/`: `Views/` (ShellPage, HomePage, SearchPage, DetailPage, DownloadsPage, LocalPage, SettingsPage...), `Controls/`, `Services/` (`RpcClient.cs`, `RpcApi.cs` 60s timeout, `BunHostService.cs`, `AppServices.cs`)
  - `Launcher/`: single-file launcher `KuumoApp.exe` → spawns `app\KuumoApp.exe` + `app\backend\` (`bun.exe` + `index.js`)
- `scripts/`: `build.ts`, `package.ts` (`PUBLISH_TRIM`), `release.ts`, `dev.ts`, `dev-artifacts.ts`, `encrypt-credentials.ts`, `test-rpc.ts`, `CheckShortcut/`, `StampIcon/`
- `tests/`: `unit/` (`bun/`, `shared/`), `helpers/preload.ts` (isolates DB), `fixtures/`, `manual/refresh-artist.ts`
- `setup.iss` (Inno Setup), `package.json`, `tsconfig.json` (`strict`, `noUnusedLocals/Parameters`, `@/*` → `./src/*`)
- **Gitignored — never edit/read**: `bin/`, `build/`, `artifacts/`, `assets/`, `data/`, `apikeys/`, and all `bin/` + `obj/` folders.

## Commands (Bun only, never npm; PowerShell 5.1 — no `&&`)
| Command | Purpose |
|---|---|
| `bun run typecheck` | `typecheck:bun` + `typecheck:dotnet` (main verification gate) |
| `bun run test` | `bun test tests/unit` (`test:integration` is manual) |
| `bun run build` | `Bun.build` → `build/backend.js` + copies `bin/` DLLs |
| `bun run package` | Release pipeline per profile → `artifacts/*.exe` |
| `bun run dev` | Host dev loop. Flags: `--force`, `--stop`, `--skip-backend`, `--skip-winui` (never run installed `F:\KuumoApp` concurrently) |
| `bun run encrypt-credentials` | Encrypt `apikeys/<profile>.json` → `data/system.json` |
| `bun run release` | GitHub draft release from `artifacts/` (uses `.env`) |

## Skills & General Rules
- **Load skills before editing:** Use `winui3-csharp` for `app-winui/**` (`.cs`/`.xaml`/`.csproj`), `bun-ts-rpc` for `src/**` & `tests/**`, and `kuumo-package-release` for `scripts/package.ts` or `setup.iss`.
- Keep `TODO.md` strictly as an atomic checklist (`- [ ] <id> <file:line> <action>`); never paste raw logs into `TODO.md`. After finishing a task, tick `[x]` in `TODO.md`, output `Done <id>.`, and stop immediately.
- Keep `package.json` `"bun": "^1.4.0"` placeholder; never commit `apikeys/*.json`, `.env`, or `data/system.json`; check `git status` before assuming clean worktree; update Directory Map when files move/delete.