# TV Remote — Claude guide

Big-button iPad remote (for Jono's mom) that controls the TV laptop's Chrome: switch tabs, play/pause, live, mute, full screen, Windows volume, live scores on game tabs, and "Watch this game" buttons for her teams on YouTube TV.

## How it runs (Jono's Windows laptop, plugged into the TV)
- `Start TV Remote.bat`: `git pull --ff-only` (so pushes to `main` reach the laptop on next start), then opens Chrome with `--remote-debugging-port=9222` and its own profile (`%LocalAppData%\TVRemoteBrowser`, needed: Chrome blocks remote debugging on default profiles), then `node server.js`.
- Browser must be Chromium (Chrome, Edge fallback). Not Zen/Firefox: no CDP, and live streams stall at ad breaks there. No Chrome sign-in/sync in the TV profile (ad blockers break stitched-in ads).
- `server.js`: zero-dependency Node 22+ (built-in fetch + WebSocket). Talks CDP to 127.0.0.1:9222, serves the page on 0.0.0.0:8777. Thumbnails via `Page.startScreencast` (NOT captureScreenshot with clip/scale: that made the TV flicker). Video control runs in the frame with the biggest `<video>`, including cross-site iframes (auto-attach, flatten). Volume = PowerShell SendKeys VK 174/175.
- Scores: ESPN public scoreboard `site.api.espn.com/apis/site/v2/sports/<league>/scoreboard` (blocked from Claude's cloud workspace; test with a mocked fetch via `node -r mock.js`). `FAVS` / `LEAGUES` env vars.
- Several TV computers: each server announces itself by UDP broadcast (port 8778, `DISCOVERY_PORT`) and remembers peers in `known.json`; online status is re-checked over HTTP `/api/ping` (`PEERS` env adds names manually). `/api/*` sends CORS headers so her page, loaded from one computer, can talk to another (`API` base in remote.html, saved in localStorage `tvServer`). Friendly name in `settings.json` (set on /setup). The page can't help if the computer it was loaded from is off (http LAN = no service worker).
- Momma Dash (jonomf/momma-dash) has a "TV Remote" page with one button per computer, linking to `http://NAME.local:8777/#here`; `#here` makes the remote use that computer (resets the saved `tvServer`).
- This repo is public: keep names, channel links and settings out of it (they live in gitignored watch.json / settings.json / known.json).
- Watch buttons pick a service per game from ESPN's channel list (`linkFor`): a link saved on /setup first, then YouTube TV (channel in the `YTTV` set; `YTTV_EXTRA` adds more), then Prime Video. YouTube TV / Prime have no per-game deep link, so `findGame` opens tv.youtube.com/live or a Prime search and finds the game by team names (both teams first), presses Watch on a Prime details page, and stops when a video plays (`notfound` after ~30s). Test with `YTTV_URL` / `PRIME_URL` pointing at fake pages. An open tab for the game (by Watch button, or both team names in its title) is reused.
- Sticky mute: players unmute themselves (ad swaps, their own volume state), so `muteWant` remembers which tabs stay silent and `muteJs` re-mutes on volumechange/play in every frame plus a 1.5s re-apply. Switching games silences the others the same way; a tab she muted herself (`userMuted`) stays muted when she comes back.
- Big scoreboard (`renderBoard`/`plainStatus` in remote.html) for the game on the TV: plain words for every state ("3:20 left in the 3rd quarter", "Halftime!", "1:20 left in the game", "End of the 1st quarter. Short break. The game isn't over yet.", "The game is over"), because she asks "is it over?" at every break. Scores refresh every 12s.
- Watch links: `watch.json` (gitignored, laptop-only) maps ESPN channel names (and team-name fallbacks) to YouTube TV URLs, saved by Jono on `/setup`.

## Files
`server.js` · `remote.html` (her page) · `setup.html` (Jono's page) · `Start TV Remote.bat` (CRLF) · `manifest.webmanifest`, `icon.png` (iPad) · `tv-remote.ico` (Windows taskbar shortcut, launched as `cmd.exe /c "...\Start TV Remote.bat"`) · `README.txt` (setup for Jono).

## Her page rules (same as Momma Dash)
Garden look (pastel pink + mint, Fraunces + Nunito Sans), light. Literal labels, second person, warm tone, big tap targets (iPad portrait 820 / landscape 1180). The game tabs get most of the screen: landscape = games left, slim controls column right; portrait = controls are a fixed bar along the bottom. A live game of her teams gets a big "Watch the X game" panel, which asks "Watch live" / "From the start" (server `seekGame`: live edge, or back to ESPN's start time, clamped to the stream's rewind window). Jono is "Jono".

## Testing
Headless `google-chrome --remote-debugging-port=9222` with local test pages (canvas.captureStream video, one inside a cross-origin iframe at 127.0.0.2), run `server.js`, drive `remote.html` with Playwright at 820×1180 and 1180×820.
