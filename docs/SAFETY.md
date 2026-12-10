# MendKit safety and reversibility audit

MendKit runs on customers' computers. The rule this audit holds every action to:

> Nothing is removed, overwritten or changed unless the technician clearly chose it, and every risky action has a way back.

The audit started after an app update change uninstalled apps that winget could not update in place, and the reinstall then failed. App updates never uninstall now, and are checked more closely below than anything else.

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
| A command marked `readOnly` (the real-machine CI checks run every one of these for real) must be level `read`. | In the test. |
| Text that uninstalls, formats, deletes folders, deletes registry values, changes ownership or touches boot settings must be on `definitions/safety-allowlist.json` with a reason. An update that is allowed to remove packages (`full-upgrade`, `dist-upgrade`, `distro-sync`, `--allowerasing`) counts as uninstalling, so a routine update that could remove packages fails the test. | `dangerProblems`, over all three catalogs and every command MendKit builds at run time (tool installs and removals, app updates, Free up space, permission grants, browser policy removal, offline downloads). |
| In a recipe, a `change` or `remove` step comes after a restore point (Windows) or snapshot (macOS, Linux), unless the command keeps its own copy (`backup`) or a reason is given why no safety net applies (`noNet`). | `recipeProblems`, in the test. |
| A single `change` or `remove` command runs only after an on-screen question, and on Windows only after a restore point is saved. | `run-command` in the main process (`requireConfirmed`, `runGuarded`); tested with a failing restore point. |
| App updates chosen on Windows (with administrator rights) run only after a restore point is saved, unless the technician ticks the override. | `app-updates-selected` (`runStepsGuarded`); tested with a failing restore point. |
| Removing a tool with apt, dnf or zypper checks first and removes nothing if another package would go with it. | `toolCommand`; checked for every tool in the test. |
| Tweak presets (applied in one go, also by setup profiles) never switch on a tweak that deletes files for good. | In the test. |
| Every line of MendKit's own code that deletes, erases, uninstalls or changes ownership is counted per file, with a reason. A new one fails the test until it is reviewed. | `sourceProblems`, against the `sources` list in the allowlist. |
| Every action a screen can start (216 of them) is sorted into a group: confirmed, explicit, reversible, adds, own data, opens, reads. A new one fails the test until it is sorted. The "confirmed" ones must refuse to run without the confirmation. | `handlers` list in the allowlist, checked in the test. |
| Copies never replace a file that is already there, and a file is only "already there" when its content is the same (SHA-256), never just its name and size. | `freeTarget`; tested with an edited file, an edited earlier copy, and a changed file of the same size (restore, old drive and network). |
| App updates never uninstall. | Existing test, plus a check for `--uninstall-previous`. |

The confirmation is checked in the main process, not only in the screen, so a bug or a search shortcut in the screen cannot start a risky action without it.

## Repair commands and recipes

206 commands across the three systems: 88 only read, 69 are routine, 40 change settings, 9 delete or uninstall.

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Recipes (Standard service, Network fix, and so on) | Runs a fixed list of commands | Per step, shown in the preview | Preview screen lists every step before Start. Steps that change or delete are tagged, with their warning and undo | Windows: restore point first, and the recipe stops if it cannot be saved. macOS and Linux: snapshot step first where a step needs one | **fixed** (preview shows warnings; Linux recipes Slow computer, Updates will not install, Missing drivers and First setup gained a snapshot step) |
| Single command, read or routine (scans, restarts of a service, updates) | Nothing lasting | Not needed | None, on purpose | Not needed | **safe** |
| Single command that changes settings (Windows: Winsock reset, TCP/IP reset, Windows Update reset, the "Secure this computer" fixes, Install all app updates) | Network settings, security settings, policy values, apps | Restore point; each command's own undo text | Question under the button with warning and undo; main process refuses without it | Restore point saved first; if it cannot be saved the command does not run unless the technician ticks the override | **fixed** (ran on one click with no restore point before) |
| Single command that changes settings (macOS: camera, microphone and screen permission resets, network reset, LaunchServices reset, power settings, home folder permissions) | Permissions, network settings, power settings | Each command's own undo text; network reset keeps a dated backup folder | Question under the button | Network reset moves files to a backup folder. The others change one setting with a stated undo | **fixed** (ran on one click before) |
| Single command that changes settings (Linux: firewall on, automatic updates on, Wayland on or off, keyring reset, sound reset, driver installs, codecs, apt and zypper repair, dnf undo, firmware updates, disabling broken sources) | System settings, drivers, packages | Each command's own undo text; several keep a `.mendkit-backup` copy | Question under the button | Own backup copy where stated; Timeshift snapshot first in recipes | **fixed** |
| Install all updates (Linux, apt) | Installs every update | Timeshift, or the package's older version | Install updates button | Now `apt-get upgrade --with-new-pkgs`: it never removes a package. An update that would need one removed is held back, and the result names it | **fixed** (`full-upgrade -y` could remove packages without asking) |
| Install media codecs (Fedora) | Adds RPM Fusion and swaps the limited ffmpeg for the full one (`--allowerasing`) | `dnf swap ffmpeg ffmpeg-free --allowerasing` | Question first; tagged in the First setup preview | Snapshot step first in First setup | **fixed** (was marked routine) |
| Firmware updates (Linux, Updates screen) | BIOS, SSD and device firmware | Usually cannot be undone | Question first | None possible | **fixed** (confirmation), **remaining risk** (firmware cannot be rolled back) |
| Clean temp folders (Windows) | Deletes temporary files | Cannot be undone | Question when run alone; listed in recipe previews | Deletes only items untouched for a day, and skips a folder with anything newer inside, so an installer waiting for a restart is not broken | **fixed** (deleted everything before) |
| Printer reset (Windows) | Deletes all waiting print jobs | Print again | Question when run alone | Documents are not touched | **fixed** (confirmation) |
| Thin local snapshots (macOS) | Deletes older Time Machine local snapshots | Cannot be undone for the older ones | Question when run alone; warning in previews | Now always keeps the newest snapshot, so the one Standard service saves at its start stays | **fixed** (it asked macOS to free 10 GB from local snapshots, which could delete every one, including the one MendKit had just made) |
| Remove unneeded packages, old kernels, old Snap copies, old logs (Linux) | Uninstalls packages, deletes logs | Reinstall; Timeshift snapshot | Question when run alone; warning in previews | Timeshift snapshot first in recipes, if Timeshift is installed | **fixed**, **remaining risk** (no snapshot when Timeshift is not installed; apt's own log, /var/log/apt/history.log, lists what went) |
| Old kernels (Linux: Free up space, and Remove old kernels on dnf systems) | Uninstalls the packages of older kernels | Cannot be undone; the kept kernels still start the computer | A question naming the kernels to remove and to keep | New: only kernel packages go (apt autoremove, which removed any unneeded package, is no longer used). The running kernel is never removed and one other is always kept; nothing is removed if the running kernel is not an installed package, or if apt's or rpm's own dry run shows another package would go with them. The result names what was removed and kept. One script (`src/engine/kernels.ts`), tested against stand-in package tools and listed on every distribution in CI | **fixed** (removed every unneeded package; the dnf command could remove the running kernel when the computer was started on an older one) |
| Monthly maintenance (scheduled, unattended) | Runs Light maintenance, with or without app updates | As below | Chosen once when the schedule is turned on; the card says how app updates are protected | Admin steps are skipped, never prompted. With app updates on Windows, a restore point must be saved first or the updates wait a month | **fixed** (app updates ran with no restore point) |

## App updates

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Update chosen apps (Windows) | Each ticked app is updated through winget, one at a time | Restore point; or the older version from the maker | The tick list and Update N selected | MendKit never uninstalls. When winget cannot update in place the new installer is downloaded and opened. After a failed update MendKit checks the app is still installed, installs it again if not, and says so plainly. New: with administrator rights a restore point is saved first, and nothing is updated if it cannot be (Technician mode can tick "Go ahead even if a restore point cannot be saved"). The screen says which of these applies | **fixed**, **remaining risk** below |
| Update everything (Windows, macOS) | Every app with an update | As above | New: a question listing every app, with the safety net in words. It used to start on one click | As above | **fixed** |
| Install all app updates (Windows, Light maintenance with app updates, the monthly schedule, and as a single command) | `winget upgrade --all` | Restore point; reinstall | Recipe preview, or the question for a single command | Lists installed apps before and after; an app that went missing is installed again and reported. New: marked as a change, so a restore point must be saved first in the recipe and for a single run | **fixed** |
| Update chosen apps (macOS, Homebrew) | `brew upgrade` per app | `brew` keeps no old version | Tick list | Homebrew's own handling of a failed upgrade | **remaining risk** (not changed: Homebrew replaces the old version of a cask as part of its upgrade) |

Remaining risk, Windows: some apps tell winget to remove the old version before installing the new one, and winget has no switch to refuse that. MendKit cannot prevent it; it notices, reinstalls, and (as administrator) has a restore point to go back to. The reinstall depends on the maker's download working at that moment. Without administrator rights no restore point can be saved, and the screen says so before the updates run. That exact failure has not been reproduced on a real machine since this change; the Windows CI job checks the script is valid PowerShell, that a normal update works, and that winget reports a missing app with the code MendKit looks for.

## Tools

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Install a tool | Installs through winget, Homebrew or the system package manager | Remove, from Tools or the Undo Center | Install button | Recorded, so the Undo Center can remove it | **safe** |
| Remove a tool (Tools screen) | Uninstalls the program | Install again; its settings may not come back | A question that says whether MendKit installed it or it was already on the computer. The main process refuses without it | New on Linux: apt, dnf and zypper also remove everything that depends on the package, so MendKit checks first and removes nothing if anything else would go (pacman refuses by itself) | **fixed** (one click uninstalled before, including the customer's own copy; on Linux it could take a desktop meta-package with it) |
| Tools MendKit installed (Undo Center) | Uninstalls the program | Install again | Question first | A tool that was already installed is not recorded as MendKit's, so it is not offered here. Same Linux check as above | **fixed** |
| Save tools for offline use | Writes installers into the chosen cache folder | Remove them from the Tools screen | Save selected | New: the cache can be any folder (a USB stick, for example), so a folder there with a tool's name that MendKit did not make is left alone and that save fails with a plain message | **fixed** (such a folder was deleted and replaced) |

## Free up space

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Caches, thumbnails, update downloads, error reports, old logs | Deletes files that are made again | Not needed | Tick list and Delete selected | Files in use are skipped | **safe** |
| Temporary files (Windows) | Deletes temporary files | Cannot be undone | Tick list | Keeps anything changed in the last day | **fixed** |
| iPhone and iPad backups (Windows, macOS) | Removes a device backup | Put back from the Recycle Bin or Trash | Tick list (never ticked for you) | Moved to the Recycle Bin or Trash. If it is too big for the Recycle Bin it is left alone and the folder is named | **fixed** (deleted for good before) |
| Recycle Bin or Trash, crash dumps, Windows.old, superseded Windows components, hibernation file, old kernels, Docker data, old Timeshift snapshots | Deletes things that cannot be made again | Cannot be undone | A question naming each such item; the main process refuses without it | None possible | **fixed** (confirmation; the components text now says what Microsoft documents: installed updates can still be uninstalled) |
| Downloads and large files | Nothing | | | MendKit only shows them | **safe** |

## Moving and copying files

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Migrate over the network, Restore from a backup, Copy from an old drive | Adds files to this computer's folders | Delete the copied files | Tick list and Start | Never replaces a file. A different file with the same name is kept, and the arriving one is saved beside it as "name (restored)", then "(restored 2)" and so on. "Already there" means the same content by SHA-256 (the backup's index, the old drive's file, or the sending computer on request), never just the same name and size. A name Windows cannot hold (a Mac's "Invoice 1:2.pdf") arrives on Windows with a look-alike character ("Invoice 1：2.pdf"), beside any file already there, and the summary lists every such file. Every copy is checked by SHA-256 | **fixed** (an earlier "(restored)" or "(migrated)" copy could be replaced; a changed file of the same size was skipped as "already there"; names with ":" or "\\" were refused on Mac and Linux) |
| Back up to a drive, weekly backup | Writes into the MendKit-Backup folder on the chosen drive | Delete the folder | Folder picker and Start | Only its own folder. Files are stored under names any drive can hold, with the real name in the index, and two names the backup drive would see as one ("A.txt" and "a.txt" on exFAT) are stored apart | **remaining risk** (the backup holds one version: a changed file replaces its older copy in the backup, so a damaged or encrypted file replaces the good copy at the next run. Not changed: keeping versions is a feature of its own) |
| Copy photos from a phone | Adds files to the chosen folder | Delete them | Start | Never replaces; the phone is only read | **safe** |
| Recover deleted files (PhotoRec) | Writes recovered files to another drive | Delete them | Start | Refuses to write to the drive being searched | **safe** |
| Technician USB, ISO copies | Adds a MendKit folder and ISO files to the stick | Delete them | Start | No formatting | **safe** |
| Reinstall apps from a list | Installs apps | Uninstall | Button | Installs only | **safe** |

## Permissions on an old drive

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Give this account permission to read an old user folder | Windows: adds a read-only permission, and where refused first makes Administrators the owner. macOS: ignores ownership on the plugged-in drive, or adds a read-only permission. Linux: adds a read-only permission, or opens the file modes | Undo Center, Take back | It used to run by itself as soon as closed folders were found. It now waits for a button, with a Carry on without them choice | The permissions as they were are saved first (Windows ACLs, Linux modes), each grant is recorded, and the undo is built from that record. Refused for the folder of anyone who uses this computer, now also when MendKit runs as root or from an account kept outside the usual users folder | **fixed**, **remaining risk** (on Windows the change of owner to Administrators is not put back; the old owner is an account from another computer that this one cannot name) |

## Erasing

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Erase chosen files and folders | Overwrites and deletes them | None, by design | Type ERASE; checked in the main process with what was actually typed | System folders, the home folder, whole drives and MendKit's own folders are refused | **safe** (the screen used to send a fixed "ERASE"; it now sends the typed text) |
| Erase free space | Overwrites empty space only | Not needed | Button | Existing files untouched | **safe** |
| Erase a whole drive | Destroys everything on the drive | None, by design | Type ERASE | The system drive is never listed. On every system a drive holding MendKit, its data, its logs, its saved installers, the home folder or (new) the weekly backup is never listed (a portable MendKit on a USB stick was listed on macOS and Linux before). The erase is refused if the drive no longer matches what was shown, since drive numbers move when drives are plugged in. New on Windows: a drive that holds a Windows installation, user folders or a MendKit backup says so in the list and under it | **fixed**, **remaining risk** (a second internal drive holding the customer's data is still offered on Windows, labelled; typing ERASE is the last guard) |
| Reset this PC, Erase All Content and Settings | Opens the system's own tool | | The system's own prompts | | **safe** |

## Browsers, startup items, remote access programs

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Browser cleanup: extensions, notification permissions | Removes ticked extensions and permissions | Undo Center, Put back | Tick list and Clean selected | Settings files are copied and extension files moved to quarantine first. The extension's own saved data (where a password manager or wallet keeps its vault) goes to quarantine with it instead of being deleted | **fixed** |
| Browser cleanup: policies | Deletes a policy registry key or file | Double-click the saved `.reg` file; Undo Center for files | Tick list | Exported first, deleted only if the export worked | **safe** |
| Startup items off (Windows, Linux) | Turns an item off | Turn back on, same screen | Tick list | Previous state recorded | **safe** |
| Startup items removed (macOS) | Moves the item's file aside | Undo Center for your own items | Tick list | Moved, not deleted | **safe**, **remaining risk** (items for the whole Mac are moved to /Library/Application Support/MendKit/Quarantine but are not listed in the Undo Center, which runs without administrator rights; move them back by hand) |
| Login item removed (macOS) | Takes an app off the login list | Add it again in System Settings | Question first | The app is not removed | **fixed** |
| Remote access audit, Remove selected | Stops, disables and uninstalls the ticked programs; loose copies are quarantined | Reinstall; Undo Center for quarantined files | A confirmation page listing them; the main process refuses without it | Loose files moved, not deleted. On Linux a package is not removed if other packages would go with it. New on Mac and Linux: a loose copy is a real program file or folder only (an installer, an executable named after the product, a product folder in /opt, or a product-named folder holding such a program), never a person's folder that carries the name, such as "TeamViewer invoices". New on Windows: each uninstaller has a time limit (5 minutes, or 15 when it opens a window to answer), and Cancel stops the waiting; either way the uninstaller is left running, never ended half-way, and the result says so | **fixed** (a person's folder named after a product was quarantined; the run could wait on an uninstaller for ever), **remaining risk** (uninstalling is the purpose; the maker's uninstaller decides what settings go) |

## Hijacked settings, drive encryption, new build check

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Hijacked settings: scan | Nothing (reads the hosts file, proxy and DNS settings, Defender exclusions and policies, Image File Execution Options, Winlogon, shortcuts, root certificates, WMI consumers, SSH keys, cron, ld.so.preload) | Not needed | None | Not needed | **safe** |
| Hijacked settings: Put back selected | Only the ticked items: hosts lines become comments; a proxy is switched off (Windows registry values and connection blob, WinHTTP, Mac network service, GNOME or KDE); DNS goes back to automatic; a Defender exclusion, a program redirect or the per-user shell value is removed; the sign-in shell or Userinit is set back to its default (the userinit.exe of the Windows folder in use, which is not always C:); a URL is taken out of a browser shortcut or launcher; SSH keys are renamed beside themselves | Undo Center, "Hijacked settings put back", one by one | Question under the button listing every change; the main process refuses without it (`hijack-fix`). Only clear problems are ticked for the technician: well-known or security sites in the hosts file, a local adware proxy, criminal DNS, the browser's own shortcut with a site added, the sign-in back door. A company's own hosts entries, shortcuts someone made for a site, SSH keys and unknown DNS are listed unticked | Each fix first checks the setting is still exactly what the scan saw and leaves it alone if not (the hosts file by a fingerprint of the text the scan read). DNS on a connection whose own address is typed in by hand is report-only: clearing it would leave no DNS at all. Registry values keep their type, and a fix that cannot write all its values puts back the ones it wrote. The old value, file or shortcut is kept (journal `hijack-undo.json`, written as each fix succeeds; copies in `hijack-backups`). Each undo checks the setting is still what MendKit left before writing the old one back | **new** (review: Userinit on other drives, static-address DNS, stale hosts scans, registry types and half-done registry fixes, default ticks, undo checks for DNS and desktop proxies **fixed**) |
| Hijacked settings: put one back (Undo Center) | Writes back the exact old value or file | Fix it again from a new scan | Question under the button, listing exactly what will be written back (from the record, not its title) | Refuses when the setting was changed again after MendKit's fix. The journal is in the user's own folder, so before an undo uses a record MendKit checks it is one its own fixes could write: the hosts file of this system, copies only from `hijack-backups`, only the registry values the fixes change, a real kwriteconfig, only the GNOME proxy mode, launchers and SSH key files only in the user's own folders. An unreadable journal is kept aside, never overwritten. Remaining risk: a program running as the user can still edit MendKit's own copies in `hijack-backups` (the hosts copy) or a record's old values within those limits; the question shows what will be written | **new** (review: tampered journal records **fixed**) |
| Drive encryption: scan, show the recovery key | Nothing. Showing the key needs administrator rights and happens only on a click | Not needed | None | The key is never written to a log or report | **safe** |
| Drive encryption: save the key to a file | Writes a new text file where the technician chooses | Delete the file | Save dialog | Refuses to save on the drive the key unlocks, and on another BitLocker drive that unlocks by itself or is the encrypted Windows drive (it cannot be read when the key is needed). An encrypted USB stick with its own password is allowed | **new** (review: other encrypted drives **fixed**) |
| Drive encryption: pause protection for one restart, resume | `Suspend-BitLocker -RebootCount 1`, `Resume-BitLocker` on the chosen drive letter | Resume (or one restart) / pause again | Question under the button; the main process refuses without it | Drive letter checked (`C:` form only); pausing resumes by itself after one restart. Only the Windows drive is paused: Windows counts restarts only for it, so a data drive would stay paused (the button is not offered and the command refuses) | **new** (review: data drives **fixed**) |
| Drive encryption: add a recovery key | Adds a BitLocker recovery password protector | Undo Center, "Recovery keys MendKit added", removes that key by its ID | Question under the button; the main process refuses without it | Additive: the drive unlocks as before. The removal refuses to take away the last way to unlock the drive, and only removes the recovery password with the ID MendKit recorded, on whichever drive has it now (drive letters change); if that drive is not connected it says so and keeps the record. The key's ID is read from the job's output even when it arrives in pieces | **new** (review: ID lost in split output, removal by an old drive letter **fixed**) |
| New build check | Nothing (reads memory, graphics, drives, devices, firmware, Secure Boot, TPM, network link speed); opens Disk Management or Device Manager on a click | Not needed | None | Not needed | **safe** |

## Check-in jobs, Before and after, Check a copy

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Snapshot at check-in, Before and after snapshot (`job-snapshot`, `snapshot-take`) | Nothing on the computer. Reads programs, startup items, accounts, administrators, printers, devices with a problem, security settings (firewall, antivirus, BitLocker or FileVault, automatic sign-in on or off, activation, Gatekeeper, SIP) and the names and sizes of the files in the customer's folders. Writes MendKit's own record in its data folder (`jobs/`) | Delete the check-in or the snapshot | None the first time. Taking it again replaces the first snapshot, so the screen asks, and the main process refuses without it | Never reads a file's contents or a password: automatic sign-in is read as on or off (`-Name AutoAdminLogon`, never `DefaultPassword`), the Mac's `kcpassword` is not read. Links and junctions are not followed. A folder that cannot be read, or stops answering part-way (a drive removed), is reported as a whole, never as its files gone missing | **new** |
| Hand-back checks, Compare with now (`job-handback`, `snapshot-compare`) | Nothing on the computer. Takes a second snapshot and compares; reads restart pending, Windows Update pause, Safe Mode, BitLocker paused, crashes since check-in. Writes MendKit's own record | Not needed | None | Read-only. Buttons only open the screen that helps (Undo Center, Free up space, Updates, Crash Analyzer), which has its own questions | **new** |
| Job report (`job-report`), Check a copy list (`copy-check-csv`) | Writes a new PDF or CSV where the technician chooses | Delete the file | Save dialog | Offers a name not used yet, refuses a name that is already there, and writes with `wx` so a file that appears meanwhile is not replaced. The report holds no file contents and no passwords; when a note looks like it holds a password or PIN, the screen says which and asks before making the report | **new** |
| Delete a check-in (`checkin-delete`), Delete the snapshot (`snapshot-forget`) | Deletes MendKit's own record and file lists for it | Cannot be undone | Question under the button; the main process refuses without it (new for check-ins, which now also carry snapshots) | Only MendKit's own files under `jobs/`, by a check-in ID or `own`; never a file of the customer's | **fixed** (deleting a check-in did not ask in the main process) |
| Check a copy (`copy-check`) | Nothing. Lists both folders and, when ticked, reads both copies of each file to compare their SHA-256 (the hashing backup and migration use) | Not needed | None | Refuses the same folder twice, one inside the other, and the top of a MendKit backup. A drive that stops answering part-way stops the check with a plain message instead of reporting every remaining file missing | **new** |

## Tweaks and setup profiles

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Apply tweaks, apply a profile | Registry values, macOS defaults, desktop settings | Undo Center, Put back, or Undo all | Tick list and Apply | The value as it was is written to a journal before each change | **safe** |
| Linux Standard preset | Ticks a set of desktop tweaks | Untick | Apply | New: it no longer includes "Empty the trash automatically", which deletes old Trash files for good the moment it is on (turning it off does not bring them back). The tweak is still there to tick by hand, and says so plainly | **fixed** |
| Delete a saved profile | MendKit's own list | Export first | Question first | Nothing on the computer is uninstalled | **fixed** |

## Windows 11 upgrade, boot and disk repair

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Convert the drive to GPT (MBR2GPT) | Partition layout of the system drive | Not practical | Question under the button (was a line in the status bar); the main process refuses without it | Microsoft's own validation runs first and nothing is changed if it fails | **fixed** (visible confirmation), **remaining risk** (cannot be reversed; no backup is forced first) |
| Restart into firmware settings | Restarts in 10 seconds | | Question under the button; main process check | | **fixed** |
| Allow the upgrade on unsupported hardware | One registry value | Delete the value | Question under the button | | **safe** |
| Start the Windows 11 upgrade | Downloads and opens Microsoft's Installation Assistant | Windows' own Go back, for ten days | Button; the assistant asks again | Signature checked | **safe** |
| Repair install from an ISO | Opens Windows Setup from the ISO | Windows' own Go back | Setup's own pages (MendKit lists which choice keeps files and apps) | | **safe** |
| Boot repair (Linux live USB) | File system repair, boot loader reinstall, start-up images | Cannot be undone | Question naming the partition and what each ticked repair does; main process check | None | **fixed** (confirmation), **remaining risk** (a repair on a failing drive can lose files; MendKit does not force an image first) |
| Check or repair another drive (macOS) | Disk repair when Repair is ticked | Cannot be undone | The Repair tick box | | **safe** |
| Restart and upgrade (Fedora) | Restarts into the release upgrade | Timeshift or a backup | Question first; main process check | | **fixed** |
| Backup image before repair | Writes a system image, Time Machine backup or Timeshift snapshot | Delete it | Button | | **safe** |

## MendKit itself

| Action | What it changes | Undo | Confirmation | Safety net | Status |
| --- | --- | --- | --- | --- | --- |
| Self-update | Replaces MendKit | Install the older version | Download, then Install | Not allowed while a job runs | **safe** |
| Offline installer cache, schedules, check-ins, reports | MendKit's own files and its own scheduled task | Turn off or delete | Buttons; deleting a check-in asks first, in the screen and in the main process | | **safe** |

## Remaining risks, in one place

1. **winget can remove an app as part of its own update.** MendKit notices and reinstalls, and with administrator rights saves a restore point first, but cannot prevent it, and the reinstall needs the maker's download to work.
2. **A Windows restore point is not a backup.** It covers Windows settings and programs, not documents. Windows also saves at most one per 24 hours by default, so the "restore point first" step may reuse one from earlier that day.
3. **Linux has a snapshot only when Timeshift is installed and set up; the macOS snapshot is a local one that macOS deletes after about a day.** Neither stops a recipe if it fails.
4. **Things that are destructive by design** stay destructive: secure erase, emptying the Recycle Bin or Trash, Windows.old, old kernels, MBR2GPT, firmware updates, file system repair. Each asks first and says it cannot be undone.
5. **The backup keeps one version of each file.**
6. **Ownership taken on an old drive (Windows) is not put back.**
7. **A second internal drive can be chosen for a whole-drive erase on Windows.** It is labelled when it holds Windows, user folders or a MendKit backup.
8. **Some package managers decide what an upgrade removes.** apt no longer can (MendKit uses `upgrade --with-new-pkgs`), and `dnf upgrade`, `zypper update` and `pacman -Syu --noconfirm` do not remove conflicting packages without being told to. `brew upgrade` replaces the old version of an app, and `snap refresh` and `flatpak update` replace apps in place. These stay routine because they are the system's normal update path.
9. **Mac startup items for the whole Mac are not in the Undo Center.** They are moved, not deleted, and the result names the folder.

## What was and was not tested

- Run here on Linux: the full test suite; the new rules each shown to fail on the problem they guard against (a routine `full-upgrade`, a preset that empties the Trash for good, a `readOnly` command that changes something); the Mac snapshot-thinning script under sh, dash and bash with a stand-in `tmutil` (no snapshots, one, several out of order, a failed delete); the apt removal check against real `apt-get -s` simulations (a package other packages need is refused). The previous round also drove the real app through its screens (a risky command opens its question and does not run; an unconfirmed call is refused by the main process; a read-only command still runs on one click; the recipe preview shows warnings; tool removal says whose copy it is).
- Run by CI on real Windows: every PowerShell script parsed, the safety rules, the temp cleanup against real files, the permission grant with its saved ACLs and its undo, winget's "not installed" code.
- Run by CI on real macOS: shell scripts parsed (including the new snapshot-thinning script), the safety rules.
- Hijacked settings, drive encryption and the new build check: engine judgements, every fix and undo command (shell syntax, quoting, safety allowlist), and the hosts, launcher and SSH-key fixes and undos on real files run by `npm test`. CI plants settings on its real machines and runs fix and undo through the engine: the hosts file (Windows, Mac, Ubuntu and seven distributions), a Linux launcher, and on Windows a per-user proxy, a program redirect (REG_SZ and REG_EXPAND_SZ), the hosts folder (DataBasePath set as REG_SZ, put back as REG_EXPAND_SZ), a registry fix that fails half-way and must roll back, a Defender exclusion, a browser shortcut and DNS servers (including an undo refused after the servers were set again); on the Mac a network-service proxy and DNS servers. The GNOME, KDE, NetworkManager and Mac DNS fix and undo scripts run in `npm test` against stand-in `gsettings`, `kreadconfig6`/`kwriteconfig6`, `nmcli` and `networksetup` programs: refused when changed after the scan, refused when changed again after the fix, and put back exactly otherwise. Not tested on real hardware: a real BitLocker drive (show, save, pause, resume, add a key), FileVault turned on, WinHTTP, Winlogon and machine-wide proxy fixes, NetworkManager, GNOME and KDE proxy and DNS fixes, and the new build check on real desktops with discrete graphics.
- Check-in jobs, Before and after and Check a copy: the comparisons, wording, report and every edge case (odd names, links, huge and partly listed folders, locked folders and files, a pulled drive, same size with different contents, "(restored)" copies, a real MendKit backup checked and then damaged) run by `npm test`, and by the Windows and Mac CI jobs on their own file systems. CI also reads each real machine (programs, accounts, security settings, the things a technician forgets), snapshots a planted folder with a path over 260 characters, changes it and compares, and checks a real backup made on that system. Not tested on real hardware: a computer with several user accounts and a very large number of files, a real USB drive unplugged part-way, printing and saving the report from the screen.
- **Not tested on real hardware:** the Windows and macOS screens themselves (confirmation boxes, the Update everything question, the restore point gate before app updates), moving a real iPhone backup to the Recycle Bin or Trash, the whole-drive erase guards with real drives on macOS (APFS mapping is tested against sample `diskutil` output only) and the Windows "holds" labels, the weekly backup drive being left out of the erase list, the macOS and Linux permission undo on a real old drive, `tmutil deletelocalsnapshots` on a real Mac, `apt-get upgrade --with-new-pkgs` holding back a real update, the dnf and zypper removal check (it uses `rpm --whatrequires`, as the remote access removal already does), and the app-update reinstall path against a real update that removes an app.
