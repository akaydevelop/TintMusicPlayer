#!/bin/sh
# Builds Tint for Linux and installs it for the current user: the program in ~/.local/opt/tint,
# a `tint` command in ~/.local/bin, and an entry in the desktop's app menu.
#
# In a release download the program is already built and sits next to this script; it is copied
# as it is, and neither the .NET SDK nor --self-contained comes into it.
#
#   tools/linux/install.sh                   build and install (needs the .NET 10 SDK)
#   tools/linux/install.sh --self-contained  the same, but bundles .NET, so the computer it runs on
#                                            needs no .NET runtime (about 70 MB instead of 2)
#   tools/linux/install.sh --uninstall       removes the program, the command and the menu entry
#                                            (settings and library in ~/.local/share/Tint are kept);
#                                            the same as ~/.local/opt/tint/uninstall.sh, see there
#
# Tint shows its window in a Chromium-family browser: Google Chrome, Microsoft Edge, Brave,
# Vivaldi or Chromium. One of them is needed to start Tint at all; for Apple Music's full songs
# Google Chrome, Edge or Brave are needed (Chromium and Vivaldi usually lack Widevine, so Apple
# Music plays previews only). If none is found, the script offers to install Chromium with the
# distribution's package manager, with an explicit confirmation (default No). Optional: zenity
# or kdialog for file dialogs, yt-dlp and Deno for YouTube Music.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
app="$HOME/.local/opt/tint"
bin="$HOME/.local/bin"
menu="$HOME/.local/share/applications"
icons="$HOME/.local/share/icons/hicolor/256x256/apps"
os_release=/etc/os-release
browser_names="google-chrome-stable google-chrome microsoft-edge-stable microsoft-edge brave-browser brave vivaldi-stable vivaldi chromium chromium-browser"

if [ "${1:-}" = "--uninstall" ]; then
    shift
    exec sh "$here/uninstall.sh" "$@"
fi

# The browser Tint will use: TINT_BROWSER if set (a program name or path), else the same list as
# src/Chrome/Browser.cs. Prints nothing when none is found.
find_browser() {
    if [ -n "${TINT_BROWSER:-}" ]; then
        if command -v "$TINT_BROWSER" >/dev/null 2>&1; then
            printf '%s\n' "$TINT_BROWSER"
        fi
        return 0
    fi
    for name in $browser_names; do
        if command -v "$name" >/dev/null 2>&1; then
            printf '%s\n' "$name"
            return 0
        fi
    done
    return 0
}

# arch, debian, fedora, suse or unknown, from /etc/os-release's ID and ID_LIKE.
distro_family() {
    id=""
    like=""
    if [ -r "$os_release" ]; then
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                ID=*) id=${line#ID=} ;;
                ID_LIKE=*) like=${line#ID_LIKE=} ;;
            esac
        done < "$os_release"
    fi
    id=$(printf '%s' "$id" | tr -d '"' | tr 'A-Z' 'a-z')
    like=$(printf '%s' "$like" | tr -d '"' | tr 'A-Z' 'a-z')
    for word in $id $like; do
        case "$word" in
            arch | cachyos | manjaro | endeavouros) printf 'arch\n'; return 0 ;;
            debian | ubuntu | linuxmint | pop) printf 'debian\n'; return 0 ;;
            fedora | rhel | centos | rocky | almalinux) printf 'fedora\n'; return 0 ;;
            opensuse* | suse | sles) printf 'suse\n'; return 0 ;;
        esac
    done
    printf 'unknown\n'
    return 0
}

# The exact install command for the detected distribution; empty when it isn't known.
install_command() {
    case "$1" in
        arch) printf 'sudo pacman -S --needed chromium\n' ;;
        debian) printf 'sudo apt install -y chromium || sudo apt install -y chromium-browser\n' ;;
        fedora) printf 'sudo dnf install -y chromium\n' ;;
        suse) printf 'sudo zypper install -y chromium\n' ;;
        *) printf '' ;;
    esac
    return 0
}

# Checks for a browser before Tint is installed. If none is found it explains why Tint needs one
# and offers to install Chromium: only with a terminal to ask on and an explicit yes (y/yes).
# Anything else (No, Enter, no terminal) leaves Tint installed without a browser, with the
# command to install one, so a later browser install is all that is left to do.
ensure_browser() {
    browser=$(find_browser)
    if [ -n "$browser" ]; then
        case "$browser" in
            *chromium* | *vivaldi*)
                echo "Note: $browser is usually packaged without Widevine, so Apple Music plays previews only. Google Chrome has it." ;;
        esac
        return 0
    fi

    echo "Tint needs Chromium (or Chrome/Edge/Brave/Vivaldi) to run." >&2
    if [ -n "${TINT_BROWSER:-}" ]; then
        echo "Note: TINT_BROWSER=$TINT_BROWSER isn't an executable program." >&2
    fi
    echo "Chromium/Vivaldi usually don't include Widevine (Apple Music full songs need Google Chrome); YouTube and local files work in any of them." >&2

    family=$(distro_family)
    install_cmd=$(install_command "$family")
    if [ -z "$install_cmd" ]; then
        echo "Install Chromium (or Google Chrome) with your distribution's package manager, or see:" >&2
        echo "  https://github.com/akaydevelop/TintMusicPlayer#on-linux" >&2
        echo "Tint will still be installed, but it can only open once a browser is installed." >&2
        return 0
    fi

    echo "Install Chromium with:" >&2
    echo "  $install_cmd" >&2

    if [ -t 0 ] && [ -t 1 ]; then
        printf 'Tint needs Chromium (or Chrome/Edge/Brave/Vivaldi) to run. Install Chromium now? [y/N] '
        answer=""
        IFS= read -r answer || answer=""
        case "$(printf '%s' "$answer" | tr 'A-Z' 'a-z')" in
            y | yes)
                echo "Running: $install_cmd" >&2
                if sh -c "$install_cmd"; then
                    echo "Chromium installed." >&2
                else
                    echo "Couldn't install Chromium. Install it yourself with: $install_cmd" >&2
                fi
                return 0
                ;;
            *)
                echo "Not installing Chromium. Tint will still be installed; run the command above before starting it." >&2
                return 0
                ;;
        esac
    else
        echo "No terminal to ask for confirmation, so Chromium wasn't installed. Tint will still be installed; run the command above before starting it." >&2
        return 0
    fi
}

# Files of a running program can go, but replacing its install folder while it runs would break it
# (same check as uninstall.sh).
if command -v pgrep >/dev/null 2>&1 && pgrep -f "$app/Tint" >/dev/null 2>&1; then
    echo "Tint is running. Close it first, then run install.sh again." >&2
    exit 1
fi

ensure_browser

if [ -x "$here/Tint" ]; then
    echo "Installing Tint..."
    rm -rf "$app"
    mkdir -p "$app"
    cp -R "$here/Tint" "$here/wwwroot" "$app/"
    icon="$here/tint.png"
else
    root=$(CDPATH= cd -- "$here/../.." && pwd)
    command -v dotnet >/dev/null 2>&1 || { echo "The .NET 10 SDK is needed to build Tint: https://learn.microsoft.com/dotnet/core/install/linux" >&2; exit 1; }

    case "$(uname -m)" in
        x86_64) rid=linux-x64 ;;
        aarch64 | arm64) rid=linux-arm64 ;;
        *) echo "Tint isn't built for $(uname -m)." >&2; exit 1 ;;
    esac

    contained=false
    [ "${1:-}" = "--self-contained" ] && contained=true

    echo "Building Tint ($rid)..."
    rm -rf "$app"
    dotnet publish "$root/Tint.csproj" -f net10.0 -c Release -r "$rid" --self-contained "$contained" \
        -p:PublishSingleFile=true -p:DebugType=none -o "$app" -nologo -v q
    icon="$root/assets/tint.png"
fi

# Kept with the program, so it can be removed once the download is gone.
cp "$here/uninstall.sh" "$app/uninstall.sh"
chmod +x "$app/uninstall.sh"

mkdir -p "$bin" "$menu" "$icons"
ln -sf "$app/Tint" "$bin/tint"
cp "$icon" "$icons/tint.png"
cat > "$menu/tint.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Tint
GenericName=Music Player
Comment=Plays your music files, Apple Music and YouTube Music
Exec=$app/Tint
Icon=tint
Terminal=false
Categories=AudioVideo;Audio;Player;
StartupNotify=true
StartupWMClass=Tint
DESKTOP
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$menu" || true

echo "Installed. Start Tint from the app menu, or run: tint"
echo "To remove it later: $app/uninstall.sh (add --all to delete its settings and sign-ins too)"

if [ -z "$(find_browser)" ]; then
    echo "Remember: Tint can only start once Chromium (or Chrome/Edge/Brave/Vivaldi) is installed; see the command above."
fi
if ! command -v zenity >/dev/null 2>&1 && ! command -v kdialog >/dev/null 2>&1; then
    echo "Note: without zenity or kdialog, Tint asks for folder paths in words instead of showing a file dialog."
fi
case ":$PATH:" in
    *":$bin:"*) ;;
    *) echo "Note: $bin isn't on PATH, so the 'tint' command needs its full path there." ;;
esac
