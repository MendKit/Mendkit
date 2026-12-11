# Hands-on test checklist

Automated tests cover the logic and run real commands on Windows, Mac and seven Linux distributions, but some
things need a real computer and a person. Tick these on a bench machine before each release.

## Every system
- [ ] Install from the website's download, open it, and check the version in the bottom-left corner.
- [ ] Dashboard: cards fill in, drive health appears, "Health over time" shows after the first day.
- [ ] Fix my computer: runs to the end; results screen reads sensibly; report saved under Reports.
- [ ] Check-in: fill the form, Check in and measure speed, Measure after, Print (sheet has both scores, no branding).
- [ ] Job: on a computer with at least two accounts and a large Documents folder, Take the snapshot. Delete one
      file, move one to another folder, create an account and turn the firewall off. Run the hand-back checks:
      the deleted file and the new account are listed as problems, the moved file as moved, the firewall as a
      problem. Undo the changes and run again until only OK and Note lines are left.
- [ ] Job report: write "password: 1234" in a note: a red warning names the box and Save the report asks first.
      Remove it, Save the report (PDF) to a name that is already there: refused, nothing replaced. Save to a new
      name and Print: shop heading, notes, speed before and after, checks and ticks are there; no technician
      instructions in the checks; nothing from inside the customer's files.
- [ ] Before and after (simple mode): Undo Center, Take a snapshot, delete a test file, Compare with now; the
      file is listed. Delete the snapshot asks first.
- [ ] Check a copy: back up Documents to a USB stick, then check Documents against files/documents on the
      stick: every file is in the copy. Edit one copy keeping its size, delete another: both are found. Run it
      again with contents ticked and pull the USB stick out part-way: it stops and says the drive stopped
      answering, and lists nothing as missing.
- [ ] Browser cleanup: with Chrome or Edge closed, remove a test extension and a notification site; open the
      browser and confirm both are gone; Undo Center puts the settings back.
- [ ] Recover deleted files: on a USB stick, delete a photo, search the stick saving to another drive, and open
      the recovered photo. Choose a folder on the same stick (and, on a drive with two partitions, on the other
      partition): both are refused. The results screen and the customer report give the count.
- [ ] Recover deleted files on Windows with Windows File Recovery: Install Windows File Recovery, delete a
      document on a second NTFS drive, search it (regular mode): it comes back with its name and folder. Format a
      card as exFAT and search it with "formatted" ticked (extensive mode).
- [ ] Failing drive (a drive known to have pending sectors, or a test drive): the Dashboard names it; Fix my
      computer, Backup image and Erase free space stop with "This drive is failing"; Carry on anyway asks again.
- [ ] Image a failing drive (Linux or the Rescue USB): image a small USB stick to a folder on another drive,
      Cancel part-way, run Pass 1 again (it resumes), then Pass 2; the readout matches ddrescue's own summary.
      Open the image read-only and copy a file out with Copy from an old drive. Choose a folder on the stick being
      imaged: refused. Onto a replacement drive: the Technician or Rescue USB MendKit runs from, and a drive with a
      mounted Windows or home folder, are refused; at the password prompt, unplug the replacement drive and plug in
      another (or the same model with another serial): the script stops with "Nothing was written".
- [ ] SSD upgrade: with an SSD in a USB enclosure, Check both drives on a computer with an HDD: the plan names
      both drives with serials; with a smaller SSD it says fresh install. After a Rescuezilla clone, Check the
      new drive: started from the new drive, TRIM on, aligned, recovery environment on.
- [ ] Rescue USB: build it on Windows and on Linux onto a Ventoy stick; start a computer from it with Secure Boot
      off; SystemRescue's desktop and MendKit start by themselves after the countdown. Open the internal drive
      read-only and confirm a file cannot be created; Test the drives; Test the memory; Copy from an old drive;
      Read the Windows details. Unlock a BitLocker test drive with its recovery key. If the automatic start does
      not happen, type startx, then mendkit-rescue, and note which step failed (/tmp/mendkit-rescue.log).
      With an older Ventoy (no VentoyPart), start it with a Linux drive (ext4) in a USB dock that was unplugged
      while in use: the dock's drive is not changed (its journal is still there to replay: `dumpe2fs -h` shows
      needs_recovery afterwards).
- [ ] Windows install USB, dedicated stick (Windows, then a Mac or Linux with wimlib): a Windows 11 ISO with
      install.wim over 4 GB, a local account with the password chosen at first sign-in, UK region, a setup profile
      and storage drivers from a driver backup. Pick the stick, type ERASE, make it. Install on a test computer:
      Setup asks only for the drive; no privacy pages; the account is made; the first sign-in asks for a new
      password; MendKit opens with the profile and a countdown; the drivers are installed.
- [ ] Windows install USB on the Ventoy stick: the same, plus the Windows 11 bypass on a computer without TPM 2.0
      (Setup does not stop at "This PC can't run Windows 11"). Unplug and replug another stick between listing
      and erasing: the erase is refused. Dedicated stick on Linux and a Mac with two sticks of the same model and
      size: swap them while the ISO is being opened (STEP 2): the script refuses before erasing.
- [ ] Phone photos: plug in an iPhone and an Android phone (unlocked, trusted / File transfer), copy, run again
      and confirm nothing is copied twice.
- [ ] Migrate, old drive: plug in a drive from another computer, choose its Users folder, and confirm closed
      folders wait for "Give this account permission to read them" (Windows: restart as administrator when
      asked; Mac: password prompt). Afterwards, Undo Center lists the permission and Take back removes it.
- [ ] Safety (see docs/SAFETY.md): in Technician mode, Repair, click Run on a command tagged "changes settings".
      A question opens under it and nothing runs until Yes. On Windows the run starts with a restore point.
- [ ] Safety: Tools, click Remove on a tool that was already installed. The question says MendKit did not
      install it. Cancel leaves it installed.
- [ ] Safety: Free up space with a device backup ticked moves it to the Recycle Bin or Trash; with the Recycle
      Bin or Trash ticked, a question comes first.
- [ ] Safety: Secure erase with a portable MendKit running from a USB stick: that stick is not in the
      "Erase a whole drive" list. A second USB stick is, and erasing it needs ERASE typed.
- [ ] Safety: restore a backup into a folder that already has a different file of the same name, twice. Both
      the original and the first "(restored)" copy are still there, unchanged.
- [ ] Safety: Updates, Update everything lists the apps and asks first; Cancel changes nothing. On Windows as
      administrator the run starts with a restore point, and every app that was there before is still there.
- [ ] Safety: put a folder called "ventoy" (not made by MendKit) in the offline installer folder and save Ventoy
      for offline use. The save fails with a plain message and the folder is untouched.
- [ ] Safety: with the weekly backup set to a USB drive, that drive is not in the "Erase a whole drive" list.
- [ ] Migrate, network: pair two computers with the code and send a folder both ways.
- [ ] Migrate, pre-move report: on the old computer, Send shows sizes, a time, what stays behind and before/after
      lists. Untick Videos: the size and time drop. Save customer copy (PDF): shop heading, no paths in Simple
      mode, paths in Technician mode, no passwords. After the move, Compare with the plan matches each item.
- [ ] Migrate, Wi-Fi: send from a laptop with a WPA2 network, a hidden network and an open one; on the new
      computer, Apply settings adds all three and they connect without typing a password. A work (802.1X) network
      is listed under To do. Undo Center, Put back removes one. Back up to a drive without the Wi-Fi tick: the
      backup's settings.json has no password; with the tick, the warning shows in the results.
- [ ] Migrate, Wi-Fi on a Mac: with "Ask for the Wi-Fi passwords" ticked, macOS asks once per network; the new
      computer joins them. Without it, only the names arrive.
- [ ] Migrate, printers: Windows to Windows as administrator with a network printer whose driver is not on the
      new computer: it arrives with its driver (PrintBrm) and prints a test page. Without administrator rights it
      is listed with its driver name. Windows to Linux or Mac: the network printer is added driverless and prints.
- [ ] Migrate, Outlook: classic Outlook with a POP account and a .pst, Outlook left open: the report says to close
      it. After the move the .pst opens from Documents, Outlook Files; signatures show in classic Outlook. On a
      computer with only the new Outlook, the signature line explains copying them by hand.
- [ ] Migrate, mapped drive Z: to a NAS: on the new Windows computer it appears after signing out and in, asks for
      the password, and Undo Center removes it.
- [ ] Migrate, certificates: with "Also bring the private keys" and a password, a test certificate arrives with
      its key; a wrong password is refused.
- [ ] Migrate, game saves: a Minecraft world and a Steam game's save arrive and load in the game.
- [ ] Migrate, old drive: a pulled Windows drive's printers, Wi-Fi names, Z: drive and Outlook account appear in
      the report; the drive's NTUSER.DAT is unchanged afterwards (same date and size). With two people on the
      drive copied into one account, each has a "From <name>" folder.
- [ ] Migrate, BitLocker: a locked BitLocker drive on Windows: MendKit explains the recovery key; after unlocking,
      the copy works. On Linux, the Files app unlocks it with the key.
- [ ] Migrate, accounts: receive into an account with another name; Firefox's download folder setting points
      to the new account's Downloads.
- [ ] Migrate, top up: after a move, change one file on the old computer, change another on both, delete a third
      on the new one, add a new one. Top up: the first is updated, the second arrives as "(migrated)" beside the
      customer's, the third stays deleted, the fourth arrives; the results list each.
- [ ] Migrate, direct cable: two laptops joined by an Ethernet cable (no router): Send lists the new computer as
      "direct cable" and the speed is above 80 MB/s. Repeat with a Thunderbolt or USB4 cable between two Macs or
      two Windows computers.
- [ ] Migrate, older peer: send from this version to MendKit 0.20, and from 0.20 to this version: both finish,
      and the results say the settings stayed behind.
- [ ] Names: on a Mac, back up a file named "Invoice 1:2.pdf" to an exFAT USB stick and restore it on Windows.
      It arrives as "Invoice 1：2.pdf" and the summary lists it under "Saved under another name".
- [ ] Self-update: install the previous version, open it, and confirm it offers and installs the new one.
- [ ] Programs: on an old computer with Office, VLC, Notepad++, FileZilla (with a saved site password) and an
      antivirus, start Send: the report's Programs section gives each program a verdict and a reason; the antivirus
      is "By hand" with before and after steps; runtimes are one "Left behind" line. Untick one program: it is not
      offered on the new computer. Send, then in Migrate, Programs install and click Restore ticked settings:
      VLC and Notepad++ open with their settings, FileZilla has its sites without the password. Undo Center, Put
      back: the new computer's own settings return. Run it with the program open: it asks to close it first.
- [ ] Programs between systems: send from Windows to a Mac and to Linux: replacements are offered (LibreOffice for
      Office), installed when ticked, and GIMP or KeePassXC settings arrive in the right folder.
- [ ] Programs from an old drive (Windows, as administrator): plug in a dead Windows PC's drive, Copy from an old
      drive: the Programs section lists its programs from its registry, and PuTTY sessions or Notepad++ settings
      arrive and restore in Migrate, Programs. The old drive's files are unchanged (compare modified dates).
- [ ] Licences: Show Office product keys shows a key (or the last five characters) only after the click, Hide the
      keys clears it, and nothing of the key is in the log, the report or the job history.
- [ ] Programs, signed-in programs: OBS signed in to Twitch with a WebSocket password, Kodi with a web interface
      password and an SMB source with a user name and password, PrusaSlicer with a PrusaLink printer and API key.
      After the move and restore, each opens with its scenes, sources and printers, and asks to sign in or for
      the key and passwords again; none of them is in MendKit's outgoing folder on the old computer.
- [ ] MendKit from a USB stick (portable) on two customers' computers in turn: on the second, the Undo Center
      shows no settings or programs from the first, Top up does not list the first customer's old computer, and
      Programs shows no program list from the first.
- [ ] Migrate into a user folder that lives on an SD card or USB drive formatted exFAT or FAT32 (no hard links
      there, as on small eMMC laptops): files arrive, and a file of the same name already there is kept with the
      arriving one saved beside it.
- [ ] Virus removal (agent/security-tools): start a job with every step; skip one with a reason; run the rest in
      order (a later step is refused before the earlier ones). The summary is in Reports, in the open check-in's
      job report and in the customer report, with found, removed or quarantined, left and why, and the skipped
      step with its reason.
- [ ] Uninstall a program completely: remove a small program that leaves settings behind (Notepad++ or VLC on
      Windows, an app with Library folders on a Mac, a package with ~/.config files on Linux). Its uninstaller
      runs; Scan for leftovers ticks only its own folders and keys; anything shared with another program by the
      same maker is unticked. Move them to the quarantine, then Undo Center, Put back: everything returns.
- [ ] Sign-in help (Windows and Linux): Reset is refused before the owner's confirmation is recorded and for the
      signed-in account. Record it, reset a test account's password, sign in to it with the new one. Nothing of
      the password is in the log, the report or the job record. Add a safety-net administrator and remove it from
      the Undo Center.
- [ ] Network tools on a home network with a printer and a phone: Find devices lists the router, the printer
      with its maker and the phone as a private address. Check Wi-Fi channels gives a suggestion. Test DNS speed,
      Switch this connection to another service, browse, then Undo Center, Put back: the old DNS is back. The
      port check refuses an address outside the network (8.8.8.8).

- [ ] Burn-in (Hardware Tests): on a desktop with a graphics card, run "All together" for 15 minutes with the
      write test on a second drive. The live view shows temperatures, processor speed, graphics frame time,
      memory and drive progress; the graphics window shows the moving picture. The result passes; the
      certificate (PDF and print) has the shop heading, model, serial, parts and results. The test file is gone.
- [ ] Burn-in auto-stop: set the processor limit to 60 °C and run the processor only: it stops by itself within a
      few seconds of passing 60 °C and the certificate says FAILED with the reading. Pull a laptop's charger
      during a run below the battery limit: it stops and says why (on Windows also once Windows calls the battery
      Low). Close LibreHardwareMonitor during a run (Windows), or stop powermetrics (Mac): it stops within about a
      minute, NOT FINISHED, saying the temperature could no longer be read. Choose a drive that reports it is
      failing for the drive test: the Image first / Carry on anyway choice comes before anything starts.
- [ ] Portable MendKit on two computers: make a burn-in certificate and a shop job on computer A, then on computer
      B: B's certificate, job and job report show B's model and serial, never A's.
- [ ] Burn-in cut short: start a 1-hour burn-in and switch the computer off at the wall. After it starts again,
      Reports lists the burn-in as failed ("restarted"), and no "MendKit burn-in test" folder is left.
- [ ] Memory test: Windows, Schedule Windows Memory Diagnostic, Restart now: after the restart the Dashboard shows
      the result once, and Hardware Tests, Memory test keeps it. Linux: Install memtester, run it, type the
      password: the result is plain. Mac: the steps match the Mac (Apple silicon or Intel).
- [ ] Job queue (Technician): two computers set to the same shared folder (a Windows share or NAS, and once a
      OneDrive or Dropbox folder). New job on one, it appears on the other after Reload. Print the intake form
      (shop heading, consents, a password line to write on, no field to type one) and the label on a label
      printer. Scan the label with the laptop camera: the job opens. Type the number: the job opens.
- [ ] Job queue at the same moment: both computers open the same job; one changes the phone number, the other
      adds a note and also changes the phone number. The second save shows both phone numbers to choose from and
      keeps the note. Start the timer on one and stop it on the other. Export (CSV) opens in a spreadsheet.
- [ ] Job queue on a customer's computer: Start work on this computer, take the snapshot, run the hand-back checks,
      Send the results to this job, Save the job report. The job on the bench computer shows the computer's
      model and serial, the snapshot and hand-back lines. Disconnect from the job queue on the check-in screen.
- [ ] Health check-in: on a customer's computer with MendKit installed, Technician contact filled in, turn it on
      at hand-back (the tick box and the question). The Dashboard shows it. Unplug the backup drive for over two
      weeks (or fill the drive past 90%) and run Light maintenance from the command line with --run=light-maintenance
      --unattended: the notification names the problem and the shop; Email opens a draft to the shop in the mail
      program and sends nothing. Turn off on the Dashboard needs no Technician mode.

- [ ] Technician USB with two customers' computers: run MendKit from the stick on computer A, Start work on a job,
      run a short burn-in. Move the stick to computer B: the Job queue shows A's job as linked to another computer
      (not "this computer"), Hardware Tests shows no "Last burn-in" until one runs on B, and B's check-in job
      screens do not show A's shop job. Back on A, everything shows as before.

## Windows
- [ ] Installer on Windows 11 x64 and on a Windows on ARM laptop (Surface or Snapdragon) if one is available.
- [ ] Windows 11 upgrade on a Windows 10 computer: readiness lines are right; on an unsupported one the choices
      appear; "Ask Windows to check" finishes.
- [ ] Startup items: turn one off and on again; Free up space: clean the safe categories.
- [ ] Security checkup and "Secure this computer".
- [ ] On a Windows in another language (German or French) with Wi-Fi: Network check gives the signal as a
      percentage, Reach the router reports lost messages when the router is unplugged part-way, and System
      file check ends with "All Windows system files are intact" rather than "result could not be read".
- [ ] Remote access audit: remove a test copy of a program whose uninstaller opens a window, leave the window
      unanswered: after 15 minutes the step says the uninstaller is waiting, and the window is still open.
- [ ] Copy a program across (Technician, as administrator): a small portable program with a Start menu shortcut
      and a startup entry. It arrives, its startup entry is off, the test start passes, and the shortcut opens it.
      Undo Center, Remove: its folder, keys, shortcut and entry are gone; a file saved in its folder afterwards is
      kept and listed. A program with a service (Chrome, an antivirus) is refused with the reason.
- [ ] Learn mode (Technician, as administrator): record Notepad++ changing a setting: %APPDATA%\Notepad++ is
      listed as written and named. Save as my rule, Export, Import on another computer. Cancel during a recording,
      and close MendKit from Task Manager during another: `logman query -ets` no longer lists MendKit-Learn within
      a minute, and the learn-traces folder in MendKit's data folder is empty.

- [ ] Virus removal on Windows: with Defender on, the full scan, then Restart into the offline scan; after
      Windows starts again, Read the offline scan result. Malwarebytes and AdwCleaner install when missing,
      AdwCleaner's findings are listed and quarantined, Read Malwarebytes' report reads a real report, and ESET
      Online Scanner opens (signed by ESET) and its results can be recorded.
- [ ] Uninstall a program installed for one account only, from a standard account: it runs without
      administrator rights. A Windows Installer program shows its own removal window.
- [ ] Sign-in help on Windows: Make a password reset disk opens Windows' wizard; the Microsoft account recovery
      page opens.
## Mac
- [ ] Both disk images: Apple silicon and Intel. Each opens without "damaged" (ad-hoc signed) and, once signing
      is set up, without any Gatekeeper warning.
- [ ] Permissions screen after install: Full Disk Access and the others turn green after granting.
- [ ] Phone photos: Open Image Capture works; iPhone backups list after Full Disk Access.
- [ ] Standard service: afterwards `tmutil listlocalsnapshotdates /` still lists the snapshot MendKit saved at
      the start (Thin local snapshots keeps the newest).
- [ ] Learn mode on a Mac: record a program changing a preference; its plist in ~/Library/Preferences is listed
      and named. Programs lists apps from /Applications with Homebrew casks where one exists.

- [ ] Virus removal on a Mac: XProtect and Gatekeeper are read; ClamAV installs with Homebrew, downloads its
      definitions and scans; a launch agent planted in ~/Library/LaunchAgents is listed as suspicious.
- [ ] Uninstall an app with its own uninstaller and one without: the second goes to the Trash; its Library
      folders are found by bundle id and Put back returns them.
- [ ] Sign-in help on a Mac: Open Users & Groups opens; the keychain warning is shown; iforgot.apple.com opens.
## Linux (Ubuntu or Mint at least)
- [ ] .deb installs and updates; AppImage runs.
- [ ] Linux tools: driver check, startup items, Timeshift count.
- [ ] Updates, System updates, Install updates on an Ubuntu or Mint machine with a held-back update: nothing is
      removed, and the result names what was held back.
- [ ] Recover deleted files asks for the password and hands the results back to the user's account.
- [ ] Free up space on a machine with three or more kernels: Old kernels names the ones it will remove and keep;
      afterwards the running kernel and the spare are still in the start-up menu, and no other package went.
- [ ] Learn mode with strace installed: record a program changing a setting; its ~/.config folder is listed. Without
      strace, or for a Flatpak, the changed files are listed instead.
- [ ] Learn mode with strace: Cancel, then check `pgrep strace` finds nothing while the program keeps running.
- [ ] Virus removal on Linux: ClamAV and rkhunter install when missing and run; rkhunter's warnings are listed
      with advice.
- [ ] Uninstall a Flatpak and a Snap: each is removed; the Flatpak's folder in ~/.var/app is offered as a
      leftover; the Snap's result says snapd keeps a snapshot of its data for 31 days.
