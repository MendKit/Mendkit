<p align="center"><img src="build/icon.png" width="120" alt="MendKit logo"></p>

# MendKit

MendKit is a free repair, tune-up and migration toolkit for Windows, macOS and Linux. It puts the jobs a repair technician does by hand into one desktop app, and explains every result in plain language.

It has two modes. **Simple mode** asks "What is the problem?", shows the plan before anything runs, and reports results a customer can read. **Technician mode** adds the full command catalog, live output and logs, tweaks, setup profiles, imaging, secure erase and a portable technician USB.

## At a glance

- **Diagnose and repair:** one-click service (Fix my computer), fixes for 17 everyday problems, a crash analyzer, a network check for cable or Wi-Fi, a keep/upgrade/replace verdict, a Windows reinstall assistant and Linux boot repair from a live USB.
- **Clean up and secure:** a remote access audit for 39 remote-control programs scammers use (with removal on Windows and Linux), a hijacked settings check (hosts file, proxy, DNS servers, Defender exclusions, programs redirected at start, sign-in shell, browser shortcuts with a website added, added root certificates, SSH keys, cron and ld.so.preload, with undo for every fix), startup items, free up space and security checkups on Mac and Linux, driver installs, and a fix for Mac apps reported as "damaged".
- **Move and protect files:** migrate files, settings and the app list between any mix of Windows, Mac and Linux over the network or a direct cable, with a pre-move report first: Wi-Fi networks, printers, Outlook, mapped drives, the desktop, fonts, certificates and game saves, accounts with other names, and a final top-up. Every program gets a verdict (reinstall, copy across, by hand or left behind), settings for about sixty programs follow them, and the licences to deactivate first are listed. Rescue files and settings from a dead computer's drive, weekly backups, backup images and secure erase.
- **Test hardware:** keyboard, screen, speakers, microphone, camera, USB ports, a processor stress test, drive health, battery wear, specs and temperatures, and a new build check for Windows and Linux desktops (memory speed profile and channels, monitor in the motherboard port, missing drivers, drives not set up, Secure Boot, TPM, 100 Mbps network links).
- **Before hardware or firmware work:** drive encryption and recovery key: BitLocker (show and save the key, pause protection for one restart, add a key where none exists), FileVault and Activation Lock on a Mac, LUKS and TPM unlock on Linux.
- **Set up and maintain:** 61 trusted free tools installed from official sources (offline installers on Windows and Linux), 87 settings with exact undo (Windows, Mac, and GNOME, Cinnamon, KDE and XFCE on Linux), setup profiles, updates in one place and quiet monthly maintenance.
- **Switch to Linux:** checks a Windows 10 computer for Linux, lists what replaces each app, and walks through backup, install and a one-run first setup.
- **149 How-To Guides** inside the app, written for people who do not fix computers, including Chromebooks (updates, Powerwash, recovery USB) and phones (iPhone and Android backup, freeing space, resetting without Activation Lock or Google lock): numbered steps with what you will see, tips and warnings, for every screen and every tool.

**Status:** version 0.19.6. Windows has had the most real-world use. The macOS and Linux packs pass automated checks on real Windows and Mac machines and in seven Linux distributions (Ubuntu 24.04 and 22.04, Debian, Linux Mint 22, Fedora, Arch and openSUSE), but have had little hands-on use. Builds are not yet signed.

## Download

Website: **https://mendkit.github.io** (source in `website/`; run `python3 website/build.py` after changing definitions to refresh its numbers and problem panel, then copy it to the `MendKit/mendkit.github.io` repository).

These links always give the newest version:

| System | Download | Notes |
| --- | --- | --- |
| Windows 10 and 11 | [Installer](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-Setup-latest.exe), or [portable](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-Portable-latest.exe) | SmartScreen may warn: More info, then Run anyway. |
| macOS (Apple silicon) | [Disk image](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-arm64.dmg) | Not yet registered with Apple: open it once, then System Settings, Privacy & Security, Open Anyway. |
| macOS (Intel) | [Disk image](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-x64.dmg) | As above. |
| Linux: Ubuntu, Mint, Debian | [.deb](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-amd64.deb) | Double-click, Install, or `sudo apt install ./MendKit-*.deb`. |
| Linux: Fedora, openSUSE | [.rpm](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-x86_64.rpm) | Double-click, Install, or `sudo dnf install ./MendKit-*.rpm`. |
| Linux: other | [AppImage](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-x86_64.AppImage) or [tar.gz](https://pub-a4ba3af629e94c87a8e9aec1b8e48df7.r2.dev/MendKit-latest-x64.tar.gz) | AppImage on Ubuntu 22.04 and later also needs `libfuse2t64` (`libfuse2` on 22.04). |

On Windows you can also start the portable version from PowerShell, with nothing installed:

```powershell
irm mendkit.github.io/win | iex
```

It downloads the newest portable MendKit, checks it against the SHA-256 fingerprint published with the release, and starts it, asking for administrator rights. A download that does not match is deleted and not started. The copy is kept in `%LOCALAPPDATA%\MendKit\Portable` so the next start is quick, with its settings, logs and undo records in the `MendKitData` folder beside it; delete that folder to remove everything. The script is [website/win](website/win).

The files are served from the project's release bucket, the same place installed copies check for updates. Versioned names (for example `MendKit-Setup-0.20.0.exe`) work for the newest release and the one before it; older ones are removed to keep the bucket small.

## What it does

### Repair
- **Symptom picker:** slow, no internet, Wi-Fi dropping, pop-ups, updates failing, crashing, printer, sound, Bluetooth or camera. Each runs a matching recipe.
- **Fix my computer:** restore point, drive health, DISM, SFC, cleanup, malware scan and updates, in order, with a preview before anything runs.
- **Network check:** works out whether the computer is on cable or Wi-Fi and tests that connection, the router, the internet, name lookup and download speed.
- **Mac pack:** a security checkup (FileVault, firewall, Gatekeeper, System Integrity Protection, XProtect, automatic security updates), configuration profiles and third-party drivers (adware cleanup), Rosetta install, "Open With" rebuild, camera, microphone and screen-recording permission resets, deep network reset, address renewal, clock sync, home-folder permission repair, font cache, iCloud Drive and clipboard restarts, memory pressure, heat throttling, last shutdown cause, battery wear, the full macOS installer, and power settings (Power Nap, start on lid open, sleep timers). Recipes: Mac security checkup, An app will not open, Runs hot or shuts down, Low on space, plus Mac steps for camera and crash fixes. Repair has four Mac tools: Startup items (who signed each launch agent and daemon, tick to remove, user items restorable from the Undo Center), Free up space (caches, logs, device update files, each iPhone and iPad backup, Trash, large files), Fix an app that will not open (clears the quarantine flag, optional ad-hoc re-sign) and Check another drive. Guides cover Safe Mode, Recovery and First Aid, NVRAM and SMC resets, a bootable USB installer and battery checks. None of it has been run on a real Mac yet.
- **Permissions setup:** opens on the first start after install, and any time from Permissions in the menu. It checks each permission live and refreshes by itself while you switch things on. On macOS: Full Disk Access (tested by reading a file only it unlocks; opens the right System Settings page and shows MendKit in the Finder to drag in), administrator account, camera and microphone (Allow shows Apple's own prompt), control of System Events for login items, and a test notification. On Windows: running as administrator (restarts elevated), camera and microphone privacy switches including the desktop-apps switch, and notifications. On Linux: pkexec or sudo, and camera device access. The Mac build declares camera, microphone and Apple Events entitlements and the usage text macOS shows in its prompts.
- **How-To Guides:** 149 step-by-step guides written for people who are not technical: a Start here section (computer words, administrator rights, opening Terminal, starting from a USB stick, finding the model and serial, backing up first, Windows recovery, avoiding scams), one guide per MendKit screen, Mac repairs, and one guide for every tool on the Tools screen. Each guide has numbered steps with what you will see, tips and warnings, the time and difficulty, what you need, buttons to open the right screen or install the tool, related guides, and a print button. They live in `definitions/guides.json`.
- **Linux pack:** package manager repairs (stuck apt locks, broken software sources set aside, held packages, Arch signing keys, undoing a dnf update, Snap updates and old Snap versions), drivers (devices without one, Ubuntu's recommended drivers, NVIDIA on Fedora, Broadcom Wi-Fi, firmware), kernels and startup (list, remove old ones, rebuild GRUB, always show the menu, rebuild initramfs), everyday fixes (restart a frozen desktop, Wayland or X11, full sound reset, HP and generic printer drivers, scanners, keyring reset, slow startup report, hardware error scan), security (checkup, firewall on, automatic security updates), and release checks. Recipes: Missing drivers, Linux security checkup, Secure this computer, Desktop frozen, Scanner, Keyring, Slow to start, and First setup after installing Linux (codecs, Flathub, Office-compatible fonts, printer drivers). Repair has four Linux tools: Startup items (turn off and back on), Free up space, Repair a system that will not start (from a live USB: file system check, GRUB and initramfs rebuilt inside the installed system, btrfs, LVM and unlocked LUKS supported), and Upgrade to the next version (Ubuntu, Mint, Fedora). The Dashboard warns when a release is near or past the end of security updates (`src/engine/eol.ts`). The remote access audit removes products on Linux, and offline installers work with apt, dnf and pacman. The "New Linux computer" setup profile and a `linux-distros` workflow that runs `dist/scripts/distro-check.js` in Ubuntu, Debian, Mint, Fedora, Arch and openSUSE containers.
- **Switch to Linux (Windows):** for Windows 10 computers past the end of support. Checks the hardware (memory, 32-bit, NVIDIA graphics, Broadcom Wi-Fi, fingerprint reader, BitLocker, Fast Startup, UEFI and Secure Boot, Windows 11 eligibility), recommends a Linux Mint edition, lists each installed app with its Linux replacement (`definitions/linux-equivalents.json`), and walks through backup, USB stick, install and restore.
- **Crash Analyzer:** reads 30 days of blue screens, sudden shutdowns, hardware and drive errors and app crashes, names the likely cause and gives an ordered repair plan.
- **Remote access audit:** finds 39 remote-control products commonly left behind by scammers and removes the ones you tick (quarantined, not deleted).
- **Reinstall assistant:** readiness checks, then a keep-everything Windows reinstall through Recovery settings or from an ISO.
- **Upgrade advisor:** a keep, upgrade or replace verdict from memory, drive, age, battery wear and Windows 11 readiness.
- **Windows repair suite:** repairs for the Start menu and search, the Store and built-in apps, the Windows Security app, the search index, WMI, icon and font caches, the clock, a full Windows Update reset, a scheduled disk check, the firewall (rules saved first), the graphics driver, putting back backed-up drivers, the Visual C++ runtimes, .NET 3.5, Office, OneDrive and Teams, with ten matching Dashboard problems. The **Repair toolbox** lists them all in groups to tick and run in one job, in a safe order, with a restore point first (Mac and Linux get their own groups).
- **Remove preinstalled apps (Windows):** games, news, trial and advertising apps from MendKit's list, junk ticked, the Store, App Installer, Edge, security and system apps never offered; removed apps can be installed again from the Undo Center (the few Microsoft no longer offers are marked).
- **System information:** Windows activation, the product key and saved Wi-Fi passwords (on a click, never logged), the installed software as a spreadsheet, the specs as a text file and a driver backup.

### Tools, tweaks and updates
- **Tool catalog:** 61 free tools installed through winget, Homebrew, apt, dnf, pacman, zypper or Flatpak, with multi-select install and a how-to guide for each.
- **Tweaks:** 59 Windows tweaks in eight groups (privacy, interface, performance, power, updates, gaming, services, security) with Standard, Minimal, Privacy, Shop standard and Gaming presets, plus macOS and Linux sets, import and export. Every change records the previous value, so undo puts back exactly what was there.
- **Updates:** system and app updates, maker driver tools (Dell, Lenovo, Intel), firmware through fwupd on Linux, and driver backup.
- **Setup profiles:** saved bundles of apps, tools and tweaks that set up a new computer in one run.
- **ISO Library:** 31 installer, rescue, imaging and hardware-test images, linked to their official download pages.

### Moving and protecting data
- **Migrate over the network:** one computer shows a six-digit code, the other sends. Encrypted, verified file by file, and nothing is overwritten. Several files move at once, and a direct cable (Ethernet, USB-C or Thunderbolt) is used when there is one.
- **Pre-move report:** what will move, its size and the time it should take, what stays behind and why, and what to do before and after, with tick boxes, a customer copy and the results matched back after the move.
- **Settings that are not files:** Wi-Fi networks, printers, mapped drives, wallpaper, pinned and default apps, fonts and certificates, applied on the new computer after a question, each with undo. Outlook data files, signatures and templates, and game saves.
- **Top up before hand-back:** copies only what changed on the old computer since the main move.
- **Back up to and restore from a drive**, including between Windows, macOS and Linux.
- **Copy from an old drive:** for a computer that will not start. Finds the user profiles on a pulled drive and copies their files and settings, reads printers, Wi-Fi names, mapped drives and Outlook accounts from its registry (read-only), and copies several people into accounts of your choice.
- **Programs:** every installed program gets a verdict with a one-sentence reason: reinstall (winget, Microsoft Store, Homebrew, the distribution's packages or Flatpak), copy across, by hand (with before and after steps) or left behind. Settings for about sixty programs follow them, only onto a version that can take them, with undo.
- **Copy a program across** (Technician, Windows): for programs with no installer source, with a test start and one-click undo.
- **Learn mode** (Technician): records which folders and registry keys a program uses and saves them as your own settings rule.
- **Licences to deactivate:** the exact sign-out or deactivation steps for paid programs and antivirus, and Office product keys shown only on click.
- **Weekly backup** and **monthly light maintenance** on the system's own scheduler, silent unless something needs attention.
- **Backup image before repair**, and **secure erase** of files, free space or a whole external drive.
- Browser passwords and cookies are never read or transferred. The only passwords that may move are Wi-Fi keys (over the encrypted link, or on a backup drive only when that is ticked) and certificate private keys (only when asked, locked with a password).

### Hardware and bench work
- **Hardware tests:** keyboard, screen colours, speakers, microphone, camera, USB ports and a processor stress test with temperatures.
- **Specs and temperatures** on the Dashboard.
- **Technician USB:** a portable MendKit plus chosen ISO files on a stick. The portable copy needs nothing installed and keeps its logs on the stick.
- **Job history and customer report:** every run is logged with the computer's model and serial number; any result can be saved as a one-page PDF with a health score.
- **Undo Center:** put back changed settings, remove installed tools, or open System Restore.

## How it is built

- **Electron and TypeScript**, with a plain HTML, CSS and JavaScript interface behind a locked-down preload bridge.
- **Data-driven:** commands, recipes, tools, tweaks, guides and the rest are JSON files in `definitions/`. The engine only runs what those files define, so most changes need no code.
- **Plain-language results:** each command carries the wording for its good, attention and problem outcomes.
- **Careful by default:** every recipe previews its steps; destructive actions need ERASE typed in; the system drive is never offered for erasing; existing files are never overwritten during a migration.
- **Self-updating:** installed copies check a release bucket and update themselves.
- **Tested:** `npm test` checks every definition file for all three systems and exercises the engine, tweaks, migration, backup, crash analysis, erase and update logic.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```
npm install
npm start
```

`npm test` checks the definition files for all three systems and runs the read-only Health report.

## Installers

`npm run dist:win`, `dist:mac` or `dist:linux` builds into `release/` with electron-builder (config is the `build` block in `package.json`; the icon is `build/icon.png`, drawn from `build/icon.svg`).

- **Windows:** double-click `Build-Installer.cmd` as administrator. It makes `MendKit-Setup-<version>.exe` (installer with Start menu and Desktop shortcuts) and `MendKit-Portable-<version>.exe` (single file, keeps its data in a `MendKitData` folder beside it).
- **macOS:** a `.dmg`. It has to be built on a Mac.
- **Linux:** a `.deb`, an `.rpm`, an AppImage and a `.tar.gz`. Building the `.rpm` needs `rpmbuild` (the `rpm` package).
- **All three at once, and published:** the **Build and publish** workflow (see Updates below).

The builds are unsigned, so Windows SmartScreen and macOS Gatekeeper warn on first run. Signing needs a purchased certificate (Windows) and an Apple Developer account (macOS); the workflow already reads `CSC_LINK` and `CSC_KEY_PASSWORD` for when those exist. Auto-update is described under Updates below.

### Updates

MendKit checks the release bucket named in `definitions/update.json` (the Cloudflare R2 bucket; `build.publish` in `package.json` must name the same address) a few seconds after it starts and from the Updates screen. The logic is in `src/main/updater.ts` and `src/engine/update.ts`.

To publish a new version, open **Actions > Build and publish > Run workflow**, type the new version number (for example `0.19.0`) and click **Run workflow**. In about ten minutes it:

1. builds Windows, macOS and Linux,
2. uploads the installers to the bucket under their versioned names and under fixed `-latest` names (the website links to those),
3. uploads `latest*.yml` and `version.json` last, so installed copies only see the new version once its files are there,
4. sets the new version in `package.json` on `main` and tags the commit `v<version>`.

It refuses to replace a version that is already published unless **overwrite** is ticked. Untick **publish** to only build. The bucket keys are the repository secrets `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID` and `R2_BUCKET`; **Check release bucket** tests them. The upload logic is `.github/scripts/publish-r2.sh`.

The website (`website/`, published from `MendKit/mendkit.github.io`) reads `version.json` from the bucket, so it needs no change for a new version.

What each kind of copy does when a newer version is in the bucket:

- **Installed on Windows (from the Setup exe), or the folder build:** downloads the new installer inside MendKit and installs it on "Restart and install" or the next time MendKit closes.
- **Linux AppImage:** replaces itself the same way.
- **Single-file portable exe, technician USB copy, tar.gz, macOS, or run from source:** shows that a new version exists and opens the download in the browser. macOS can only self-update once the app is signed.

A scheduled background run never checks for updates. Nothing is installed while a job is running.

An installed build behaves like the source copy. A file named `portable` beside the program makes any build keep its settings and logs in `MendKitData` next to the program folder.

## Feature details

- **Dashboard:** computer summary, drive health, and a "Fix my computer" button that runs Standard service.
- **Specs and temperatures:** "View all specs and temperatures" on the Dashboard lists the full hardware details and live temperatures (refreshed every 10 seconds). On Windows, processor and motherboard temperatures need LibreHardwareMonitor running; drive temperatures need administrator rights.
- **Simple and Technician modes:** Simple mode (the default) shows the Dashboard and Reports. The Technician mode switch adds the Repair screen with every recipe and single command.
- **Recipes:** Standard service, Network fix, Health report.
- **Windows commands:** restore point, drive health, DISM (CheckHealth, ScanHealth, RestoreHealth, cleanup), SFC, CHKDSK scan, Defender update and quick scan, temp cleanup, DNS flush, Winsock and TCP/IP reset, winget update list and install, stopped services, battery report.
- **Safety gates:** Standard service stops if a restore point cannot be created or a drive reports a health problem.
- **Results screen:** in Simple mode every run ends on a plain-language results screen. Technician mode adds exit codes and the full log.
- **Tools (Windows, Technician mode):** 18 catalog tools installed or removed through winget, with installed status. Tools come from `definitions/tools.json`.
- **Updates screen:** one place to check and install updates for the operating system and apps. On Windows it opens Windows Update for system and driver updates and uses winget for apps; on macOS it covers Apple updates and Homebrew; on Linux it uses the distro's package manager and Flatpak. Check lists what is available without changing anything.
- **Remote access audit:** scans installed programs, running programs, services and the usual program and user folders for 39 well-known remote-control products (the list is `definitions/remote-tools.json`). It reports first; removal happens only for the products the user ticks and confirms. Removal closes the program, stops and disables its service, runs the product's own uninstaller, and moves loose program files to `ProgramData\MendKit\Quarantine`, from where the Undo Center can put them back. Removal is Windows only; macOS and Linux report running programs and installed apps.
- **Search:** the ISO Library, Repair and Tools screens each have a search box; "Select all" only ticks what the search is showing.
- **ISO Library:** a pick list of 31 installer, rescue, imaging, hardware-test and Linux images, plus the tools for writing them to a stick. MendKit opens each official download page; it does not download or host the images. The list is `definitions/isos.json`.
- **Preview:** every recipe opens a preview of its steps first; nothing runs until Start.
- **Undo Center:** settings MendKit changed (put back one by one), tools MendKit installed (remove), and System Restore for repairs.
- **Job history:** each run is logged with the computer's model and serial number and free space before and after; exportable as CSV from Reports. The Dashboard shows when the computer was last serviced.
- **Customer report:** a one-page PDF from any results screen with a 0 to 100 health score, findings in plain words, free space before and after, and the upgrade advisor's verdict.
- **Get help:** drafts an email with the report in the user's own mail program, and opens (or installs) RustDesk for remote support. A technician contact can be saved in Technician mode.
- **Symptom picker:** the Dashboard asks "What is the problem?" and runs the matching recipe: slow, no internet, Wi-Fi dropping, pop-ups, updates failing, crashing, printer, sound, Bluetooth or camera. Symptoms are in `definitions/symptoms.json`.
- **Everyday-problem recipes:** printer, sound, Bluetooth, camera and Wi-Fi fixes on Windows, with printer, sound, Bluetooth and Wi-Fi on macOS and Linux.
- **Network check:** adapter, Wi-Fi signal, router, internet, name lookup and a 25 MB download speed test.
- **Backup checkup:** looks for File History and OneDrive folder backup on Windows, Time Machine on macOS, and Timeshift or Deja Dup on Linux. It reports; it does not set a backup up.
- **Upgrade advisor:** "Is this computer worth fixing?" gives a keep, upgrade or replace verdict from memory, drive type and health, free space, age, battery wear and Windows 11 readiness (security chip, Secure Boot, memory, storage; the processor model list is not checked).
- **How-To Guides:** a searchable section with a full walk-through of MendKit and one guide per tool (what it is for, how to run it, how to read the results, what to be careful of). Guides live in `definitions/guides.json`.
- **Tools multi-install:** tick several tools, or use "Select all not installed", then "Install selected".
- **Progress bar:** the bottom panel shows overall progress for every run, using the percentages DISM, SFC and CHKDSK print, and bytes copied during a migration.
- **Tweaks (Windows, Technician mode):** Applying, undoing or using a preset ends on the results screen, showing which tweaks turned on, which were skipped because they need administrator rights, and which failed.
- **Tweaks detail:** 20 registry tweaks in four groups, with Standard and Minimal presets, import and export, and undo. MendKit records each value before changing it, so undo puts back exactly what was there.
- **Migrate:** one computer chooses Receive and shows a six-digit code; the other chooses Send, picks it from the list (or types its address) and enters the code. Moves the user folders, Firefox, Thunderbird, LibreOffice and VS Code settings, Chrome and Edge bookmarks, Outlook files, fonts, game saves, the settings below, and a winget app list the new computer can reinstall. The link is encrypted with keys derived from the code, every file is checked with SHA-256, existing files are never overwritten, and running it again picks up where it stopped.
- **Pre-move report (Migrate):** Send, Back up and Copy from an old drive start with a report (`src/engine/premove.ts`, built in `src/main/movecore.ts`): every item with its size and file count, the estimated time (from the last measured speed, or a cautious assumed one), what does not move and why, and numbered lists of what to do on the old computer first and on the new one afterwards. Tick boxes leave things out and update the size and time. Simple mode is short and plain; Technician mode adds paths, Wi-Fi security types, printer drivers and certificate thumbprints. Save customer copy (PDF) or Print gives the same report in the job report's style; after the move, Compare with the plan and the customer copy show Moved, Partly moved, Not moved or To do beside each item. Other parts of MendKit add sections and items through one file, `src/main/movehooks.ts`.
- **Wi-Fi networks:** Windows (`netsh wlan export profile key=clear` into a private temporary folder deleted straight after reading, then `netsh wlan add profile` from a private file deleted straight after), Mac (`networksetup`; passwords only when the person lets macOS ask for the Mac's password, once per network) and Linux (NetworkManager through `nmcli`). Passwords travel only over the encrypted live link and are kept in memory on the new computer; a drive backup holds them only when the person ticks "Put the Wi-Fi passwords on the backup drive", which says they will be readable there. Open and hidden networks move as they are; work and school (802.1X) networks have no shared password and are listed. Keys are never logged.
- **Printers:** Windows to Windows with Microsoft's PrintBrm (queues, ports and drivers, as administrator, never replacing a queue that is there); otherwise each network printer whose driver the new computer has; Mac and Linux through CUPS as driverless (IPP Everywhere, AirPrint) printers. A printer whose driver cannot move is listed with its make and model. USB printers are plugged in again. The default printer follows.
- **Outlook:** .pst files (to Documents, Outlook Files), signatures, .oft templates and the autocomplete list, and the account list (email and server, never a password) to add again. .ost files are not moved (they download again). The report says to close Outlook when a .pst is open, to export rules (.rwz) from classic Outlook for POP accounts, and what differs for the new Outlook (signatures kept with the account; .pst read-only).
- **Mapped drives, desktop, fonts, certificates:** network drive letters and paths only, never credentials (Windows: under HKCU\Network, connected at the next sign-in; Linux: a network place; Mac: listed). Wallpaper set on all three; Mac Dock and Linux favourites set; Windows taskbar and Start pins and default apps, which Windows protects, listed with the Settings page; Linux default apps set. Fonts the person installed. Personal certificates without their keys, and with their keys only when asked, in a .pfx locked with a password that is typed again on the new computer. Trusted root certificates are not moved.
- **Applying settings (Migrate):** after Receive, Restore or Copy from an old drive, Apply settings from the old computer lists each change; nothing already there is replaced; a question comes first and the main process refuses without it; each change is recorded and Undo Center, Settings from the old computer, puts it back.
- **Accounts (Migrate):** files go into the account chosen on the new computer, whatever its name (other accounts as administrator on Windows). Several old accounts go across in one run, from an old drive or (as administrator on Windows) over the network, each into the account of the same name or the one chosen; two into one each get a "From <name>" folder and app settings come from the first. Settings files that arrived with the move and mention the old home folder (Firefox and Thunderbird prefs.js, VS Code settings.json, LibreOffice registrymodifications.xcu and others) are rewritten to the new one when both computers are the same kind, whole folder names only.
- **Top up (Migrate):** the new computer keeps a record of each file a move brought (`src/engine/topup.ts`). Receive, "Top up from <old computer>" then copies only what is new or changed on the old computer: a file untouched here since the move is brought up to date (checked by SHA-256 just before), one the customer changed here gets the new version beside it as "(migrated)", and one the customer deleted here is not brought back. The results list each.
- **Speed (Migrate):** with a newer MendKit on both sides, up to four files move at once, each over its own connection encrypted with the same code and joined with a session token; SHA-256 checks and resuming are unchanged. A direct cable is found through its 169.254.x.x or fe80:: address and preferred. A short speed test after pairing gives the time left from the start, and the measured speed is remembered for the next report. MendKit 0.20 on either side gets the 0.20 protocol (one connection, no settings), and the results say what stayed behind.
- **Back up and restore with a drive:** Migrate can also copy the same items to a folder on an external drive and restore from it later, on this or another computer. The backup is a plain, unencrypted folder with an index of SHA-256 hashes; restore checks every file against it. Re-running a backup only copies new and changed files.
- **macOS and Linux:** full command packs (91 Linux commands covering apt, dnf, pacman, zypper, Snap and Flatpak; 62 macOS commands including Homebrew). Commands for package managers that are not installed are left out automatically. Tools install through Homebrew or the distro's package manager. Tweaks use `defaults` on macOS (35 tweaks, including per-Mac `-currentHost` settings) and on Linux 32 tweaks for GNOME and Cinnamon (`gsettings`), KDE Plasma (`kwriteconfig`) and XFCE (`xfconf-query`), chosen by the running desktop.
- **Between different systems:** a Windows, macOS or Linux computer can send to, or restore a backup on, any of the three. Wi-Fi networks, printers, fonts, wallpaper and saves that work on every system (Minecraft, Stardew Valley, Terraria, Factorio and others) cross too; Windows-only parts of Outlook land in Documents. User folders map to the matching folders. Firefox, Thunderbird, LibreOffice and VS Code settings and Chrome and Edge bookmarks move between systems. Apps are matched through `definitions/apps.json` (130 common apps) and installed from winget, Homebrew, the distro's package manager or Flatpak; apps with no match are listed in the results. If Firefox or Thunderbird already has a profile on the new computer, the migrated one is added to its profile list. If Chrome or Edge already has bookmarks, the migrated ones are saved to the Desktop as an HTML file to import.
- **Programs (a section of the move report, finished in Migrate, Programs):** reads the installed programs (Windows: the Apps and features entries in HKLM, WOW6432Node and HKCU, Store apps, services and `winget list`; Mac: /Applications; Linux: desktop entries traced to their dpkg, rpm or pacman package, Flatpak and Snap) and gives each one a verdict with one plain sentence why, and before and after steps where there is something to do. Reinstall uses winget's own id when winget recognises the program (exact id match, with a note when the new version will be newer), then `definitions/apps.json`. Runtimes, redistributables, updaters and parts of the system are left behind; drivers, security software, VPNs, backup agents, server software, services, unknown Store apps and licensed programs are done by hand (`definitions/program-kinds.json`). Between systems, `definitions/linux-equivalents.json` names the replacement in the report, and the new computer offers to install it. Each line that can be ticked travels as its own item (`prog-<n>`), so the report's ticks decide what goes. From an old Windows drive the programs and their registry settings are read from the drive's own registry files (copies, with `regf.ts`).
- **Program settings:** `definitions/appsettings.json` (65 rules, in the spirit of USMT's MigApp.xml) says how to detect each program and its version, which files, folders and registry keys hold its settings on each system, what to leave out, and which versions can take them. Passwords, sign-in tokens, cookies, keys, licence files and password databases are never read: the rules are checked for this in `npm test`, and the same patterns are applied again while copying. Settings files that keep a password or token beside ordinary settings (FileZilla, WinSCP, VLC, OBS, Kodi, Git, Everything, and the printer API keys of PrusaSlicer, OrcaSlicer, Bambu Studio and Cura) travel as a cleaned copy made in MendKit's own folder; calibre's mail settings, NppFTP and Sublime Text's SFTP servers stay behind; the old computer is only read. No rule may restore into a place that starts programs by itself (Run keys, COM classes, the Startup folder, autostart, launch agents, shell start files), and a rule that arrives with a move is checked like an imported one. On the new computer, settings are restored only onto an installed, compatible version; every file and registry value replaced is backed up first and the Undo Center puts it back. Registry values keep their exact type. Data such as iPhone backups and QuickBooks company files is never replaced: an arriving file that differs is saved beside it.
- **Copy a program across (Technician, Windows):** for a program with no installer source. Copies its folder, Apps and features entry, vendor registry keys, App Paths, file associations, AppData and ProgramData folders, shortcuts, scheduled tasks and firewall rules, with paths rewritten for the new drive and user name; nothing that exists is replaced. Programs with a service, driver, Windows Installer (MSI) registration or shared folder are refused. Startup entries arrive turned off, the program is started once as a test, and one click removes exactly what was added.
- **Learn mode (Technician):** records a program's settings while it is used: on Windows with the kernel's own registry and file tracing (logman, no extra software; needs administrator rights), on Linux with strace, and on a Mac (and for Flatpak or Snap) by listing the files that change. System noise is filtered out; the result is saved as a rule in `appsettings.user.json`, exportable and importable. The trace stops on Stop, Cancel, after 10 minutes, on the next start after a crash, and from a separate watchdog; the trace file is deleted after it is read.
- **Licences to deactivate:** `definitions/licenses.json` lists the programs to sign out of or deactivate on the old computer (Adobe Creative Cloud, Microsoft 365 and Office, QuickBooks, Quicken, TurboTax, Autodesk, CorelDRAW, Kofax, common antivirus and others) with the exact steps. Office product keys (MSI installs of Office 2003 to 2010, the last five characters for later versions) are shown only on click and never logged; Click-to-Run and Microsoft 365 keep no key.
- **Passwords helper:** Migrate has a "Move saved passwords" guide. MendKit never reads or transfers saved browser passwords (browsers lock them to each computer); it detects the installed browsers and opens each one's password page so the user can turn on sync or use the browser's own export and import.
- **Setup Profiles (Technician mode):** saved bundles of apps, tools and tweaks, applied in one run to set up a new computer. Two built in (`definitions/profiles.json`); make, edit, import and export your own, or tick the apps found on the current computer.
- **Monthly light maintenance:** the Updates screen can schedule a silent monthly run (Task Scheduler on Windows, a LaunchAgent on macOS, a systemd user timer on Linux). It starts MendKit with `--run=light-maintenance --unattended`, which quits when everything is fine and opens the results with a notification when something needs attention.
- **Leaving it to run:** on Windows the preview screen can restart or shut down when a job finishes (one-minute delay, with cancel). A desktop notification shows when a job ends and the window is not in front.
- **Hardware Tests:** keyboard, screen colours, left and right speakers, microphone level, camera preview, USB port check and a processor stress test that records peak temperatures and saves to Reports.
- **Drivers and firmware:** the Updates screen offers the maker's update tool (Dell Command Update, Lenovo System Update, Intel Driver & Support Assistant), opens Windows optional driver updates, backs up installed drivers, and on Linux checks and installs firmware through fwupd.
- **Crash Analyzer:** reads 30 days of crash records (Windows event log and minidump headers, macOS DiagnosticReports, the Linux kernel journal and coredumpctl), explains each stop code in plain language, names the most likely cause and gives an ordered repair plan with buttons. Logic in `src/engine/crash.ts`.
- **Copy from an old drive (Migrate):** for a computer that will not start. Point MendKit at the pulled drive (or its Users/home folder); it finds the user profiles, copies the same items a live migration moves, and guesses the app list from the old program folders. The old drive is only read.
- **Settings from the old drive's registry:** NTUSER.DAT and the SOFTWARE hive are copied to this computer first, so nothing can write to the old drive. As administrator on Windows the copy is loaded with `reg load` under a temporary name (HKU\MendKit-Old-<8 hex>), read, and always unloaded in a `finally`, with retries; a copy Windows will not let go of is unloaded at MendKit's next start. Elsewhere (Mac, Linux, Windows without administrator rights) MendKit's own read-only hive reader (`src/engine/regf.ts`) reads the copy; a damaged or hostile hive is stopped within fixed limits (each key read once, a work and memory budget per read) and reported, never a hang (fuzzed in `src/scripts/regf-fuzz-test.ts`). Printers, the default printer, mapped drives, wallpaper, fonts, default apps, Outlook accounts, Wi-Fi network names (from ProgramData) and public certificates come across; Wi-Fi passwords and private keys cannot, because Windows encrypts them for the old computer's own sign-in. A drive locked by BitLocker is recognised (Windows, and Linux through lsblk) and the screen says how to unlock it with the recovery key; macOS cannot open BitLocker drives at all.
- **Game saves:** save folders for the common launchers (Steam, Ubisoft Connect) and the most-played games, from MendKit's own list (`definitions/gamesaves.json`); games saving into Documents move with Documents, and games with cloud saves are listed to sign in again. The Ludusavi manifest was checked first and is not used: its code is MIT-licensed, but its data is compiled from PCGamingWiki, whose content is licensed CC BY-NC-SA (non-commercial, share-alike). MendKit is used by paid repair shops, so bundling it, or fetching it at run time, would put non-commercial terms on them. MendKit's list is written from each game's own documented save folder instead.
- **Backup image before repair (Technician mode):** a Windows system image (`wbadmin`) to an NTFS drive, a Time Machine backup on macOS, or a Timeshift snapshot on Linux.
- **Secure erase (Technician mode):** overwrite-and-delete for chosen files and folders, free-space overwrite (`cipher /w` on Windows), and a full zero-fill of an external or second drive (`diskpart clean all`, `diskutil secureErase`, `shred`). Each destructive action needs ERASE typed in; the system drive, system folders and whole user folders are refused; the drive list is re-read at the moment of erasing.
- **Technician USB and portable mode (Technician mode, ISO Library):** copies a portable MendKit (the app plus its Electron runtime and a start script) and chosen ISO files to a USB stick. A portable copy has a `portable` marker file and keeps settings, logs and undo records in `MendKitData` beside the app. It runs on the same system family that made it.
- **Offline awareness:** the connection is checked every minute; a "No internet" badge shows and install, update and download screens carry a notice.
- **Reinstall assistant (Technician mode, Repair):** readiness checks (administrator, free space, power, BitLocker), then Windows 11 "Reinstall now" through Recovery settings, or a repair install that mounts a chosen Windows ISO and starts Setup. macOS and Linux get the steps to follow.
- **Weekly backup (Migrate):** schedules the drive backup every Friday at 12:30 through the system scheduler (`--backup --unattended`), silent unless the drive is missing or files failed; also opens File History or Time Machine.
- **Offline installers (Windows, Technician mode, Tools):** saves chosen tools' installers with `winget download` (installer, manifest and checksum) into a cache folder, by default inside MendKit's data folder, so on a technician USB it travels on the stick. With no internet, installs run the saved installer silently using the manifest's switches (or winget's defaults per installer type), after re-checking the file's SHA-256. Tools that run without installing are opened from the folder. Logic in `src/engine/offline.ts` and `src/main/offline.ts`.
- **Reports:** every run saves a full log and a summary.

## Administrator rights

On macOS and Linux, MendKit asks for your password once per run (through polkit on Linux and a system dialog on macOS) and runs that run's admin steps in a single root shell. Only command lines from the definition files are sent to it.

Most repair steps need administrator rights. On Windows, use "Restart as administrator" on the Dashboard; without it those steps are skipped and marked. The design's separate privileged helper is not built yet: for now the whole app runs elevated. The engine still only runs commands by id from the definition files.

## Layout

- `definitions/` - commands per system, recipes and tools, as JSON. Each command's `friendly` block holds its plain-language result text. Add a command or recipe here; no code change needed.
- `src/engine/` - loads definitions, runs steps in order, writes logs. No Electron code, so it can be tested alone.
- `src/engine/tweaks.ts`, `src/engine/migrate.ts` - the tweak manager and the migration protocol.
- `src/engine/premove.ts`, `wifi.ts`, `printers.ts`, `outlook.ts`, `sysmove.ts`, `accounts.ts`, `topup.ts`, `regf.ts`, `oldsettings.ts`, `gamesaves.ts`, `moveitems.ts` - the pre-move report and the migration's settings; `src/main/movecore.ts` and `moveprobe.ts` run them, and `src/main/movehooks.ts` is where other parts plug in their report sections and items.
- `src/engine/programs.ts`, `appsettings.ts`, `copyacross.ts`, `learn.ts`, `licenses.ts`, `registry.ts`, `pathmap.ts` - program verdicts, settings rules, copying a program across, learn mode, licences, exact-type registry access and path rewriting.
- `src/main/` - Electron main process: window, system info, IPC.
- `src/preload/` - the small API the interface is allowed to call.
- `renderer/` - the interface (plain HTML, CSS and JavaScript).

## Not built yet

A self-booting MendKit environment (the technician USB relies on Ventoy and existing rescue ISOs), verified direct downloads for tools that are not in winget, an offline cache of tool installers, copying a program across on macOS and Linux, signed definition files and code signing. The separate privileged helper is also not built: on Windows the whole app runs elevated.
