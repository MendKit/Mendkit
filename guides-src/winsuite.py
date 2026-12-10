from lib import *
# Guides for the Windows repair suite: the repair toolbox, removing preinstalled apps, system information, the
# tweak presets, and the Windows repairs that are done by hand (temporary profile, start-up repair with bootrec,
# Outlook profiles and mailbox files, files that open in the wrong program).
MK='Using MendKit'
WIN='Windows'
W='Windows 10 and 11'
ALL='Windows, macOS, Linux'

GUIDES=[
G('mk-toolbox',MK,'Repair toolbox','Ticking the Windows repairs you want (system files, Windows Update, Start menu and Store, network, devices, Office) and running them in one go, in a safe order, with a restore point first.',[
 sec('When to use it',[
  'You know which repairs you want, or a computer has several problems at once, and you would rather tick them than run them one by one.',
  'For a single problem, the Dashboard\'s problem list is quicker: it runs the right repairs with checks before and after.']),
 sec('Run repairs',[
  S('On Windows, click Restart as administrator on the Dashboard first.',see='Almost every repair needs administrator rights. Without them, those steps are skipped and the results say so.'),
  S('Tick Technician mode, open Repair, and click Open beside Repair toolbox at the top of Windows tools.',see='The repairs in groups, in the order they run: clean up, system files and the drive, Windows parts, Windows Update, Start menu and apps, security, devices and drivers, Office, and network last.'),
  S('Tick the repairs to run, or click Tick the usual set.',tip='The usual set is the temporary files clean-up, the system file repair (DISM and System File Checker), the WMI check, the clock, a Defender update and the DNS flush. Only the clean-up deletes anything (old temporary files), so MendKit asks once before it starts.',see='Under the list, how many are ticked and roughly how long they take. Repairs that change settings or delete something are tagged, and their warning is shown under their name.'),
  S('Click Run the ticked repairs.',see='If any ticked repair changes something, a question opens first with each warning and how to undo it. Click Yes, run them. MendKit saves a restore point, then runs the repairs one after another. The panel at the bottom shows each step.'),
  S('When it finishes, read the results and restart if any step asks for it.')],'steps'),
 sec('If the restore point cannot be saved',[
  'System Restore may be off, or Windows saved one less than a day ago and refuses another. Nothing runs, and the results say why.',
  S('Turn System Restore on (Start, type "Create a restore point", choose the system drive, Configure, Turn on system protection), then run again.',tip='Only if you have a backup: tick "Carry on without a restore point if one cannot be saved" and run again.')],'steps'),
 sec('What runs where',[
  'Network repairs run last, because the connection drops for a few seconds. Winsock and TCP/IP resets need a restart to finish.',
  'Schedule a full disk check runs at the next restart and can take an hour on a large hard drive. Leave the computer on.',
  'On a Mac and on Linux the toolbox lists that system\'s repairs (disk checks, caches, package repairs, devices, network) and saves a snapshot first where one can be made.'])],
 systems=ALL, time='5 minutes, plus the repairs', level='Needs care', screen='repair', related=['win-which-repair','mk-repair','mk-undo','basics-windows-recovery']),

G('mk-debloat',MK,'Remove preinstalled apps','Removing the games, news, trial and advertising apps that came with Windows or the computer maker, and installing any of them again later.',[
 sec('What it offers',[
  'Only apps on MendKit\'s own list of preinstalled extras are offered: Candy Crush and other games Windows adds, News, Money, Tips, Mixed Reality, 3D apps, trial apps and similar.',
  'Never offered, whatever happens: the Microsoft Store, App Installer (winget), Edge, Windows Security, the runtimes other apps need, Photos, Paint, Notepad, the Snipping Tool, Terminal, and anything Windows marks as part of the system.',
  'Apps that are usually not wanted are ticked for you. Apps some people use (Weather, Solitaire, Phone Link, Outlook, Teams, streaming and social media apps) are listed under Optional and left unticked.']),
 sec('Remove apps',[
  S('Tick Technician mode, open Repair, and click Open beside Remove preinstalled apps under Windows tools. Click Find apps.',see='Two lists: Usually not wanted (ticked) and Optional. Under each name, the package name and whether it is installed for this account or set to install for new accounts.'),
  S('Ask the customer about anything under Optional before ticking it.',warn='An app\'s own data goes with it, such as game progress that is not saved online.'),
  S('Tick "Also stop them installing for accounts made from now on" if MendKit runs as administrator and the computer will get more accounts.',tip='Without it, a new account on this computer gets the apps again.'),
  S('Click Remove selected, read the question and click Yes, remove them.',see='The results list each app. "Was not installed for this account" means it was only set up for new accounts.')],'steps'),
 sec('Put an app back',[
  S('Open Undo Center. Under "Apps MendKit removed", click Install again beside the app.',see='MendKit installs the current version from the Microsoft Store. The app starts fresh.'),
  S('For apps without a Store link, click Open in the Store, search for the app and click Get.'),
  'A few old apps (Paint 3D, 3D Viewer, Skype, Cortana, Maps) are no longer offered by Microsoft. They are tagged "cannot be installed again" and the question before removing says so.'],'steps'),
 sec('Notes',[
  'Apps signed in with a Microsoft account stay on the account: the Store\'s Library lists them.',
  'Computer maker apps outside the Store (Dell, HP, Lenovo, McAfee and Norton trials) are ordinary programs. Remove them with Settings, Apps, or Bulk Crap Uninstaller on the Tools screen.'])],
 systems=W, time='5 minutes', level='Easy', screen='repair', related=['mk-undo','bcu','mk-tweaks']),

G('mk-sysinfo',MK,'System information: licence, Wi-Fi passwords and software list','Writing down what a reinstall would lose: the Windows licence and product key, saved Wi-Fi passwords, the installed programs, the hardware and the drivers.',[
 sec('Before a reinstall or a new computer',[
  S('Tick Technician mode, open Repair, and click Open beside System information.',see='The Windows licence, saved Wi-Fi networks, the installed software count, a driver backup button and the hardware details. Nothing is changed.'),
  S('Check the Windows licence.',see='Activated, the licence type, the last five characters of the key, and whether a key is stored in the firmware.',tip='"Key in the firmware: Yes" means Windows activates by itself after a reinstall of the same edition (Home or Pro). Nothing needs writing down.'),
  S('If there is no firmware key and the licence is Retail, click Show product key and write it on the job sheet.',see='The key appears on screen only. Copy puts it on the clipboard. A note says when the installed key is a generic one that is the same on every computer: then Windows uses a digital licence tied to the hardware or the Microsoft account instead.',warn='Treat the key like a password. Click Hide when you are done.'),
  S('Click Show password beside each Wi-Fi network the customer needs, and write the ones they do not know on the job sheet.',tip='On a Mac, macOS asks for the Mac\'s own password first. On Windows, click Restart as administrator if Windows does not hand the password over.'),
  S('Click Save as a spreadsheet under Installed software and save it on a USB stick.',see='A file that opens in Excel, LibreOffice or Numbers, with each program\'s name, version, publisher and install date. Use it after the reinstall to check nothing is missing.'),
  S('On Windows, click Back up the drivers.',see='Every driver that did not come with Windows is copied to the "MendKit Driver Backup" folder in Public Documents. After the reinstall, run Put back backed-up drivers in the repair toolbox.'),
  S('Click Save as a text file at the top to keep the hardware details and the licence summary with the job.')],'steps'),
 sec('Privacy',[
  'Passwords and the product key are shown only when you click, and only on this screen. MendKit never writes them to its logs, reports or job history.',
  'The software list and the text file hold no passwords or keys (only the last five characters of the Windows key).'])],
 systems=ALL, time='5 minutes', level='Easy', screen='repair', related=['mk-reinstall','basics-version','mk-drive-backup']),

G('win-tweak-presets',MK,'Tweak presets for Windows','What each Windows tweak preset ticks, so you can choose one for a customer and explain it.',[
 sec('How presets work',[
  'A preset only ticks boxes on the Tweaks screen. Nothing changes until you click Apply, and you can untick anything first.',
  'Every tweak can be put back: untick it and click Apply, or use Undo all MendKit tweaks. MendKit keeps the exact value that was there before.']),
 sec('The presets',[
  'Standard: the minimum diagnostic data, no advertising ID or tailored experiences, no activity history, no web results in Start search, no suggested apps installed, file extensions shown, search highlights off, and no automatic restart while someone is signed in.',
  'Minimal: the four privacy settings only.',
  'Privacy: no ads or suggestions: Standard\'s privacy settings plus Copilot and Recall off, no lock screen ads, Start, Settings or tips suggestions, no welcome screen after updates or "Let\'s finish setting up" nag, no feedback requests, no typing and speech samples, no cloud search, and the telemetry service off.',
  'Shop standard (new computer): what a repair shop sets on a new or freshly installed computer: the ads and nags off, file extensions on, End task on the taskbar menu, Fast Startup off (so a restart and a shutdown both reset Windows properly), blocking of potentially unwanted apps, a notice when an update needs a restart, AutoPlay off and Remote Assistance invitations off.',
  'Gaming: Game Mode on, Game Bar background recording off, mouse acceleration off, no Sticky Keys prompt, the High performance power plan and no startup app delay.']),
 sec('Choosing one',[
  'For most customers, Shop standard. Add Privacy if they ask for fewer ads and less data sent to Microsoft.',
  S('Avoid Privacy on work or school computers.',warn='Their IT department may rely on diagnostic data, and some settings are locked by policy. Locked settings simply do not change.'),
  'Gaming suits desktops. On a laptop the High performance plan shortens battery life: untick it.'])],
 systems=W, time='5 minutes', level='Easy', screen='tweaks', related=['mk-tweaks','mk-undo','mk-setup']),

G('win-which-repair',WIN,'Windows repairs: which one fixes what','Matching common Windows problems to the repair that fixes them, from the quick ones to the ones that change more.',[
 sec('Start menu, search and apps',[
  'Start or search does nothing when clicked: Restart Start, search and the taskbar. If that does not hold, Repair the Start menu and Settings.',
  'Search finds nothing or misses files: Rebuild the search index. Search is slow for an hour while it rebuilds.',
  'Store apps (Calculator, Photos, Store) will not open or close straight away: Clear the Microsoft Store cache, then Repair the Microsoft Store. As a last step, Re-register all built-in apps.',
  'Windows Security shows a blank page or will not open: Repair the Windows Security app.',
  'Icons are blank or wrong, or thumbnails do not show: Rebuild the icon and thumbnail caches. The desktop disappears for a few seconds.',
  'Text looks garbled or a font is missing: Rebuild the font cache, then restart.']),
 sec('Windows itself',[
  'Many odd problems at once, or updates fail with an error code: System files (DISM RestoreHealth, then System File Checker). Then Reset Windows Update if updates still fail.',
  'Programs say "WMI" or "management" errors, or tools show no hardware details: Check the WMI repository, then Repair the WMI repository if it is not consistent.',
  'A program says a file such as MSVCP140.dll or VCRUNTIME140.dll is missing: Install or repair the Visual C++ runtimes.',
  'An old program asks for .NET Framework 3.5: Turn on .NET Framework 3.5.',
  'The clock is wrong, or websites show certificate errors: Set the clock from the internet.',
  'The drive reports errors, or files will not open: Disk check (read-only) first. If it finds problems, Schedule a full disk check at the next restart.']),
 sec('Network',[
  'One website does not load: Flush DNS cache.',
  'No internet after the router was changed: Renew the network address.',
  'No internet at all after malware, a VPN or a proxy: Reset Winsock and Reset TCP/IP, then restart.',
  'Programs cannot connect although browsing works, or after firewall software was removed: Reset Windows Firewall. The old rules are saved and can be imported back.']),
 sec('Devices and Office',[
  'Screen black, flickering or frozen after waking: Restart the graphics driver. The screen goes black for a moment.',
  'Drivers missing after a reinstall: Put back backed-up drivers (made with Back up installed drivers or System information).',
  'Office programs crash or will not open: Repair Microsoft Office (quick repair, no internet needed).',
  'OneDrive will not sync: Reset OneDrive. Files are not deleted; OneDrive checks them all again.',
  'Teams will not start or shows a white window: Clear the Microsoft Teams cache. Sign in again afterwards.']),
 sec('Where to find them',[
  'Every repair here is in the repair toolbox, and on the Repair screen under single commands. The Dashboard\'s problem list runs the right ones for the common problems, with checks before and after.'])],
 systems=W, time='5 minutes to read', level='Easy', screen='repair', related=['mk-toolbox','mk-repair','win-security','basics-windows-recovery']),

G('win-temp-profile',WIN,'Signed in to a temporary profile','When the desktop is empty and files seem gone after signing in, because Windows could not load the account and made a temporary one.',[
 sec('How to tell',[
  'The desktop is empty or has the default picture, files are missing, and a message may say "You\'ve been signed in with a temporary profile".',
  'In MendKit, Check for a temporary profile (Dashboard problem "The desktop is empty after signing in") says so for certain.',
  'The files are almost always still there, in C:\\Users under the account\'s own folder. Do not save anything new while in the temporary profile: it is deleted at sign-out.']),
 sec('First try',[
  S('Restart the computer (Start, power button, Restart, not Shut down) and sign in again.',see='Often the profile loads the second time, when another program was holding it.'),
  S('Run the system file repair from the repair toolbox, restart and sign in again.'),
  S('Check the drive: Disk check (read-only). A failing drive is a common cause.')],'steps'),
 sec('Fix the profile in the registry',[
  S('Back up the account\'s folder in C:\\Users to a USB drive first.',warn='The next steps edit the registry. A mistake can stop the account signing in at all. Save a restore point first (Create restore point in MendKit).'),
  S('Sign in with another administrator account (or turn on the built-in one in Safe Mode). Press Windows and R, type regedit and press Enter.'),
  S('Open HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList.',see='One key per account, named S-1-5-21-... Click each and look at ProfileImagePath to find the account.'),
  S('If there are two keys for the account, one ending in .bak: rename the one without .bak by adding .old, then remove .bak from the other.',tip='If there is only one key ending in .bak, just remove .bak from its name.'),
  S('In the key now in use, set RefCount to 0 and State to 0 (double-click each value).'),
  S('Restart and sign in to the customer\'s account.',see='The desktop and files are back.')],'steps'),
 sec('If it still fails',[
  'Make a new account, sign in once, then copy the files from the old folder in C:\\Users (Desktop, Documents, Pictures, Downloads and the like). Programs and their settings need setting up again.'])],
 systems=W, time='20 minutes', level='Needs care', screen='dashboard', related=['basics-admin','basics-windows-recovery','basics-backup']),

G('win-boot-repair',WIN,'Windows will not start: Startup Repair and bootrec','Repairing the Windows start-up files from the recovery menu when Startup Repair alone does not help.',[
 sec('Before you start',[
  S('Back up the files first if the drive can be read: start from a Linux live USB or take the drive out and copy them on another computer.',warn='These steps rewrite the start-up records of the drive. On a drive that is failing, every extra write can make recovery harder. Check its health first (CrystalDiskInfo, or smartmontools from a live USB).'),
  S('If the drive is encrypted with BitLocker, have the recovery key ready (see "Drive encryption and recovery key").'),
  'Try Startup Repair first (see "Windows Safe Mode and recovery"). Most start-up problems are fixed there without typing anything.']),
 sec('Open the command prompt',[
  S('Reach the recovery menu: switch on, and when the logo appears hold the power button until it switches off. Do it three times; the fourth start opens the recovery menu.',tip='Or start from a Windows installation USB, choose your language, then Repair your computer.'),
  S('Choose Troubleshoot, Advanced options, Command Prompt.')],'steps'),
 sec('Repair a computer that starts in UEFI mode (most since 2012)',[
  S('Find the drive letters: type diskpart and press Enter, then list vol and press Enter.',ex=['> diskpart','> list vol'],see='Note the letter of the Windows volume (the large NTFS one, often C: or D: here) and the small FAT32 volume of about 100 to 300 MB (the EFI partition).'),
  S('Give the EFI partition a letter: select vol and its number, then assign letter=S, then exit.',ex=['> select vol 3','> assign letter=S','> exit'],warn='Check the number twice. Only the small FAT32 volume is the EFI partition.'),
  S('Rebuild the start-up files, using the Windows letter you noted.',ex='> bcdboot C:\\Windows /s S: /f UEFI',see='"Boot files successfully created." Type exit and choose Continue to start Windows.')],'steps'),
 sec('Repair an older computer that starts in BIOS (legacy) mode',[
  S('Type each line and press Enter after it.',ex=['> bootrec /fixmbr','> bootrec /fixboot','> bootrec /scanos','> bootrec /rebuildbcd'],see='/scanos lists the Windows installations it finds. /rebuildbcd asks "Add installation to boot list?": type Y.',tip='If /fixboot says "Access is denied", run bootsect /nt60 sys and try again.')],'steps'),
 sec('If it still will not start',[
  'Run System File Checker against the offline Windows: sfc /scannow /offbootdir=C:\\ /offwindir=C:\\Windows (with the letter you noted).',
  'Run chkdsk C: /f to repair the file system.',
  'Use System Restore from the same menu, or the Reinstall assistant to reinstall Windows and keep the files.'])],
 systems=W, time='30 minutes', level='Advanced', related=['basics-windows-recovery','basics-boot','mk-encryption','mk-reinstall']),

G('win-outlook',WIN,'Outlook: a new profile and rebuilding the mailbox file','For classic Outlook that will not open, keeps asking for the password, or shows old or missing mail.',[
 sec('First try',[
  S('Run Repair Microsoft Office from the Dashboard problem list or the repair toolbox.',see='The quick repair fixes the program files without the internet. It does not touch mail.'),
  S('Start Outlook in safe mode: hold Ctrl while clicking Outlook, and click Yes.',see='Outlook opens without add-ins. If it works, an add-in is the cause: File, Options, Add-ins, Go, and untick them one at a time.')],'steps'),
 sec('Make a new profile',[
  'A new profile downloads the mail again from the server. For Microsoft 365, Outlook.com, Gmail and other IMAP accounts nothing is lost: the mail lives on the server.',
  S('Close Outlook. Open Control Panel (Start, type Control Panel), switch View by to Large icons, and open Mail (Microsoft Outlook).'),
  S('Click Show Profiles, then Add. Name it with today\'s date and sign in to the email account.'),
  S('Choose "Always use this profile", pick the new one, and click OK. Start Outlook.',see='The mail downloads again. On a large mailbox this takes from minutes to hours.',tip='Keep the old profile until the new one has everything. Then remove it from the same window.'),
  S('Check the calendar, contacts and signatures. Signatures are in %APPDATA%\\Microsoft\\Signatures and carry over.')],'steps'),
 sec('POP accounts and .pst files',[
  S('Mail from a POP account lives only in its .pst file on this computer (usually Documents\\Outlook Files). Copy it to a USB drive before anything else.',warn='Deleting or replacing a .pst file deletes that mail for good if there is no copy.'),
  S('If Outlook says the .pst has errors, run the Inbox Repair Tool, SCANPST.EXE, on a copy of the file.',see='In C:\\Program Files\\Microsoft Office\\root\\Office16. Run it until it finds no errors. Mail it cannot repair goes to a Lost and Found folder.')],'steps'),
 sec('Rebuilding the .ost file',[
  'For Microsoft 365, Exchange and Outlook.com accounts, the .ost file in %LOCALAPPDATA%\\Microsoft\\Outlook is only a copy of the mailbox. A new profile makes a fresh one; the old file can be deleted once the new profile works.',
  'New Outlook (the one with the Try the new Outlook switch) keeps no profile on the computer: sign out and in again, or remove and add the account in its settings.'])],
 systems=W, time='15 minutes, plus the download', level='Needs care', screen='dashboard', related=['mk-toolbox','basics-backup']),

G('win-file-assoc',WIN,'Files open in the wrong program','Setting which program opens each kind of file, and putting back Windows\' own choices after adware or an uninstall changed them.',[
 sec('One kind of file',[
  S('Right-click a file of that kind, choose Open with, then Choose another app.'),
  S('Pick the program, tick or click Always, and click OK.',tip='If the program is not listed, click More apps or Look for another app on this PC, and find its .exe in Program Files.')],'steps'),
 sec('Web links, email and PDFs',[
  S('Open Settings, Apps, Default apps. Click the browser (or other program) and set it as the default.',see='Windows 11 sets the browser for web links, .htm, .html and .pdf in one click. In Windows 10, choose Web browser and pick it.'),
  'Adware often sets itself as the default browser or PDF reader. Remove the program first (Browser cleanup and Remote access audit in MendKit find most), then set the defaults.']),
 sec('Put back all of Windows\' defaults',[
  S('In Settings, Apps, Default apps, scroll down and click Reset.',warn='Every choice made on this account goes back to Microsoft\'s defaults: Edge for the web and PDFs, Photos for pictures, Media Player for music. Write down what the customer uses first and set those again afterwards.'),
  'MendKit does not do this automatically, because it changes the customer\'s own choices and there is no way to put them back in one go.'])],
 systems=W, time='5 minutes', level='Easy', related=['mk-browsers','remote-audit']),
]
