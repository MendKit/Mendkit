from lib import *
# Guides for Programs in Migrate: the verdicts, the settings rules, learn mode, copying a program across, and the
# licences to deactivate. Written for an owner moving their own computer and for a technician doing it for them.
MK='Using MendKit'
ALL='Windows, macOS, Linux'

GUIDES=[
G('mk-programs',MK,'Programs: what happens to each program when you move','Every program on the old computer gets a verdict: reinstalled, copied across, done by hand with the steps, or left behind. How to read the list, choose, and finish on the new computer.',[
 sec('The four verdicts',[
  'Reinstall: a clean copy is installed on the new computer from an official source: winget or the Microsoft Store on Windows, Homebrew on a Mac, the distribution\'s own software or Flathub on Linux. This is the safest way and gets the newest version. When winget recognises the copy on the old computer, MendKit uses exactly that package, and says when the new one will be a newer version.',
  'Copy across: the program has no installer source anywhere, and it looks safe to copy (no background service, no driver). Technician mode can copy its folder, registry settings and shortcuts to the new computer and start it once to check it works. Only between Windows computers.',
  'By hand: MendKit cannot move it, and says why in one sentence, with what to do on the old computer first and on the new one afterwards. Drivers, antivirus and other security software, VPNs, backup programs, server software (SQL Server and the like), programs that run as a service or install a driver, Store apps winget cannot name, and programs whose licence must be deactivated first.',
  'Left behind: runtimes (Visual C++, .NET, Java), updaters and parts of the system. Each program\'s own installer puts back what it needs, and the new computer has its own copy of Windows\' parts.']),
 sec('On the old computer',[
  S('Open MendKit, click Migrate, then Send from this computer (or Back up to a drive).',see='The move report, under "1. What to move". After a minute or two it has a Programs section: the program list, each program with its verdict, then the settings and data that go with them, and one line for what is left behind.',tip='Moving to another kind of computer? A program that does not exist there says what replaces it (LibreOffice for Microsoft Office on Linux, for example). The new computer offers to install that instead.'),
  S('Read the By hand lines. Each one says why, and what to do on this computer first and on the new one afterwards; they are also listed under "On this computer first" at the end of the report.',warn='Do the "first" steps now, while the old computer still works: signing out of Adobe or Microsoft 365, deactivating QuickBooks or an antivirus subscription. Once the old computer is wiped it is too late.'),
  S('Untick any program or settings the person does not want on the new computer.',tip='Leave "The program list and these choices" ticked: the new computer needs it for every program line.'),
  S('Pair with the new computer (or choose the drive) and start the move as usual.')],'steps'),
 sec('On the new computer',[
  S('When the move has finished, open Migrate, Programs.',see='"On this computer: programs from" the old computer, in three steps.'),
  S('1. Install the programs: check the ticks and click Install ticked programs, then Yes.',see='Each program installs in turn in the panel at the bottom. Programs already on this computer are shown and left alone.'),
  S('2. Put their settings back: click Restore ticked settings, then Yes.',see='Only programs that are now installed, with a version that can take the settings, are ticked. "Install it first" means step 1 has not installed it yet.',warn='Close the programs listed in the question first. A settings file in use cannot be replaced, and MendKit stops rather than leave a half-done change.'),
  S('Work through Done by hand: each line says exactly what to do on this computer.'),
  'Everything a restore replaced is kept: the Undo Center, "Program settings and copied programs", puts it back.'],'steps'),
 sec('From a computer that will not start',[
  'Copy from an old drive has the same Programs section. For a Windows drive, MendKit reads the programs from the old drive\'s own registry files (copies of them, so the drive is never changed) and judges them for this computer.',
  'When MendKit runs on Windows it also brings their settings: the files from the old profile and the registry values from its NTUSER.DAT. On a Mac or Linux computer only the programs are listed.',
  'Copying a program across needs the old computer running, so from a drive those programs are By hand. Programs on an old Mac or Linux drive are not listed one by one: reinstall them from the app list.']),
 sec('What is never moved',[
  'Saved passwords, sign-in tokens, cookies, licence keys and password databases\' keys. Programs ask to sign in once on the new computer. See "Moving saved passwords" for browsers.',
  'Services and drivers: always installed fresh by the program\'s own installer.',
  'Nothing on the old computer is changed. Its files are only read; files that need a password taken out (FileZilla\'s site list) are copied and cleaned in MendKit\'s own folder first.'])],
 systems=ALL, time='15 minutes, plus the move', level='Easy', need=['MendKit on both computers','The old computer still starting'], screen='migrate', related=['mk-migrate','mk-program-settings','mk-licenses','mk-copy-across','mk-passwords']),

G('mk-program-settings',MK,'Program settings: what MendKit moves for each program','The settings rules: which files, folders and registry keys hold the settings of about sixty common programs, what is left out, and which versions can take them.',[
 sec('What the rules cover',[
  'Office (templates and Normal.dotm, custom dictionaries, AutoCorrect, the Quick Access Toolbar and ribbon, Excel\'s personal macro workbook), Acrobat Reader, Notepad++, 7-Zip, VLC, Paint.NET, GIMP, Audacity, OBS Studio (scenes and profiles), PuTTY sessions, WinSCP, FileZilla, Windows Terminal, KeePass and KeePassXC (settings only), calibre, Sticky Notes, Remote Desktop\'s list of computers, PowerToys, Sublime Text, Git, HandBrake, Inkscape, Krita, Blender, Kodi, Zotero, slicers for 3D printing and more. Outlook moves with its own part of Migrate.',
  'Data, never replaced: iPhone and iPad backups, Steam and Epic games (large, so only when ticked), QuickBooks company files in the shared folder, the Zotero library. A file already on the new computer stays, and the arriving one is saved beside it as "name (migrated)".',
  'Some programs keep their settings in their account (Zoom, Spotify, Slack, Discord): the list says to sign in instead.']),
 sec('What is left out, always',[
  'Passwords, sign-in tokens, cookies, keys and licence codes, whatever a rule says: any file or registry value whose name looks like one is never read. Where a program keeps a password or token inside an ordinary settings file, the file travels as a cleaned copy: FileZilla\'s and WinSCP\'s site lists, VLC\'s network passwords, OBS\'s Twitch and YouTube sign-ins and WebSocket password (its stream key stays behind), Kodi\'s web and database passwords and network-share logins, the printer API keys of PrusaSlicer, OrcaSlicer, Bambu Studio and Cura, Git tokens in .gitconfig and Everything\'s server passwords. calibre\'s e-mail settings, Notepad++\'s NppFTP servers and Sublime Text\'s SFTP servers stay behind. Enter those again on the new computer.',
  'Caches, logs and lock files.',
  'A password database (.kdbx) is the customer\'s own file: it moves with their folders, never as a setting, and its master password and key file never move.']),
 sec('Versions',[
  'Settings only go onto a program that is installed on the new computer, at a version that takes them. Each rule says which: any version, the same main version (VLC 3 to VLC 3), or the same or newer (never from a newer version onto an older one).',
  S('"Version does not fit": update the program on the new computer (Updates screen), then click Check again.'),
  S('"Version unknown": MendKit could not read one of the versions. In Technician mode it can be ticked anyway if you know both are the same or the new one is newer.'),
  'GIMP, Blender, Cura and Photoshop keep one folder per version. The old version\'s folder is copied as it is, and the newer program offers to bring its settings in the first time it starts: restore before starting it.']),
 sec('Paths and other systems',[
  'Paths inside settings files are changed for the new computer: a different user name (C:\\Users\\Ann to C:\\Users\\ann.smith), and between systems the matching folders (Videos on Windows is Movies on a Mac).',
  'Settings that work on every system (GIMP, Inkscape, Blender, KeePassXC, FileZilla, Sublime Text and others) also go from Windows to a Mac or Linux, or back. Registry settings stay on Windows.',
  'On Linux, settings go where the new computer\'s copy reads them: its own folder for a distribution package, ~/.var/app for a Flatpak, ~/snap for a Snap.']),
 sec('Undo',[
  S('Open Undo Center. Under "Program settings and copied programs", click Put back beside the restore and click Yes.',see='Each settings file goes back to the copy kept before the restore, files the restore added are removed, and registry values go back exactly as they were, with their type.'),
  'Anything changed after the restore (by the customer or the program) is left alone and listed, so nothing new is lost.',
  'Data files are never removed by an undo.'],'steps')],
 systems=ALL, time='5 minutes to read', level='Easy', screen='migrate', related=['mk-programs','mk-learn-mode','mk-undo']),

G('mk-learn-mode',MK,'Learn mode: teaching MendKit a program\'s settings','For a program MendKit has no rule for: record which folders and registry keys it uses while you use it, and save them as your own rule. Technician mode.',[
 sec('How it works on each system',[
  'Windows: Windows\' own event tracing (the kernel\'s registry and file events, started with logman, which comes with Windows). Nothing is installed. It needs administrator rights.',
  'Linux: the program is started under strace, which lists every file it opens. Install strace first if it is missing (sudo apt install strace, or dnf, pacman or zypper). For a Flatpak or Snap, and without strace, MendKit lists the files that change in your settings folders instead.',
  'macOS: MendKit lists the files that change in your Library folders while you use the program. It cannot tell which program changed a file, so close other apps first; names that match the program are listed first. Apple\'s own tracing tools need the administrator password or are blocked by System Integrity Protection, so they are not used.']),
 sec('Record a program',[
  S('Tick Technician mode and open Migrate, Programs.',tip='On Windows, click Restart as administrator on the Dashboard first.'),
  S('Under "Learn a program\'s settings", choose the program, or click Browse and pick its program file.'),
  S('Click Start recording, read the question and click Start.',see='The program opens, and MendKit shows a clock: it stops by itself after 10 minutes.'),
  S('Use the program for a minute: change a setting, open a file and close it, then close the program.',tip='Settings are often only written when a program closes, so close it before you stop.'),
  S('Click Stop.',see='The places it used: folders such as %APPDATA%\\Program and registry keys such as HKCU\\Software\\Maker\\Program, each marked written or read, and "its name" when it carries the program\'s name. What the system itself did is left out and counted.'),
  S('Tick the places that belong to the program, check the name, and click Save as my rule.',warn='Folders that look like password or sign-in stores cannot be ticked. Settings written inside the program\'s own folder in Program Files belong to the program and move when it is copied across, not in a rule.')],'steps'),
 sec('Your rules',[
  'Your rules are kept in MendKit\'s data folder (appsettings.user.json, beside MendKit\'s own rules) and used in every move from this computer. They are checked like MendKit\'s own: a rule that reaches a password store, a system folder or a place that starts programs by itself (Run keys, the Startup folder, autostart, launch agents) is refused, and so is a rule that arrives with a move and does not pass the same check.',
  S('Export saves them to a file to take to another bench computer; Import adds them there.'),
  S('Delete removes one rule. Nothing on the computer changes.')]),
 sec('If something goes wrong',[
  '"Windows did not start the trace": another trace with the same name may be running from an earlier crash. MendKit stops it when it starts, so close and reopen MendKit and try again.',
  'The trace always ends: on Stop, on Cancel, after 10 minutes, when MendKit starts again after a crash, and by a separate watchdog that stops it and deletes its file even if MendKit has closed. The trace file is deleted as soon as it has been read.',
  'Nothing found: use the program longer, change a setting, and close it before you click Stop.'])],
 systems=ALL, time='5 minutes', level='Takes care', screen='migrate', related=['mk-program-settings','mk-programs']),

G('mk-copy-across',MK,'Copying a program across','For a Windows program with no installer anywhere: copy its folder, settings and shortcuts to the new computer, test that it starts, and undo with one click if it does not. Technician mode.',[
 sec('When to use it',[
  'Old or small programs that are no longer downloadable, a shop\'s own tool, a program from a disc that is lost: Programs marks these "Copy across".',
  'Never for programs that run a service or install a driver, that were installed with Windows Installer (an .msi), or that live in a folder Windows or other programs share. MendKit refuses those and says why: they need their own installer.',
  'Licensed programs must still be deactivated first (see "Licences to deactivate before a move").']),
 sec('On the old computer',[
  S('In Technician mode, open Migrate, Programs, and click List programs that can be copied across.'),
  S('Click Check what it needs beside the program.',see='What MendKit found: its folder and size, the program file it will test, its AppData and ProgramData folders, registry keys, shortcuts, startup entries, scheduled tasks and firewall rules. Or why it cannot be copied.'),
  S('Start Send (or Back up to a drive). In the report\'s Programs section, tick the program "(copied across)" and the lines for its own folders below it.',see='Copy lines are never ticked for you. A program that cannot be copied is a By hand line that says why.',tip='MendKit reads the program\'s files where they are; nothing on the old computer changes.')],'steps'),
 sec('On the new computer',[
  S('Click Restart as administrator on the Dashboard, then open Migrate, Programs.'),
  S('Under "3. Copy programs across", tick the program and click Copy ticked programs across, then Yes.',see='For each program: its files put in place (paths changed for a different drive or user name), registry settings added, shortcuts made, scheduled tasks added switched off, firewall rules added. Then the program starts once and closes again.'),
  'Nothing already on the computer is replaced: if its folder or its registry keys are already here, the copy is refused, and a file or value that exists is kept.',
  'Its startup entries are switched off at first, as PCmover does. Turn them on in Startup items if the customer wants them.'],'steps'),
 sec('If the test start fails',[
  S('Click "Undo the copy of" the program under the results, or open Undo Center and click Remove beside it.',see='Exactly what the copy added is removed: its files, registry keys and values, shortcuts, tasks and firewall rules. Files the program wrote afterwards, and anything changed since, are left alone and listed.'),
  'A program that fails usually needs something its installer sets up (a runtime, a registration, a driver). Install it from its original installer instead.'],'steps')],
 systems='Windows', time='10 minutes', level='Takes care', need=['Technician mode','Administrator rights on the new computer'], screen='migrate', related=['mk-programs','mk-undo','mk-licenses']),

G('mk-licenses',MK,'Licences to deactivate before a move','Programs whose licence is tied to the old computer: the exact steps to sign out or deactivate there, and to activate on the new one. And how to see an Office product key.',[
 sec('Why it matters',[
  'Many paid programs count how many computers they are on. If the old one is not signed out first, the new one may refuse to activate, and once the old computer is wiped or recycled the only way back is the maker\'s support line.',
  'MendKit never moves licence keys or licence files. It lists what to do instead.']),
 sec('The programs MendKit knows',[
  'Adobe Creative Cloud and its apps, Microsoft 365, Office bought once (2016 to 2024, and older with a key), QuickBooks Desktop, Quicken, TurboTax, H&R Block and TaxAct, Autodesk (AutoCAD and others), CorelDRAW and PaintShop Pro, Kofax (Nuance) Power PDF and Dragon, Snagit and Camtasia, WinRAR, Parallels Desktop, music software licences (iLok, Waves, Steinberg, Native Instruments), and antivirus subscriptions: Norton, McAfee, Bitdefender, Kaspersky, ESET, Malwarebytes, Avast and AVG, Webroot and Trend Micro.',
  'Each one is a By hand line in the Programs section of the move report, with what to do on the old computer first and on the new one afterwards.']),
 sec('See an Office product key (Windows)',[
  S('In Migrate, Programs, click Show Office product keys.',see='Each Office found, with its key, the last five characters of it, or a note that no key is kept on this computer.'),
  'Office 2003, 2007 and 2010 installed from a disc keep their full key, and MendKit shows it.',
  'Office 2013 and later keep only the last five characters: match them against the key card, the box or the order email.',
  'Microsoft 365 and other Click-to-Run copies keep no key at all: they activate through the Microsoft account they were installed with.',
  S('Write the key down, then click Hide the keys.',warn='The key appears only on the screen and only on this click. MendKit never writes it to a log, a report or the job history.')],'steps'),
 sec('After the move',[
  'Do the "After" step for each one on the new computer, usually signing in with the same account.',
  'Once everything works on the new computer, uninstall licensed programs from the old one before it is handed on.'])],
 systems=ALL, time='5 minutes per program', level='Easy', screen='migrate', related=['mk-programs','mk-sysinfo','mk-passwords']),
]
