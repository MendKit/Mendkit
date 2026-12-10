# Hands-on test checklist

Automated tests cover the logic and run real commands on Windows, Mac and seven Linux distributions, but some
things need a real computer and a person. Tick these on a bench machine before each release.

## Every system
- [ ] Install from the website's download, open it, and check the version in the bottom-left corner.
- [ ] Dashboard: cards fill in, drive health appears, "Health over time" shows after the first day.
- [ ] Fix my computer: runs to the end; results screen reads sensibly; report saved under Reports.
- [ ] Check-in: fill the form, Check in and measure speed, Measure after, Print (sheet has both scores, no branding).
- [ ] Browser cleanup: with Chrome or Edge closed, remove a test extension and a notification site; open the
      browser and confirm both are gone; Undo Center puts the settings back.
- [ ] Recover deleted files: on a USB stick, delete a photo, search the stick saving to another drive, and open
      the recovered photo.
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
- [ ] Names: on a Mac, back up a file named "Invoice 1:2.pdf" to an exFAT USB stick and restore it on Windows.
      It arrives as "Invoice 1：2.pdf" and the summary lists it under "Saved under another name".
- [ ] Self-update: install the previous version, open it, and confirm it offers and installs the new one.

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

## Mac
- [ ] Both disk images: Apple silicon and Intel. Each opens without "damaged" (ad-hoc signed) and, once signing
      is set up, without any Gatekeeper warning.
- [ ] Permissions screen after install: Full Disk Access and the others turn green after granting.
- [ ] Phone photos: Open Image Capture works; iPhone backups list after Full Disk Access.
- [ ] Standard service: afterwards `tmutil listlocalsnapshotdates /` still lists the snapshot MendKit saved at
      the start (Thin local snapshots keeps the newest).

## Linux (Ubuntu or Mint at least)
- [ ] .deb installs and updates; AppImage runs.
- [ ] Linux tools: driver check, startup items, Timeshift count.
- [ ] Updates, System updates, Install updates on an Ubuntu or Mint machine with a held-back update: nothing is
      removed, and the result names what was held back.
- [ ] Recover deleted files asks for the password and hands the results back to the user's account.
- [ ] Free up space on a machine with three or more kernels: Old kernels names the ones it will remove and keep;
      afterwards the running kernel and the spare are still in the start-up menu, and no other package went.
