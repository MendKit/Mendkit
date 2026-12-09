# MendKit safety and reversibility audit

MendKit runs on customers' computers. The rule this audit holds every action to:

> Nothing is removed, overwritten or changed unless the technician clearly chose it, and every risky action has a way back.

This file lists every action that changes a computer, what it changes, how it is undone, what confirms it, and what safety net exists. The rules are enforced by tests (`src/scripts/safety-check.ts`, run by `npm test`, by the Windows and Mac CI jobs, and on every push), so a change that breaks one fails the build.

Status words used below:

- **safe**: was already safe; checked, no change needed.
- **fixed**: had a gap; closed in this audit.
- **remaining risk**: cannot be made fully reversible, or not changed on purpose. The reason is given.

## How the rules are enforced

| Rule | Where it is enforced |
| --- | --- |
| Every catalog command says what it does: `read`, `routine`, `change` or `remove` (`safety.level`). | `loadCatalog` refuses to start with a command that has none. |
| A `change` or `remove` command carries a plain-language warning and an undo (`safety.warn`, `safety.undo`). | `safetyProblems`, at load and in the test. |
| A command marked `read` may not contain text that changes anything. | `looksMutating`, in the test. |
| Text that uninstalls, formats, deletes folders, deletes registry values, changes ownership or touches boot settings must be on `definitions/safety-allowlist.json` with a reason. | `dangerProblems`, over all three catalogs and every command MendKit builds at run time (tool installs and removals, app updates, Free up space, permission grants, browser policy removal, offline downloads). |
| In a recipe, a `change` or `remove` step comes after a restore point (Windows) or snapshot (macOS, Linux), unless the command keeps its own copy (`backup`) or a reason is given why no safety net applies (`noNet`). | `recipeProblems`, in the test. |
| A single `change` or `remove` command runs only after an on-screen question, and on Windows only after a restore point is saved. | `run-command` in the main process (`requireConfirmed`, `runGuarded`); tested with a failing restore point. |
| Every line of MendKit's own code that deletes, erases, uninstalls or changes ownership is counted per file, with a reason. A new one fails the test until it is reviewed. | `sourceProblems`, against the `sources` list in the allowlist. |
| Every action a screen can start (187 of them) is sorted into a group: confirmed, explicit, reversible, adds, own data, opens, reads. A new one fails the test until it is sorted. The "confirmed" ones must refuse to run without the confirmation. | `handlers` list in the allowlist, checked in the test. |
| Copies never replace a file that is already there. | `freeTarget`; tested with an edited file and an edited earlier copy. |
| App updates never uninstall. | Existing test, plus a check for `--uninstall-previous`. |

The confirmation is checked in the main process, not only in the screen, so a bug or a search shortcut in the screen cannot start a risky action without it.

## Repair commands and recipes

206 commands across the three systems: 88 only read, 71 are routine, 38 change settings, 9 delete or uninstall.

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Recipes (Standard service, Network fix, and so on) | Runs a fixed list of commands | Per step, shown in the preview | Preview screen lists every step before Start. Steps that change or delete are now tagged, with their warning and undo | Windows: restore point first, and the recipe stops if it cannot be saved. macOS and Linux: snapshot step first where a step needs one | **fixed** (preview now shows warnings; Linux recipes Slow computer, Updates will not install, Missing drivers and First setup gained a snapshot step) |
| Single command, read or routine (scans, restarts of a service, updates) | Nothing lasting | Not needed | None, on purpose | Not needed | **safe** |
| Single command that changes settings (Windows: Winsock reset, TCP/IP reset, Windows Update reset, the "Secure this computer" fixes) | Network settings, security settings, policy values | Restore point; each command's own undo text | Question under the button with warning and undo; main process refuses without it | Restore point saved first; if it cannot be saved the command does not run unless the technician ticks the override | **fixed** (ran on one click with no restore point before) |
| Single command that changes settings (macOS: camera, microphone and screen permission resets, network reset, LaunchServices reset, power settings, home folder permissions) | Permissions, network settings, power settings | Each command's own undo text; network reset keeps a dated backup folder | Question under the button | Network reset moves files to a backup folder. The others change one setting with a stated undo | **fixed** (ran on one click before) |
| Single command that changes settings (Linux: firewall on, automatic updates on, Wayland on or off, keyring reset, sound reset, driver installs, apt and zypper repair, dnf undo, firmware updates, disabling broken sources) | System settings, drivers, packages | Each command's own undo text; several keep a `.mendkit-backup` copy | Question under the button | Own backup copy where stated; Timeshift snapshot first in recipes | **fixed** |
| Firmware updates (Linux, Updates screen) | BIOS, SSD and device firmware | Usually cannot be undone | Question first (new) | None possible | **fixed** (confirmation), **remaining risk** (firmware cannot be rolled back) |
| Clean temp folders (Windows) | Deletes temporary files | Cannot be undone | Question when run alone; listed in recipe previews | Now deletes only items untouched for a day, and skips a folder with anything newer inside, so an installer waiting for a restart is not broken | **fixed** (deleted everything before) |
| Printer reset (Windows) | Deletes all waiting print jobs | Print again | Question when run alone | Documents are not touched | **fixed** (confirmation) |
| Thin local snapshots (macOS) | Deletes Time Machine local snapshots, including one MendKit made earlier | Cannot be undone | Question when run alone; warning in previews | macOS deletes these itself after a day | **fixed** (confirmation and honest text), **remaining risk** (in Standard service it runs after the snapshot step and can remove that snapshot) |
| Remove unneeded packages, old kernels, old Snap copies, old logs (Linux) | Uninstalls packages, deletes logs | Reinstall; Timeshift snapshot | Question when run alone; warning in previews | Timeshift snapshot first in recipes, if Timeshift is installed | **fixed**, **remaining risk** (no snapshot when Timeshift is not installed) |
| Install all app updates (Windows, used by Light maintenance with app updates and the monthly schedule) | Updates every app through winget | Restore point; reinstall | Recipe preview | Now lists installed apps before and after; an app that went missing is installed again and reported | **fixed**, **remaining risk** (see App updates) |
| Monthly maintenance (scheduled, unattended) | Runs Light maintenance | As above | Chosen once when the schedule is turned on | As above. Admin steps are skipped, never prompted | **safe** |

## App updates

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Update chosen apps, Update everything (Windows) | Each app is updated through winget, one at a time | Reinstall the older version by hand | Tick list, or the Update everything button | MendKit never uninstalls. When winget cannot update in place the new installer is downloaded and opened. New: after a failed update MendKit checks the app is still installed, installs it again if not, and says so plainly | **fixed** (missing-app check), **remaining risk** below |
| Update chosen apps (macOS, Homebrew) | `brew upgrade` per app | `brew` keeps no old version | Tick list | Homebrew's own handling of a failed upgrade | **remaining risk** (not changed: Homebrew removes the old version of a cask as part of its upgrade) |

Remaining risk, Windows: some apps tell winget to remove the old version before installing the new one, and winget has no switch to refuse that. MendKit cannot prevent it; it can only notice and reinstall. The reinstall depends on the maker's download working at that moment. That exact failure has not been reproduced on a real machine since this change; the Windows CI job checks the script is valid PowerShell, that a normal update works, and that winget reports a missing app with the code MendKit looks for.

## Tools

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Install a tool | Installs through winget, Homebrew or the system package manager | Remove, from Tools or the Undo Center | Install button | Recorded, so the Undo Center can remove it | **safe** |
| Remove a tool (Tools screen) | Uninstalls the program | Install again; its settings may not come back | New: a question that says whether MendKit installed it or it was already on the computer. The main process refuses without it | None after the fact | **fixed** (one click uninstalled before, including the customer's own copy) |
| Tools MendKit installed (Undo Center) | Uninstalls the program | Install again | New: question first | A tool that was already installed is no longer recorded as MendKit's, so it is not offered here | **fixed** (an "already installed" result was recorded as a MendKit install) |

## Free up space

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Caches, thumbnails, update downloads, error reports, old logs | Deletes files that are made again | Not needed | Tick list and Delete selected | Files in use are skipped | **safe** |
| Temporary files (Windows) | Deletes temporary files | Cannot be undone | Tick list | Now keeps anything changed in the last day | **fixed** |
| iPhone and iPad backups (Windows, macOS) | Removes a device backup | Put back from the Recycle Bin or Trash | Tick list (never ticked for you) | Now moved to the Recycle Bin or Trash. If it is too big for the Recycle Bin it is left alone and the folder is named | **fixed** (deleted for good before) |
| Recycle Bin or Trash, crash dumps, Windows.old, old Windows parts, hibernation file, old kernels, Docker data, old Timeshift snapshots | Deletes things that cannot be made again | Cannot be undone | New: a question naming each such item; the main process refuses without it | None possible | **fixed** (confirmation) |
| Downloads and large files | Nothing | | | MendKit only shows them | **safe** |

## Moving and copying files

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Migrate over the network, Restore from a backup, Copy from an old drive | Adds files to this computer's folders | Delete the copied files | Tick list and Start | Never replaces a file. A different file with the same name is kept, and the arriving one is saved beside it as "name (restored)", then "(restored 2)" and so on. Every copy is checked by SHA-256 | **fixed** (an earlier "(restored)" or "(migrated)" copy could be replaced) |
| Back up to a drive, weekly backup | Writes into the MendKit-Backup folder on the chosen drive | Delete the folder | Folder picker and Start | Only its own folder | **remaining risk** (the backup holds one version: a changed file replaces its older copy in the backup, so a damaged or encrypted file replaces the good copy at the next run. Not changed: keeping versions is a feature of its own) |
| Copy photos from a phone | Adds files to the chosen folder | Delete them | Start | Never replaces; the phone is only read | **safe** |
| Recover deleted files (PhotoRec) | Writes recovered files to another drive | Delete them | Start | Refuses to write to the drive being searched | **safe** |
| Technician USB, ISO copies | Adds a MendKit folder and ISO files to the stick | Delete them | Start | No formatting | **safe** |
| Reinstall apps from a list | Installs apps | Uninstall | Button | Installs only | **safe** |

## Permissions on an old drive

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Give this account permission to read an old user folder | Windows: adds a read-only permission, and where refused first makes Administrators the owner. macOS: ignores ownership on the plugged-in drive, or adds a read-only permission. Linux: adds a read-only permission, or opens the file modes | New: Undo Center, Take back | New: it used to run by itself as soon as closed folders were found. It now waits for a button, with a Carry on without them choice | New: the permissions as they were are saved first (Windows ACLs, Linux modes), each grant is recorded, and the undo is built from that record. Refused for the folder of anyone who uses this computer | **fixed**, **remaining risk** (on Windows the change of owner to Administrators is not put back; the old owner is an account from another computer that this one cannot name) |

## Erasing

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Erase chosen files and folders | Overwrites and deletes them | None, by design | Type ERASE; checked in the main process with what was actually typed | System folders, the home folder, whole drives and MendKit's own folders are refused | **safe** (the screen used to send a fixed "ERASE"; it now sends the typed text) |
| Erase free space | Overwrites empty space only | Not needed | Button | Existing files untouched | **safe** |
| Erase a whole drive | Destroys everything on the drive | None, by design | Type ERASE | The system drive is never listed. New: on every system, a drive holding MendKit, its data, its logs, its saved installers or the home folder is never listed (a portable MendKit on a USB stick was listed on macOS and Linux before). New: the erase is refused if the drive no longer matches what was shown, since drive numbers move when drives are plugged in | **fixed**, **remaining risk** (a second internal drive holding the customer's data is offered on Windows; typing ERASE is the only guard. The weekly backup drive can also be chosen) |
| Reset this PC, Erase All Content and Settings | Opens the system's own tool | | The system's own prompts | | **safe** |

## Browsers, startup items, remote access programs

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Browser cleanup: extensions, notification permissions | Removes ticked extensions and permissions | Undo Center, Put back | Tick list and Clean selected | Settings files are copied and extension files moved to quarantine first. New: the extension's own saved data (where a password manager or wallet keeps its vault) goes to quarantine with it instead of being deleted | **fixed** |
| Browser cleanup: policies | Deletes a policy registry key or file | Double-click the saved `.reg` file; Undo Center for files | Tick list | Exported first, deleted only if the export worked | **safe** |
| Startup items off (Windows, Linux) | Turns an item off | Turn back on, same screen | Tick list | Previous state recorded | **safe** |
| Startup items removed (macOS) | Moves the item's file aside | Undo Center for your own items | Tick list | Moved, not deleted | **safe**, **remaining risk** (items for the whole Mac are moved to /Library/Application Support/MendKit/Quarantine but are not listed in the Undo Center; move them back by hand) |
| Login item removed (macOS) | Takes an app off the login list | Add it again in System Settings | New: question first | The app is not removed | **fixed** |
| Remote access audit, Remove selected | Stops, disables and uninstalls the ticked programs; loose copies are quarantined | Reinstall; Undo Center for quarantined files | A confirmation page listing them; the main process now refuses without it | Loose files moved, not deleted | **safe**, **remaining risk** (uninstalling is the purpose; the maker's uninstaller decides what settings go) |

## Tweaks and setup profiles

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Apply tweaks, apply a profile | Registry values, macOS defaults, desktop settings | Undo Center, Put back, or Undo all | Tick list and Apply | The value as it was is written to a journal before each change | **safe** |
| Delete a saved profile | MendKit's own list | Export first | New: question first | Nothing on the computer is uninstalled | **fixed** |

## Windows 11 upgrade, boot and disk repair

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Convert the drive to GPT (MBR2GPT) | Partition layout of the system drive | Not practical | Question under the button (was a line in the status bar); the main process now refuses without it | Microsoft's own validation runs first and nothing is changed if it fails | **fixed** (visible confirmation), **remaining risk** (cannot be reversed; no backup is forced first) |
| Restart into firmware settings | Restarts in 10 seconds | | Question under the button; main process check | | **fixed** |
| Allow the upgrade on unsupported hardware | One registry value | Delete the value | Question under the button | | **safe** |
| Start the Windows 11 upgrade | Downloads and opens Microsoft's Installation Assistant | Windows' own Go back, for ten days | Button; the assistant asks again | Signature checked | **safe** |
| Boot repair (Linux live USB) | File system repair, boot loader reinstall, start-up images | Cannot be undone | New: question naming the partition and what each ticked repair does; main process check | None | **fixed** (confirmation), **remaining risk** (a repair on a failing drive can lose files; MendKit does not force an image first) |
| Check or repair another drive (macOS) | Disk repair when Repair is ticked | Cannot be undone | The Repair tick box | | **safe** |
| Restart and upgrade (Fedora) | Restarts into the release upgrade | Timeshift or a backup | New: question first; main process check | | **fixed** |
| Backup image before repair | Writes a system image, Time Machine backup or Timeshift snapshot | Delete it | Button | | **safe** |

## MendKit itself

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Self-update | Replaces MendKit | Install the older version | Download, then Install | Not allowed while a job runs | **safe** |
| Offline installer cache, schedules, check-ins, reports | MendKit's own files and its own scheduled task | Turn off or delete | Buttons | | **safe** |

## Remaining risks, in one place

1. **winget can remove an app as part of its own update.** MendKit now notices and reinstalls, but cannot prevent it, and the reinstall needs the maker's download to work.
2. **A Windows restore point is not a backup.** It covers Windows settings and programs, not documents. Windows also saves at most one per 24 hours by default, so the "restore point first" step may reuse one from earlier that day.
3. **Linux has a snapshot only when Timeshift is installed and set up; the macOS snapshot is a local one that macOS deletes after about a day.** Neither stops a recipe if it fails.
4. **Things that are destructive by design** stay destructive: secure erase, emptying the Recycle Bin or Trash, Windows.old, old kernels, MBR2GPT, firmware updates, file system repair. Each now asks first and says it cannot be undone.
5. **The backup keeps one version of each file.**
6. **Ownership taken on an old drive (Windows) is not put back.**
7. **A second internal drive can be chosen for a whole-drive erase on Windows.**
8. **Package managers decide what an upgrade removes** (`apt full-upgrade`, `brew upgrade`, `dnf upgrade`). These are marked routine because they are the system's normal update path.

## What was and was not tested

- Run here on Linux: the full test suite, and the real app driven through its screens (a risky command opens its question and does not run; an unconfirmed call is refused by the main process; a read-only command still runs on one click; the recipe preview shows warnings; tool removal says whose copy it is).
- Run by CI on real Windows: every PowerShell script parsed, the safety rules, the new temp cleanup against real files, the permission grant with its saved ACLs and its undo, winget's "not installed" code.
- Run by CI on real macOS: shell scripts parsed, the safety rules.
- **Not tested on real hardware:** the Windows and macOS screens themselves (confirmation boxes on those systems), the restore point gate before a real Windows command, moving a real iPhone backup to the Recycle Bin or Trash, the whole-drive erase guards with real drives on macOS (APFS mapping is tested against sample `diskutil` output only), the macOS and Linux permission undo on a real old drive, and the app-update reinstall path against a real update that removes an app.
