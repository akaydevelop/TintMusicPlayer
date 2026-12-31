# Tint

A small music player for Windows and Linux. It plays the music files on this PC and, once set up, your
Apple Music library, the Apple Music catalog and YouTube Music's catalog. The whole window, title bar included, takes its
colors from the cover of the song that is playing.

## Run it

    .\tools\publish.ps1            # builds dist\Tint.exe
    .\tools\publish.ps1 -Shortcut  # same, and adds a Start menu shortcut
    .\dist\Tint.exe

A release download (`Tint-<version>-win-x64.zip`) holds the same `dist` folder.
Needs Windows 11, the .NET 10 Desktop Runtime and the Edge WebView2 Runtime (part of Windows 11).

The first start asks two things: where you listen most (Apple Music, YouTube Music or only this
PC), and which folders hold music on this PC, with the iTunes and Apple Music folders already
filled in when they exist. Choosing a service leads to its setup in Settings. Both answers can be
changed in Settings later. When the welcome changes, an update shows it once more
(`Settings.WelcomeVersion`), with the answers already given filled in.

### On Linux

Tint needs a Chromium-family browser to show its window and run: Chromium, Google Chrome, Microsoft
Edge, Brave or Vivaldi. Install one first, or let `install.sh` offer to install Chromium for you
(with confirmation; it never installs anything without a yes):

    Arch/CachyOS   sudo pacman -S --needed chromium
    Debian/Ubuntu  sudo apt install chromium    # or chromium-browser
    Fedora         sudo dnf install chromium
    openSUSE       sudo zypper install chromium

Chromium and Vivaldi are usually packaged without Widevine, so Apple Music plays previews only in
them; Google Chrome (which has it) plays Apple Music's full songs. Local files and YouTube Music
work in any of them. `TINT_BROWSER` picks a browser when several are installed.

    tools/linux/install.sh                   # builds and installs for this user (needs the .NET 10 SDK)
    tools/linux/install.sh --self-contained  # the same, bundling .NET so the runtime isn't needed
    tools/linux/install.sh --uninstall

A release download (`Tint-<version>-linux-x64.tar.gz`, or `-linux-arm64`) is already built and
bundles .NET: unpack it and run its `install.sh`.

A lightweight x86_64 AppImage is also released: download `Tint-<version>-x86_64.AppImage`, run
`chmod +x Tint-<version>-x86_64.AppImage` and execute it; no `install.sh` is needed. It does not
bundle Chromium: it uses the Chrome-family browser installed on the host (Chrome, Edge, Brave,
Vivaldi or Chromium, or `TINT_BROWSER`), and shows a clear message if none is found. It never runs
`sudo` or installs a browser.

To remove Tint later, run `~/.local/opt/tint/uninstall.sh`, which `install.sh` leaves next to the
program. It keeps the settings and library in `~/.local/share/Tint`; `--all` deletes those too,
with the sign-ins.

On Wayland desktops that also provide XWayland (KDE Plasma Wayland, GNOME Wayland with XWayland
enabled), Tint starts its browser on X11 (`--ozone-platform=x11`) by default, so the window carries
`WM_CLASS=Tint`: KDE matches it to Tint's desktop entry and shows and groups it under Tint's icon
instead of Chromium's. Where XWayland is absent (`DISPLAY` unset), it stays on native Wayland. Set
`TINT_OZONE_PLATFORM=wayland` to opt out and use native Wayland, or `TINT_OZONE_PLATFORM=x11` to
force X11 when `DISPLAY` is set. The installed binary, `.tar.gz` and AppImage all inherit this.

Then start Tint from the app menu, or run `tint`. The window is an app window of Google Chrome,
Microsoft Edge, Brave, Vivaldi or Chromium (whichever is installed; `TINT_BROWSER` picks one), with
a profile of its own, so it never touches the browser you use. That browser is what plays Apple
Music's full songs: they are protected with Widevine, which Chromium and Vivaldi as most
distributions package them lack, so with Chromium alone Apple Music plays only previews. The media keys and the desktop's player controls
(MPRIS: GNOME's and KDE's media widgets, `playerctl`) come from the browser too. File dialogs use
zenity or kdialog when either is installed. Discord's desktop app, including the Flatpak and Snap
packages, is found the same way as on Windows.

On Linux Tint keeps sign-ins (the Apple Music key and token, the Spotify refresh token and
YouTube's cookies) in the desktop's keyring through libsecret's `secret-tool` (from the
`libsecret-tools` package) when a Secret Service keyring is available. Without one, it falls back
to owner-only files (0600) in `~/.local/share/Tint`, encrypted with a local key, and Settings and
stderr say so. Older `plain:` values in `settings.json` move to the protected store on the next
start without signing in again. Tint's browser profile stays in the browser's own cookie store
(protected by the desktop keyring when present); the temporary Google sign-in profile uses basic
storage only while its window is open and is deleted straight after.

### Updates

A copy installed from a release keeps itself current (`Updater.cs`). Every few hours Tint asks
GitHub for this repository's releases; when a newer one is out, a notice offers it, and Settings
shows the same under Updates. "Later" puts the notice away for twelve hours, even if Tint is closed and
opened again; then it reminds once more. A newer release than the one put away shows at once. Choosing Update downloads that release's package for this system
and checks it against the SHA-256 GitHub lists for it (a download that doesn't match is thrown
away).

GitHub's API answers only 60 requests an hour from one internet address, and many people can share
an address (providers often put their customers behind one), so it can refuse. Tint then reads the
releases from GitHub's public pages instead: the releases feed for what is out, and the
`SHA256SUMS` file each release carries (from 0.5.0 on) for the checksums. Every release needs that
file, written by `sha256sum` over its three packages. When neither answers, Settings says Tint
couldn't reach GitHub, rather than that it is the newest version. Restart now then puts it in place: the program's files are renamed aside, the new ones
moved in, and the new Tint starts and clears the old files away. Settings, library and sign-ins
are in the data folder and stay as they are. A build run from the project folder, or with
`--dev`, doesn't look for updates; neither does a copy in a folder it can't write to.

## Music on this PC

Tint scans `Music\iTunes\iTunes Media` and `Music\Apple Music\Media` by default (on Linux, the
whole `~/Music` folder); add or remove folders in Settings. It plays MP3, AAC/M4A, FLAC, WAV, Ogg and Opus, and picks up new files on
its own.

An album's cover is the picture in its files, or else an image beside them (`cover.jpg`,
`folder.jpg` and the like). An album with neither gets its cover from Apple, looked up by album
and artist the first time it is shown and kept with the other thumbnails (`CoverLookup.cs`):
first Apple's public iTunes Search service, then, when Apple Music is set up, the Apple Music
catalog, which has the albums iTunes Search leaves out (new ones especially). Only a result by the
same artist with the same album name counts.

Two kinds of file are left out or greyed:

- `.m4p` files are Apple Music subscription downloads. They are locked to Apple's own apps, so
  Tint plays those songs by streaming them from Apple Music instead.
- Apple Lossless (ALAC) files are listed but can't be played yet.

## Apple Music

Apple only lets an app stream subscription music if the app presents a developer token. Settings
offers two ways to get one. Either way Tint loads Apple's MusicKit player, you sign in with your
normal Apple Account, and streaming and DRM are handled by Apple's own code.

- **The web player's token.** Tint reads the token that music.apple.com gives every visitor
  (`WebPlayerToken` in `AppleToken.cs`) and refreshes it when Apple rotates it. Apple only honors
  that token for pages on apple.com, so the app's page is shown under
  `https://music.apple.com/tint/` inside the WebView, with every request below that address
  answered locally (`PageBridge.cs`). No paid account is needed. Apple's terms don't provide for
  this, and it can break whenever Apple changes their site.
- **Your own MusicKit key.** Members of the Apple Developer Program enter their Team ID and Key ID
  and choose the `.p8` file. Tint signs tokens itself; the key is stored encrypted for your
  Windows account (or in the system keyring or protected fallback on Linux). This is the route Apple intends.

## YouTube Music

Switched on in Settings, search also covers YouTube Music's catalog, and its albums, artists and
songs open and play like the rest. Catalog questions go to the service behind music.youtube.com (`YouTube.cs`). The audio
comes one of two ways, chosen in Settings:

- **YouTube Music's own player** (the default once signed in to Google). The host keeps
  music.youtube.com open in a second browser view that is never shown (`YouTubePage.cs`), and a
  script put into that page (`wwwroot\js\youtube-page.js`) works the site's player for Tint. A
  song starts in about a second. It plays at the audio quality set in the YouTube Music account,
  which Tint sets to High (about 256 kbps AAC with Premium).
  This route does not require yt-dlp or its token helper. Tint's player monitoring stops while
  paused or idle; the site stays loaded so the next song does not need a fresh page load.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)**, which finds where YouTube keeps a song's audio
  so Tint's own player can play it. This takes several seconds a song (the next two are looked up
  ahead of time), and is what plays a song the site's player couldn't start, or any song when
  signed out. yt-dlp is not part of Tint: it is used from PATH, or Settings can download the
  current release into Tint's data folder (checked against the release's published SHA-256). It
  in turn needs Deno or Node.js to read YouTube's player.

The line under the progress bar shows what is actually playing.

A YouTube or YouTube Music link pasted into the search box opens that very video, at the top of
the results, followed by what a search for its title finds. Search doesn't list every video
YouTube Music can play, so this reaches the ones it misses.

A link to a YouTube playlist opens the playlist itself, ready to play or to save (see Home and
saved playlists, below), with a note at the top saying it came from the pasted link. A song's link that only names the mix YouTube made around it still opens
the song.

A Spotify link (a song, an album or a playlist) pasted into the search box finds the same songs
on Apple Music and YouTube Music. Tint doesn't play from Spotify or need an account there: it
reads the titles, artists and lengths from the small player Spotify lets other sites embed
(`Spotify.cs`), which lists a playlist's first 100 songs. A song shows its match on each service
that has it. An album or playlist first asks where to find its songs, Apple Music or YouTube
Music (the main service chosen at the first start is picked to begin with), and nothing is
searched until "Find the songs" is pressed. It then becomes one list, each song from the chosen
service where it's there and from the other otherwise; "Look on … instead" searches again the
other way round. "Save as a playlist in Tint" keeps that list as a playlist of
Tint's own (see below), so it opens and plays without searching again; the same link pasted
later leads back to it, or replaces its songs with a new search.

Signed in to Google (below), the albums, songs and playlists of your own YouTube Music library
join the Albums, Songs and Playlists pages as a source next to this PC and Apple Music.

Signed out, YouTube sends about 128 kbps, and refuses some songs outright when it suspects a
program is asking. A Premium account's better audio (about 256 kbps) takes two more things, both
set up in Settings:

- **A Google sign-in.** Tint opens Google's sign-in in a window of its own, then keeps YouTube's
  cookies from it protected in its data folder (`youtube/cookies.dat`): encrypted with Windows'
  DPAPI on Windows, or kept in the system keyring / an owner-only encrypted fallback file on
  Linux (see "On Linux"). When yt-dlp fetches a song, Tint writes the cookies into a restricted
  temporary file, passes it with `--cookies`, reads back any renewal, and deletes it as soon as
  yt-dlp finishes, so the cookies never sit in plain text in the data folder. An older plain
  `youtube/cookies.txt` is moved into protected storage on the next start. Signing out deletes
  the protected copy too. yt-dlp's makers warn that YouTube can restrict an account used this
  way.
- **A token helper.** The YouTube Music player has to show a "proof of origin" token.
  [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider), which
  yt-dlp's guide recommends, makes them: a plug-in for yt-dlp and a small server run by Deno
  (`YouTubeTokens.cs`). It is about 190 MB on disk and about 170 MB of memory while it runs. Tint
  starts it when a YouTube song is fetched and stops it ten minutes after the last one. Like the web player's token above, none of this is provided
for by the service's terms, and it breaks when YouTube changes things until yt-dlp catches up.

## When a service won't play a song

If Apple Music or YouTube Music refuses a song (Apple's block on explicit songs, a song missing
in your region, YouTube turning a request away), Tint looks for the same recording on the other
one and plays it from there. The song keeps its place, title and cover; the icon beside the
artist shows where it is really coming from. `match.js` decides what counts as the same
recording: the title, the artist and the length all have to be convincing. If nothing convincing
turns up, the song fails as before.

## Fades

Playing and pausing fade the sound in and out (150 ms to start with), and moving to another song
while one plays crossfades into it (800 ms). Settings, under Playback, sets both, or turns them
off at 0. Files and songs fetched with yt-dlp cross over each other on two `<audio>` elements, as
does any skip from one service to another. MusicKit and the YouTube Music page each sound one
song at a time, so between two of their own songs the last fades out and then the next fades in.

## Home and saved playlists

Tint opens on Home (the house in the bar): the playlists you pinned, the songs played lately
(`history.js` keeps the last forty), playlists saved lately and the albums newest to this PC.

"Save" on a playlist's page, or a right-click on its cover, keeps the playlist in Tint itself,
apart from any service's library (`collection.js`; the host stores it as `collection.json`). A
saved playlist can be pinned to the top of Home and of the Playlists page, and given tags, each
with a name and a color; the Playlists page can be narrowed to one tag. The pin at a cover's top
left (shown on hover) pins it, saving it first if need be. The tags under a playlist's title, or
on its card, open a box that finds a tag or makes one as you type, ticks the playlist's tags, and
renames, recolors or deletes any of them; "Edit tags" on the Playlists page does the same for all
tags, and a playlist dragged onto a tag there is given it. A copy of its songs is
kept with it, so it still opens and plays if the service loses it.

A saved playlist opens and plays from that copy, and keeps the link it came from: its Apple
Music or YouTube Music page, or the Spotify list it was made from. The service is asked again only
when "Refresh" on its page is pressed: an Apple Music or YouTube Music playlist then takes its songs
as they are now, and one made from a Spotify list keeps which of the list's songs it has already
looked for, so only songs added since (and ones not found before) are searched for and added.

Every playlist and album page opened is also kept on this PC (`pagecache.js`, `PageCache.cs`), so
it opens at once the next time while the service is asked for anything new. Settings shows how
much is kept and can clear it; copies not opened or played from for a while (a month, unless
changed there) are forgotten at each start. Lists and grids only build the rows on screen.

All of this stays on this PC, with no account behind it. "Export a backup" in Settings, under
Saved data, writes the saved playlists and tags, the songs played lately and the settings (never
sign-ins, keys or tokens) to `Tint backup <date>.json` in Downloads (`backup.js`, `Backup.cs`);
"Import a backup", there or on the first start, adds them to another install. Playlists already
there keep their songs, and tags are matched by name.

## The song up close

Clicking the cover or the title of the song playing shows it large over a blur of itself
(`closer.js`). The title there copies itself when clicked, the artist and album lead to their
pages, and "Save cover" puts the largest picture the service has in `Pictures\Tint` (`SavedArt.cs`). "Copy title"
is also in the menu of every song.

## Artists

An artist has one page, whether it is opened from Apple Music, YouTube Music, Spotify, an album
on this PC, the artist's name under the song playing, or "Go to artist" on a song. `artist.js`
puts it together from the main service selected in Settings (Apple Music, YouTube Music, Spotify
or this PC): that service gives the photo, genre where it has one, top songs, discography and
similar artists (with albums, EPs, singles, live albums and compilations apart on Apple Music,
albums and singles on Spotify, and shelves on YouTube Music). When the main service cannot
provide the artist — it is off, fails, does not find or verify them, or This PC has no local
songs or albums by them — the page falls back to YouTube Music with a note saying so; it never
falls back to Apple Music unless Apple Music is the main service, and YouTube Music's own
failure shows a clear unavailable message. YouTube Music also gives the "About" text and how
many people listen, and its shelves give similar artists when the main service has no similar
endpoint (Spotify and This PC). The artist is found on another service by the same name or, for
a name written another way there, by who sings the same top songs. Albums and songs by the
artist on this PC come first.

## Lyrics

The speech-bubble button beside the song playing opens its lyrics. The line being sung lights up
and stays in view; clicking a line plays from there, and scrolling by hand pauses the following
for a few seconds. For a song from Apple Music, Apple's own timed lyrics are asked for first
(through MusicKit, so they need the Apple sign-in). Then the host (`Lyrics.cs`) asks YouTube
Music, for the song's own video or the same recording found by name: its Android app's service
sends timed lyrics where the web page only gets plain text. Next is
[LRCLIB](https://lrclib.net), a free public collection of timed lyrics looked up by title, artist
and length. Plain lyrics are shown only when nobody has timed ones. Last, when nobody has any at
all, is [Genius](https://genius.com): its lyrics are never timed, and it has no song lengths to
compare, so a search result has to agree on both the title and the artist. Genius has no public
way to read lyrics, so they come from its song pages, and a change to those pages can stop this.

"Copy lines" at the top of the page turns clicking a line into choosing it (Shift picks a run),
and copies the chosen lines as they are shown, romaji and translation included. A right-click on
a line copies just that line, or all of them.

Lyrics can be translated with the menu at the top of the page; each translated line shows under
the original, and the language chosen is kept for later songs. The host sends the lines to Google
Translate's free address together, as each line is context for the next. Nothing is sent unless a
language is chosen. It's an address for Google's own widgets rather than a public service, so it
may refuse Tint or change.

Japanese lyrics can be switched to romaji (`romaji.js`). Kanji need a dictionary to know how they
are read, so [kuromoji](https://github.com/takuyaa/kuromoji.js) (Apache-2.0, in
`wwwroot\vendor\kuromoji`) splits each line into words and gives their readings, which are then
spelled in Hepburn. Its 17 MB dictionary isn't in the download: the first time romaji is asked
for, the host fetches it (`JapaneseDictionary.cs`), checks each file's SHA-256 and keeps it in the
data folder.

## Discord

Tint can show the current song on your Discord profile ("Listening to ..."), with the artist,
cover and a progress bar. It clears when you pause or close Tint.

Discord shows a status under the name of an application, so you need one of your own (free):
create an application in the Discord Developer Portal, copy its Application ID, and paste it in
Settings. Tint then talks to the Discord desktop app on this PC; nothing is sent anywhere else.

Covers of Apple Music songs are public links Discord can load. For files on this PC, Tint looks
the album up by name in Apple's public iTunes Search service and uses that cover. If no confident
match is found the status goes out without one.

## Music Together

Listening at the same moment as friends on other PCs (the people button in the top bar). One
person starts a session and gets an invite code (five groups of five letters and numbers), which
the others paste into the Music Together page or straight into the search box; a
`tint://together/<code>` link opens it too. The host steers: whatever they play, pause, skip or
jump to, everyone hears. The others can't steer, but Play, Play next and Add to queue anywhere in
Tint send songs to the host's queue ("Play next" ones line up in the order they were sent). A
guest can pause on their own and press play to catch up again.

Everyone plays each song through what they have (`together.js`): the very same song when they
have the service the host plays it from; else a file on their PC that is the same recording; else
the same recording on a service they have, looked up by its ISRC first (Apple Music and Spotify
both give one) and otherwise by title, artist and length (`match.js`). Someone with none of those
sits that song out and joins in again with the next one. A song the host's copy has no ISRC for
(one saved by an older Tint, say) is asked about before it is sent. Spotify plays on one device
per account at a time, so a guest signed in to the same Spotify account as the host leaves
Spotify to the host and plays from its other services and files.

Guests stay within a moment of the host: the host says where it is and when, and guests work out
how far their clock is from the host's (by pinging it). A guest begins each song where the host
will be by the time it sounds (each service takes its own while to start, which the guest learns
from how far off its last start landed), and jumps only when it is more than 0.7 seconds out.
While following, a guest's own queue is set aside, and it comes back when they leave.

There is no server of Tint's. Messages go through public Nostr relays (`relay.js`; five at once,
so one going down doesn't matter) as ephemeral events, which relays pass on and don't keep. The
code is the whole secret: the tag the session's messages are filed under and the AES-GCM key
that seals them are both derived from it, so a relay sees only unreadable blobs under a
meaningless tag. Relays require events to be signed (BIP-340 Schnorr, which Web Crypto lacks), so
`wwwroot\vendor\noble-secp256k1.js` is the audited noble library, vendored, signing with a
throwaway key made for each session.

## How it is put together

- `src\` holds what both builds share: a loopback HTTP server (`LocalServer.cs`) that serves the
  UI, the audio files and a small JSON API, the folder scanner (`Library.cs`), the token signer
  (`AppleToken.cs`), YouTube through yt-dlp (`YouTube.cs`, `YouTubeTokens.cs`) and the Discord
  status (`DiscordPresence.cs`, with `CoverLookup.cs` finding public covers for local albums).
  `Host.cs` is what the server needs from the window, whichever build it is.
- `src\Windows\` is the Windows host: one WinForms window holding a WebView2 (`MainForm.cs`,
  `PageBridge.cs`, `YouTubePage.cs`) and the Windows media controls (`SystemMedia.cs` for the media
  keys and the system media panel, `TaskbarButtons.cs` for the buttons under the taskbar preview).
- `src\Chrome\` is the Linux host: an installed Chrome-family browser, started with its own
  profile and driven over the DevTools protocol on a private pipe (`Browser.cs`, `Cdp.cs`). It
  answers the page's requests the way `PageBridge.cs` does (`ChromeHost.cs`), and
  `wwwroot\js\host-bridge.js` gives the page WebView2's messaging, so the UI is the same code.
  `Tint.csproj` builds `net10.0-windows` for the first and `net10.0` for this one.
- `wwwroot\` is the UI in plain HTML, CSS and JavaScript modules. No framework, no build step.
  `player.js` owns the queue and drives two engines (an `<audio>` element for files and for
  YouTube songs, MusicKit for Apple Music); `palette.js` reads cover colors; `views.js` holds the
  pages; `youtube.js` reads YouTube Music's answers; `collection.js` keeps saved playlists, pins
  and tags.
- App data lives in `%LOCALAPPDATA%\Tint` on Windows and `~/.local/share/Tint` on Linux (settings,
  library cache, saved playlists, page copies, cover thumbnails, browser profile). Sign-ins, keys
  and YouTube cookies are kept protected there or in the system keyring (see "On Linux" and
  "YouTube Music"). `TINT_DATA` points it elsewhere, for trying a
  build out without touching the settings of the copy in daily use.

## Working on it

    .\tools\dev.ps1                          # build and run with --dev
    node tools\eval.mjs "tint.player.state"  # run JavaScript inside the running dev window
    .\tools\shot.ps1                         # save a screenshot of the window

In dev mode the UI is served straight from `wwwroot`, so edit and press F5. F12 opens DevTools.
The Linux build runs on Windows too, for trying it out: `dotnet run -f net10.0 -- --dev` (with
`TINT_DATA` set to a scratch folder), and `tools\eval.mjs` reaches its page the same way.
`tools\check-token.mjs` verifies token signing with a throwaway key. `tools\probe-webtoken.mjs`
reports where Apple's site currently keeps its web player token and what the API requires, which
is the first thing to run if that route stops working.

## Keys

Space plays and pauses. Ctrl+Right and Ctrl+Left change songs. Ctrl+F or `/` searches.
Alt+Left goes back.

The keyboard's media keys (play/pause, next, previous) work whichever app is in front, and the
same three buttons sit under Tint's preview on the taskbar. Windows' media panel in Quick Settings
shows the song and its cover. Turning the mouse wheel over the volume row changes the volume.
Windows' volume mixer lists Tint by name, with its own slider.

Tint's icon takes on the playing song's colours in the taskbar, Alt+Tab and the title bar. When
Tint is pinned to the taskbar, Windows keeps showing the pinned shortcut's icon there, so the song's
colours show as a small dot in the corner of the button instead.
