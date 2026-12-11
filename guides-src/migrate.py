from lib import *
# Guides for Migrate's core additions: the pre-move report, each kind of setting that now moves, applying
# them on the new computer, accounts, copying settings from a dead computer's drive, the top-up and speed.
# Each is written for the computer's owner first, with what a technician needs to know at the end.
MK='Using MendKit'
ALL='Windows, macOS, Linux'

GUIDES=[
G('mk-premove',MK,'The pre-move report: what will move, and how long it takes','Before anything moves, MendKit lists what will move, how big it is, how long it should take, what stays behind and why, and what to do before and after. You can untick things and print a copy for the customer.',[
 sec('Where you see it',[
  'In Migrate, Send from this computer (the old computer), Back up to a drive, and Copy from an old drive all start with the report under "1. What to move" (or "What to copy").',
  'It takes a few seconds to a minute to make: MendKit counts every file and reads the settings it can move. Nothing is copied or changed while it does that.']),
 sec('Reading it',[
  S('The line at the top sums up what is ticked: how many things, how big, how many files, and the time.',see='For example: "14 things to move: 86.2 GB, 41,320 files. Time: about 1 hour 20 minutes (about 15 MB/s over the network (not measured yet))."',tip='The time is a careful guess until MendKit has measured the link. On a network it measures the speed in the first seconds of the move and the bottom panel then shows the real speed and the time left.'),
  S('Each group (Files and app settings, Apps, Settings, Outlook, Game saves) lists its items. The tag beside each says what happens: Moves, Reinstalled, You do this, or Stays behind.'),
  S('"What does not move, and why" lists what a move cannot carry, such as saved browser passwords, so nobody is surprised later.'),
  S('"On this computer first" and "On the new computer afterwards" are numbered lists of the jobs the person does by hand, such as exporting Outlook rules before the move and signing in to accounts afterwards.')],'steps'),
 sec('Leaving things out',[
  S('Untick anything that should not move, such as a Downloads folder full of old installers.',see='The line at the top updates straight away with the new size and time.'),
  'Items marked "You do this" or "Stays behind" have no tick box: they are information.']),
 sec('A copy for the customer',[
  S('Click Save customer copy (PDF) or Print under the report.',see='A page in the same style as the job report, with your shop\'s name and phone number at the top if you saved them under Get help. In Simple mode it is short and plain; in Technician mode it adds folder paths and technical details.'),
  S('After the move, the results screen has Compare with the plan and Customer copy with results: the same list, with Moved, Partly moved, Not moved, Already there or To do beside each item.'),
  'The report never holds a password, a Wi-Fi key or what is inside the customer\'s files.']),
 sec('For the technician',[
  'Technician mode shows the folder each item comes from, the Wi-Fi security type of each network, each printer\'s driver and address, and certificate thumbprints.',
  'The report is also written into the move\'s log under Reports, with the results beside each item.',
  'Other parts of MendKit can add their own sections to the report (src/main/movehooks.ts).'])],
 systems=ALL, time='1 minute to read', level='Easy', screen='migrate', related=['mk-migrate','mk-move-apply','mk-move-topup']),

G('mk-move-wifi',MK,'Moving Wi-Fi networks','The old computer\'s saved Wi-Fi networks, with their passwords where that is safe, added to the new computer.',[
 sec('What moves',[
  'Over the network (Send and Receive): the networks and their passwords. The passwords travel only inside the encrypted link between the two computers and are never written to a file, a report or the log.',
  'With a drive backup: the network names only, unless you tick "Put the Wi-Fi passwords on the backup drive". Then anyone who has the drive can read them, so keep it safe.',
  'From an old drive (Copy from an old drive): the names only. Windows encrypts the passwords for the old computer itself, so they cannot be read from its drive. On a Linux drive they can be read only where the drive\'s permissions allow.',
  'Networks with no password are added as they are. Hidden networks keep their setting, so the new computer looks for them by name.',
  'Work and school networks (802.1X, "Enterprise") sign in with each person\'s own account. There is no shared password to move: the report lists them so they can be joined again.']),
 sec('On each kind of computer',[
  'Windows: the passwords come with the move when MendKit runs as administrator on the old computer. On the new one they are added with Windows\' own tool from a private file that is deleted straight away.',
  'Mac: macOS only hands over a Wi-Fi password after asking for the Mac\'s own password, once for each network. Tick "Ask for the Wi-Fi passwords" on the old Mac to bring them; without that only the names move. Adding networks on a new Mac asks for the administrator password once. Networks saved in iCloud Keychain also come back by signing in with the same Apple Account.',
  'Linux: networks managed by NetworkManager (Ubuntu, Mint, Fedora and most desktops) move with their passwords. NetworkManager takes the password as part of its command, so for the moment it runs other accounts on the new computer could see it in the list of running programs.']),
 sec('Adding them on the new computer',[
  S('After the move, on the results screen, click Apply settings from the old computer (or open Migrate and click it there).'),
  S('Under Wi-Fi networks, leave ticked the ones to add. A network already saved on this computer is marked and left as it is.'),
  S('Click Apply the ticked settings, read the question and click Yes, apply them.'),
  S('Networks whose password did not come with the move are listed under To do: join them from the Wi-Fi menu and type the password (it is often on a sticker on the router).')],'steps'),
 sec('Taking it back',[S('Undo Center, Settings from the old computer, Put back beside a network removes it again.')],'steps')],
 systems=ALL, time='5 minutes', level='Easy', screen='migrate', related=['mk-move-apply','mk-premove','mk-migrate']),

G('mk-move-printers',MK,'Moving printers','The old computer\'s printers added to the new one, with their drivers where that is possible, and a list of what to install where it is not.',[
 sec('What moves',[
  'Windows to Windows: with MendKit running as administrator on the old computer, Windows\' own printer migration (PrintBrm) saves every printer with its port and driver, and puts them back on the new computer. It never replaces a printer that is already there.',
  'Without that (no administrator rights, or a new computer of another kind such as Windows on ARM): each network printer is added when its driver is already on the new computer.',
  'To a Mac or Linux computer: network printers are added as driverless printers (IPP Everywhere and AirPrint), which most printers made since about 2013 understand.',
  'USB printers are found again when they are plugged into the new computer.',
  'A printer whose driver cannot move is listed with its make and model, so the right driver can be installed from the maker\'s website.',
  'The default printer is set again when that printer was added.']),
 sec('Adding them',[
  S('After the move, click Apply settings from the old computer, then under Printers leave ticked the ones to add.'),
  S('Click Apply the ticked settings and confirm.',tip='On a Mac or Linux computer, enter the administrator password when asked.'),
  S('Print a test page from each printer.',tip='If a driverless printer does not print properly, install the maker\'s driver and add the printer again from the system printer settings.')],'steps'),
 sec('If one is listed as "To do"',[
  S('Windows: open Settings, Bluetooth & devices, Printers & scanners and click Add device. Windows finds most network printers and installs a driver by itself.'),
  S('If it does not, install the driver named in the list from the maker\'s website, then add the printer at the address shown.')],'steps'),
 sec('Taking it back',['Undo Center, Settings from the old computer, Put back beside a printer removes it again (drivers stay installed).'])],
 systems=ALL, time='5 to 15 minutes', level='Easy', screen='migrate', related=['mk-move-apply','mk-premove']),

G('mk-move-outlook',MK,'Moving Outlook','Outlook data files, signatures, templates, the address autocomplete list and the list of accounts, and what is different with the new Outlook.',[
 sec('Classic Outlook and the new Outlook',[
  'Classic Outlook is the one that comes with Microsoft Office (OUTLOOK.EXE). It keeps mail for POP accounts and archives in .pst data files on the computer, and signatures, templates and the autocomplete list in files too.',
  'The new Outlook for Windows (the app that replaced Mail and Calendar) keeps mail, signatures and settings with each account: signing in brings them back. It opens .pst files read-only (mail only) under Settings, Files, and cannot use classic Outlook\'s signature files.',
  'Outlook for Mac keeps everything in its own profile. Mail kept on the server comes back by signing in; folders "On My Computer" need an export to an .olm file first.']),
 sec('What moves',[
  '.pst data files: moved to Documents, Outlook Files on the new computer, where Outlook looks for them. A .pst that is open in Outlook cannot be read, so the report says to close Outlook first.',
  'Signatures: into the Signatures folder on a Windows computer, where classic Outlook shows them; elsewhere into Documents.',
  'Templates (.oft) and the address autocomplete list (copied beside the .pst files, with the steps to put it in place).',
  'The list of accounts, with their email addresses and servers, so each can be added again. Outlook\'s saved passwords are locked to the old computer and are never read.',
  'Not moved: .ost files. They are only a copy of a server mailbox and download again when the account is added.']),
 sec('Before the move, on the old computer',[
  S('Close Outlook.'),
  S('If the person uses rules with a POP account or a .pst file: in classic Outlook, File, Manage Rules & Alerts, Options, Export Rules, and save the .rwz file to the Desktop. It moves with the Desktop.',tip='Rules for Microsoft 365, Exchange and Outlook.com accounts are kept on the server and come back by themselves.')],'steps'),
 sec('After the move, on the new computer',[
  S('Open Outlook and add each account from the list in the results (email address and password).'),
  S('Classic Outlook: File, Open & Export, Open Outlook Data File, and choose each .pst from Documents, Outlook Files.'),
  S('The new Outlook: Settings, Files, Outlook data files, to read the old mail. To work with calendar and contacts from a .pst, use classic Outlook.'),
  S('The new Outlook and signatures: open each signature\'s .htm file (in the Signatures folder) in a browser, copy it, and paste it into Settings, Accounts, Signatures.'),
  S('Import the rules (.rwz from the Desktop): File, Manage Rules & Alerts, Options, Import Rules.')],'steps')],
 systems='Windows, macOS', time='15 to 30 minutes', level='Takes care', screen='migrate', related=['mk-premove','mk-migrate']),

G('mk-move-drives',MK,'Moving mapped network drives','Drive letters that point at a shared folder on a server or NAS (Z: for \\\\server\\share), set up again on the new computer.',[
 sec('What moves',[
  'The drive letter and the network path only. User names and passwords are never read or moved.',
  'Windows to Windows: each drive is set up under the same letter, if that letter is free. Windows connects it at the next sign-in and asks for the password if the server needs one, so it also works when the server is at the customer\'s home and not in the shop.',
  'A letter already used on the new computer is listed with the steps to map it to another letter.',
  'To Linux: the share is added to the file manager\'s list of places (it asks for the password when opened).',
  'To a Mac: macOS has no drive letters, so the share is listed with the steps to connect to it in the Finder.']),
 sec('On a Mac',[S('In the Finder: Go, Connect to Server, type the smb:// address from the list, click + to keep it, then Connect.')],'steps'),
 sec('Taking it back',['Undo Center, Settings from the old computer, Put back removes a drive letter or network place MendKit added.'])],
 systems=ALL, time='5 minutes', level='Easy', screen='migrate', related=['mk-move-apply']),

G('mk-move-desktop',MK,'Moving the desktop: wallpaper, pinned apps and default apps','What can be set for the person on the new computer, and the short list of what the system only lets them set themselves.',[
 sec('Wallpaper',[
  'The picture is copied into Pictures, Wallpaper from old computer, and set as the wallpaper (Windows, Mac, and GNOME or Cinnamon on Linux). On other Linux desktops the picture is copied and you set it from the desktop\'s settings.',
  'Put back in the Undo Center sets the previous wallpaper again.']),
 sec('Pinned apps (taskbar, Start, Dock, favourites)',[
  'Windows does not let programs pin apps to the taskbar or Start: only the person can. MendKit lists the apps that were pinned, so they can be pinned again (right-click the app in Start, Pin to taskbar).',
  'Mac to Mac: the Dock gets the old Mac\'s apps that are installed on the new one. The Dock as it was is saved first, and Put back restores it.',
  'Linux (GNOME and Cinnamon): the favourite apps that are installed on the new computer are pinned.']),
 sec('Default apps (the web browser, mail, PDF)',[
  'Windows protects default apps so only the person can change them. MendKit lists what the old computer used and opens Settings, Apps, Default apps at the click of a button.',
  'macOS asks the person to confirm a new default browser, so it is listed with the steps.',
  'Linux: the old defaults are set again where the same app is installed.']),
 sec('Desktop icon layout',['The files on the desktop move with the Desktop folder. Where they sit on the screen is not moved on Windows and Linux: the new screen is usually a different size, and the system arranges them again. A Mac keeps the layout in a hidden file that moves with the Desktop folder when the new Mac has none yet.'])],
 systems=ALL, time='5 minutes', level='Easy', screen='migrate', related=['mk-move-apply']),

G('mk-move-fonts',MK,'Moving fonts','Fonts the person installed on the old computer, installed again on the new one.',[
 sec('What moves',[
  'Only fonts the person installed, not the system\'s own: on Windows the ones in their own fonts folder (Windows 10 and 11 install fonts there by default), on a Mac ~/Library/Fonts, on Linux ~/.local/share/fonts.',
  'TrueType and OpenType fonts work on all three systems, so they move between them too.',
  'Fonts installed "for all users" on Windows sit among Windows\' own fonts and are not moved; install them again from their files.']),
 sec('On the new computer',[
  'Windows: the font files arrive in the person\'s fonts folder; Apply settings from the old computer installs them (a font with the same name already here is left as it is).',
  'Mac: the fonts arrive in the Fonts folder and work straight away.',
  'Linux: the fonts arrive in the fonts folder and Apply settings refreshes the font list.']),
 sec('Taking it back',['Undo Center, Settings from the old computer, Put back uninstalls a font MendKit installed (the file stays in the fonts folder).'])],
 systems=ALL, time='2 minutes', level='Easy', screen='migrate', related=['mk-move-apply']),

G('mk-move-certs',MK,'Moving certificates','Personal certificates (for signing documents, secure email or a work VPN), and when their private keys can come too.',[
 sec('What moves',[
  'The person\'s own certificates (Windows: Current User, Personal; Mac: identities in the login keychain). Trusted root certificates are not moved: an added root certificate is how some adware reads web traffic, so add those by hand only when you know why they are there.',
  'Without its private key a certificate only shows who it belongs to. The private key is what lets it sign or decrypt.']),
 sec('Private keys: only when you choose, with a password',[
  S('On the old Windows computer, tick "Also bring the certificates\' private keys" under the report and type a password of 8 or more characters.',see='Each key is saved in a .pfx file locked with that password (AES-256 where Windows supports it). The password is not saved anywhere.'),
  S('On the new computer, Apply settings from the old computer asks for the same password before it adds them.'),
  'Keys Windows marks "not exportable" stay on the old computer. Ask whoever issued the certificate for a new one.',
  'On a Mac, keys are exported from Keychain Access (File, Export Items), which asks for the Mac\'s password; a program cannot answer that. On a new Mac, double-click the .pfx file: Keychain Access asks for its password.',
  'An old drive cannot give private keys: they are encrypted for the old computer\'s own sign-in.'],'steps'),
 sec('Taking it back',['Undo Center, Settings from the old computer, Put back removes a certificate MendKit added.'])],
 systems=ALL, time='5 minutes', level='Takes care', screen='migrate', related=['mk-move-apply','mk-premove']),

G('mk-move-games',MK,'Moving game saves','Saved games from the common launchers and the most-played games, so nobody starts again from the beginning.',[
 sec('What moves',[
  'Game save folders that are not in Documents: Steam\'s saves and settings, Ubisoft Connect, Minecraft worlds, Stardew Valley, Factorio, Hollow Knight, Cyberpunk 2077, Elden Ring, Baldur\'s Gate 3 and others. The report lists the ones found, with their size.',
  'Many games save in Documents (The Sims 4, Skyrim, Fallout, GTA V and more): those move with Documents.',
  'Games that keep saves on their own servers (Steam Cloud, Epic, EA, Xbox and online games such as Fortnite or Roblox) come back by signing in.',
  'Saves that work on every system (Minecraft Java, Stardew Valley, Terraria, Factorio and others) can go to a computer of another kind; the rest only go to the same kind.']),
 sec('After the move',[
  S('Install each game and sign in to its launcher.'),
  S('Start the game once and check the saves are there before deleting anything on the old computer.',tip='If a launcher asks whether to keep the cloud saves or the ones on this computer, choose the newer ones.')],'steps'),
 sec('For the technician',['The list is MendKit\'s own (definitions/gamesaves.json), written from each game\'s documented save folder. The Ludusavi list is not used: its data comes from PCGamingWiki, whose content is licensed for non-commercial use only, which would bind repair shops using MendKit.'])],
 systems=ALL, time='5 minutes', level='Easy', screen='migrate', related=['mk-premove','mk-migrate']),

G('mk-move-apply',MK,'Applying the settings from the old computer','Adding Wi-Fi networks, printers, network drives, wallpaper, fonts and certificates from the old computer, with a question first and a way back.',[
 sec('When',[
  'After Receive (over the network), Restore from a drive (a backup that holds settings) or Copy from an old drive, the results screen has Apply settings from the old computer. It is also in Migrate under Settings from the old computer.',
  'The settings wait in MendKit until applied. Wi-Fi passwords that came over the network are kept in memory only: if MendKit is closed first, the networks can still be added, but their passwords have to be typed.']),
 sec('Applying them',[
  S('Click Apply settings from the old computer.',see='Each group (Wi-Fi networks, Printers, Network drives, Desktop, Fonts, Certificates) lists what came. Things already on this computer are marked and left alone; things the system only lets the person do are marked To do with the steps and, on Windows, a button that opens the right Settings page.'),
  S('Untick anything that should not be added.'),
  S('Click Apply the ticked settings. A question says what will change and how to undo it. Click Yes, apply them.',tip='On a Mac or Linux computer, enter the administrator password if asked (printers and Mac Wi-Fi need it).'),
  S('Read the results. Each change says whether it worked.')],'steps'),
 sec('Taking things back',[S('Open the Undo Center. Under Settings from the old computer, click Put back beside anything to take it away again.')],'steps'),
 sec('For the technician',['Every change has a safety block (what it changes, how it is undone), runs only after the question, which the main process checks for, and is recorded for the Undo Center. Nothing here replaces something that is already on the computer. See docs/SAFETY.md.'])],
 systems=ALL, time='5 to 15 minutes', level='Easy', screen='migrate', related=['mk-move-wifi','mk-move-printers','mk-move-drives','mk-move-desktop','mk-move-fonts','mk-move-certs']),

G('mk-move-accounts',MK,'A different user name, or several people in one move','When the person\'s account has another name on the new computer, or a family\'s accounts go across together.',[
 sec('A different name',[
  'Files go into the account you choose, whatever it is called. On Receive, choose it under "Put the files in this account"; for an old drive, under Accounts.',
  'Settings that mention the old account\'s folder (for example C:\\Users\\Ann in Firefox\'s download folder or Thunderbird\'s mail folder) are changed to the new one. Only whole folder names are changed: C:\\Users\\Anne or C:\\Users\\Ann.old are left alone. This is only done between two computers of the same kind, and only in settings files that arrived with the move, never in the person\'s own documents.']),
 sec('Several people',[
  S('In Copy from an old drive, choose the first person, then under Accounts tick "Also copy <name>\'s files" for the others and choose the account each goes into.'),
  S('Start copying.',see='Each person\'s files go into the account chosen for them.'),
  S('Over the network from a Windows computer (MendKit running as administrator): on the old computer, under the report\'s Choices, tick "Also send <name>\'s folders and app settings" for each other person. On the new computer each goes into the account of the same name, or into the chosen account.'),
  'Two old accounts into one new account: each person\'s files go into a "From <name>" folder inside Documents, Pictures and the others, so nothing mixes. Browser profiles and other app settings come from the first person only (an account can only have one); the report says so.'],'steps'),
 sec('What the system allows',[
  'Windows: other accounts on the new computer can be chosen when MendKit runs as administrator.',
  'Mac and Linux: MendKit copies files as the account it runs in and cannot write into another person\'s folders. Sign in as each person and copy their files there.'])],
 systems=ALL, time='5 minutes', level='Takes care', screen='migrate', related=['mk-old-drive','mk-migrate']),

G('mk-old-registry',MK,'Settings from a computer that will not start','Printers, Wi-Fi network names, network drives, wallpaper, fonts, Outlook accounts and certificates read from the old drive\'s own registry, and what to do when the drive is locked by BitLocker.',[
 sec('What it reads',[
  'Windows keeps a person\'s settings in NTUSER.DAT in their folder and the computer\'s in a file called SOFTWARE. MendKit reads both from the old drive: printers, the default printer, mapped drives, the wallpaper, fonts, default apps and Outlook\'s accounts, plus the Wi-Fi network list from the drive\'s ProgramData folder.',
  'It cannot read Wi-Fi passwords or certificate private keys from an old drive: Windows encrypts them for the old computer\'s own sign-in. The names and public certificates come across; the report says what does not.']),
 sec('Nothing on the old drive changes',[
  'MendKit copies the registry files to this computer first and only ever reads the copy.',
  'As administrator on Windows it loads the copy under a temporary name, reads it and unloads it again, even if something goes wrong. If Windows does not let go of it, MendKit unloads it the next time it starts; the old drive is not affected either way.',
  'On a Mac or Linux computer (or Windows without administrator rights) MendKit reads the copy with its own read-only reader.']),
 sec('A drive locked by BitLocker',[
  S('If MendKit finds no user folders on the drive, it may be locked. MendKit says so and shows the steps.'),
  S('Windows: in File Explorer, double-click the drive, choose More options, Enter recovery key, and type the 48-digit key.'),
  S('Linux: open the drive in the Files app; it asks for the BitLocker recovery key. Or in Terminal: sudo cryptsetup bitlkOpen /dev/<partition> oldwindows, then mount /dev/mapper/oldwindows.'),
  S('Mac: macOS cannot open BitLocker drives. Copy the files from a Windows or Linux computer instead.'),
  S('Where the key is: for a home computer, usually in the owner\'s Microsoft account (aka.ms/myrecoverykey); for a work or school computer, the IT department has it. The unlock screen shows a key ID: the right key starts with the same characters.',warn='Without the recovery key a BitLocker drive cannot be read by anyone. Do not format or initialise it when Windows offers to.')],'steps')],
 systems=ALL, time='10 minutes', level='Takes care', screen='migrate', need=['The old drive, connected to this computer'], related=['mk-old-drive','mk-move-apply','mk-move-accounts']),

G('mk-move-topup',MK,'Top up before hand-back','When the old computer was used after the main move, a top-up brings across only what is new or changed, without touching what the customer changed on the new computer.',[
 sec('When to use it',['The main move was done days ago and the customer kept working on the old computer. Before handing the new one back, the top-up catches the last emails, documents and photos.']),
 sec('How',[
  S('On the new computer: Migrate, Receive on this computer. Under Top up before hand-back, choose "Yes: top up from <old computer>".',see='A new code is shown.'),
  S('On the old computer: Migrate, Send from this computer, the same items, the new code, Start moving.',tip='The code from the main move no longer works: every code works once.'),
  S('Read the results on the new computer. Top up lists what was new, what was brought up to date, and what was saved beside a file.')],'steps'),
 sec('What it does with each file',[
  'New on the old computer since the main move: copied.',
  'Changed on the old computer, and not touched on the new one since the main move: the copy on the new computer is brought up to date. MendKit checks its copy is exactly as it left it (by SHA-256) just before replacing it.',
  'Changed on both: the customer\'s version on the new computer is kept, and the old computer\'s version is saved beside it as "name (migrated)".',
  'Not changed on the old computer: skipped, even if it was deleted on the new computer since (a top-up does not bring back what the customer deleted).',
  'Deleted on the new computer since the main move, and changed on the old one: also left out, and listed, so it is not brought back in its newer version either. Copy it by hand if the customer wants it after all.',
  'The record of the main move is kept in MendKit\'s data folder on the new computer; the top-up needs MendKit newer than 0.20 on both computers.'])],
 systems=ALL, time='5 to 30 minutes', level='Easy', screen='migrate', related=['mk-migrate','mk-job']),

G('mk-move-speed',MK,'Faster moves: a direct cable, several files at once','Making a large move quicker, and what happens when the other computer has an older MendKit.',[
 sec('Several files at once',['When both computers have MendKit newer than 0.20, up to four files move at the same time, each over its own encrypted connection with its own keys from the pairing (the code is used only once). Every file is still checked with SHA-256, and a move that stops part-way picks up where it stopped when started again.']),
 sec('A direct cable',[
  S('Connect the two computers with an Ethernet cable straight between them, or a USB-C or Thunderbolt cable that supports networking (Thunderbolt Bridge on a Mac, Thunderbolt networking on Windows).',see='Without a router, both computers give themselves an address starting 169.254. The Send screen lists the new computer with "direct cable" and prefers that link.'),
  S('On Linux, if the cable shows no address: in Settings, Network, open the wired connection, IPv4, and choose Link-Local Only. MendKit also finds the other computer over the cable\'s IPv6 link address.'),
  'A gigabit cable moves about 100 MB/s, often five times faster than Wi-Fi.'],'steps'),
 sec('The speed and time left',['MendKit measures the link in the first seconds of the move and shows the speed and the time left in the bottom panel. The measured speed is remembered for the next report\'s estimate.']),
 sec('An older MendKit on the other computer',['MendKit 0.20 paired the two computers a weaker way, so MendKit only uses that pairing when you say the other computer is older: tick "The new computer has an older MendKit" on the old computer, or click Accept an older MendKit on the new one. Files then move one at a time, and Wi-Fi networks and passwords, certificates, printers, the other settings and other people\'s accounts stay behind. The results say so; update MendKit on the older computer to move them too.'])],
 systems=ALL, time='5 minutes', level='Easy', screen='migrate', need=['An Ethernet cable, or a Thunderbolt or USB4 cable'], related=['mk-migrate','mk-premove']),
]
