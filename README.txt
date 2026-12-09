TV Remote: big-button remote on Mom's iPad for the TV laptop's browser
=====================================================================

ONE-TIME SETUP (on the TV laptop)
1. Needs Node.js (LTS) from https://nodejs.org and Git from https://git-scm.com (skip what you have).
2. Get the folder:  cd C:\Users\jonof\docs  then  git clone https://github.com/jonomf/tv-remote
   (it updates itself: "Start TV Remote.bat" runs git pull each time it starts)
3. Double-click "Start TV Remote.bat".
   - It opens a separate fullscreen "TV" Chrome window (its own profile: sign in to
     your streaming sites there once; they'll stay signed in).
   - Windows Firewall will ask about Node.js: allow it on PRIVATE networks.
   - The black window shows the iPad address, e.g. http://192.168.1.23:8777
4. On the iPad: open that address in Safari > Share > Add to Home Screen ("TV Remote").
   Tip: give the laptop a fixed IP (DHCP reservation in your router) so the icon keeps working.

EVERY DAY
- Run "Start TV Remote.bat", open the games as tabs in the TV window. That's it.
- Taskbar shortcut: right-click the desktop > New > Shortcut, target:
      cmd.exe /c "C:\Users\jonof\docs\tv-remote\Start TV Remote.bat"
  (cmd.exe /c is what lets Windows pin a .bat to the taskbar). Name it "TV Remote", then
  Properties > Change Icon > Browse > tv-remote.ico in this folder. Right-click it > Pin to taskbar.
- To start it automatically: Win+R > shell:startup > put a copy of that shortcut there.

HER TEAMS' "WATCH THIS GAME" BUTTONS
- When one of her teams (Celtics, Knicks, Warriors, Patriots) has a game today, the remote shows it under
  "Your teams" with a "Watch this game" button that opens it on YouTube TV and puts it on the TV.
- Link each channel once: on the laptop open http://localhost:8777/setup . It lists today's games and their
  channels. Open that channel LIVE on YouTube TV in the TV window, then tap "Save what's on the TV" next to it.
  Saved links live in watch.json in this folder (keep it when you update the other files).
- Without any setup, games on YouTube TV channels (CBS, FOX, NBC, ABC, ESPN, TNT, NFL Network...) or Prime Video
  get a button too: the remote opens the service and finds the game by team name. A saved link is faster.
- Games on neither service: her card says which channel has it.
- Scores: game tabs show the live score (from ESPN's free scoreboard). Change teams with set FAVS=... in the .bat.

MORE THAN ONE TV COMPUTER
- Run the TV Remote on each computer. They find each other on the Wi-Fi automatically (UDP port 8778;
  allow Node.js through the firewall when Windows asks). Give each a friendly name on http://localhost:8777/setup
- Her remote shows "TV computer: <name> · Switch". Switching keeps her on the same Home Screen icon; the remote
  just starts talking to the other computer, and remembers it.
- The Home Screen icon still opens the page from the computer it was added from, so add it from the computer that's
  on most (the TV laptop). If that one is off, the icon shows a white page.
- If a computer never shows up (some work networks block broadcasts), add  set PEERS=OTHER-PC-NAME  to the .bat.

ROKU
- The TV Remote finds a Roku on the same Wi-Fi by itself and adds it to her switcher ("Using: Roku · Switch").
  The computer running the TV Remote (jauron) has to be on when she uses it.
- On the Roku: Settings > System > Advanced system settings > Control by mobile apps = Enabled.
  Otherwise the Roku ignores button presses.
- Roku section on http://localhost:8777/setup : status, a name for her switcher, and its IP if it isn't found.
- On the Roku her remote shows app tiles (YouTube TV, Prime Video, ...), arrows + OK + Back + Home, Play/Pause,
  Back 10 sec, Sound on/off and volume (volume reaches the TV only if it accepts HDMI-CEC volume). Watch buttons
  open the right app; she picks the game with the arrows. The scoreboard shows the game she asked to watch.
  More apps as tiles: set ROKU_APPS=YouTube TV,Prime Video,Max  in the .bat.

WHAT THE BUTTONS DO
- Tap a game card: switches the TV to that tab. Only that tab plays sound (others muted).
  If the old game was full screen, the new one goes full screen too.
- Play/Pause, Back 10 sec, Go to live (jumps to the live edge after a pause),
  Turn sound off/on (that tab), Full screen, Quieter/Louder (Windows volume).
- Cards show a little picture of each game once it has been on the TV.

NOTES
- Chrome is used if installed, otherwise Edge. DevTools port 9222 only listens on the laptop itself.
- Anyone on your Wi-Fi can use the remote page (no password); it can only switch tabs/play/pause/volume.
- Settings: set THUMBS=0 to turn off the little pictures; AUTO_MUTE=0 before "node server.js" to stop muting the other tabs; PORT=xxxx to change port.
- If a site's player ignores Play/Pause, the remote presses Space / F / M on that page instead.
