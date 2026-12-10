from lib import *
# Guides for Hijacked settings, Drive encryption and recovery key, the New build check, opening the firmware
# settings, and the Chromebooks and phones group.
MK='Using MendKit'
START='Start here'
CP='Chromebooks and phones'
ALL='Windows, macOS, Linux'
ANY='Chromebook, with a Windows, Mac or Linux computer nearby'
PHONE='iPhone, iPad and Android, with a Windows, Mac or Linux computer'

GUIDES=[
G('mk-hijack',MK,'Hijacked settings','Finding and putting back the settings adware and fake support callers change behind the scenes: hosts file, proxy, DNS, antivirus exclusions, redirected programs and browser shortcuts.',[
 sec('When to use it',[
  'Pop-ups or a fake search page come back after Browser cleanup, or come back in every browser.',
  'Websites such as a bank or PayPal look wrong, or show a certificate warning, on this computer only.',
  'Antivirus or Windows Update will not update, or Malwarebytes and other repair tools will not open.',
  'After a fake support call: the caller may have changed more than they installed.']),
 sec('Scan',[
  S('Tick Technician mode at the bottom left, open Repair, and click Open beside Hijacked settings under Cleanup and recovery.',tip='It is also on the results of Pop-ups or strange behaviour, and in the search box at the top left (type hosts, proxy or DNS).'),
  S('On Windows, click Restart as administrator first if MendKit offers it.',see='Without administrator rights the Microsoft Defender exclusions and the hidden WMI tasks cannot be read, and most fixes are skipped.'),
  S('Click Scan.',see='Up to a minute later, one box per check with Fine, For information, Look at this, Problem or Not checked. Under each, what was found, in plain words, and why it matters.')],'steps'),
 sec('Choose what to put back',[
  S('Read each item marked Problem or Look at this.',tip='Clear problems are ticked for you, such as a bank or Google sent to another server, criminal DNS servers, a browser\'s own shortcut with a website added, or a redirect that stops an antivirus tool opening. Items that are often set on purpose (a work proxy, a chosen DNS service, an exclusion for a game, a shortcut someone made for a website, a company\'s own server in the hosts file) are left unticked.'),
  S('Ask the customer about anything they may have set up themselves, then tick or untick.',warn='On a work or school computer, leave proxy, DNS and certificate settings alone unless its IT department agrees.'),
  S('Close the web browsers, then click Put back selected, read the question and click Yes.',see='The results screen, with one line per change. "Not changed: this setting is no longer what MendKit saw" means it changed after the scan, so MendKit left it alone. Scan again and decide from what is there now.'),
  S('Restart the browsers and check the problem has gone. Scan again to confirm.')],'steps'),
 sec('What each check looks at',[
  'Hosts file: names sent to another server, and antivirus or update sites blocked. Lines are kept as comments rather than deleted, so you can see what was there.',
  'Proxy: a proxy for this account, for the whole computer, for Windows services (WinHTTP), on each Mac network service, or in GNOME and KDE. One on this computer itself (127.0.0.1) is the usual adware pattern.',
  'DNS: servers typed in by hand, named when they are a well-known public service, and known criminal servers (DNSChanger) even when the router hands them out. When the connection\'s own address is typed in by hand too, there is no automatic DNS to go back to, so MendKit only reports it.',
  'Windows only: Microsoft Defender exclusions and policies that switch it off, programs redirected at start (Image File Execution Options, including the sign-in screen back door), the sign-in shell and Userinit, and hidden WMI tasks.',
  'Browser shortcuts (Windows and Linux) with a website added, and shortcuts named like a browser that start something else.',
  'Root certificates added by hand or by adware, SSH keys that can sign in with no password, cron lines that download and run code, and /etc/ld.so.preload on Linux.']),
 sec('Undoing a change',[
  S('Open Undo Center. Under "Hijacked settings put back", click Put back beside the change and confirm.',see='The setting goes back exactly as it was, including anything adware had set. MendKit only does this if nothing has changed it again since.'),
  'Certificates, WMI tasks, cron lines and AppInit_DLLs are reported, not changed. The text says how to remove them by hand (Autoruns on the Tools screen covers most Windows ones).'],'steps')],
 systems=ALL, time='5 minutes', level='Needs care', screen='repair', related=['mk-browsers','remote-audit','basics-safety','mk-undo']),

G('mk-encryption',MK,'Drive encryption and recovery key','Checking BitLocker, FileVault and LUKS before a firmware update, repair or reinstall, and saving the recovery key so the customer\'s files are not locked away.',[
 sec('Why it matters',[
  'Many Windows 11 laptops encrypt their drive without the owner knowing (device encryption). After a firmware (BIOS) update, a motherboard repair or moving the drive, Windows asks for a 48-digit recovery key. Without it, nobody can get the files back.',
  'On a Mac with FileVault, the files need an account password, the recovery key shown when FileVault was turned on, or the Apple Account. Activation Lock asks for the Apple Account after the Mac is erased.',
  'On Linux, a LUKS drive needs its passphrase at every start.']),
 sec('Check it at check-in',[
  S('Tick Technician mode, open Repair, and click Open beside Drive encryption and recovery key.',see='One line per drive: not encrypted, encrypted with a recovery key, encrypted with no recovery key, protection paused, or locked.',tip='On Windows, click Restart as administrator on the Dashboard first: without administrator rights MendKit only sees which drives are encrypted.'),
  S('If a drive is encrypted, click Open BitLocker settings, then Back up your recovery key beside the drive, and choose Save to a file (on a USB stick) or Print.',warn='Do not save it on the drive it unlocks, or on another encrypted drive in the same computer: the file cannot be read when that drive is locked.',tip='MendKit\'s own buttons for showing, saving and adding keys and for pausing protection are switched off in this version until they have been tested on more BitLocker laptops. Windows\' own settings do the same jobs.'),
  S('If it says "has no recovery key", open Terminal as administrator and type the command the screen shows, then back up the new key as above.',ex='> manage-bde -protectors -add C: -RecoveryPassword',see='manage-bde prints the new 48-digit key and its ID. Nothing else changes; the drive still unlocks as before.')],'steps'),
 sec('Before a BIOS update or hardware work (Windows)',[
  S('Save or write down the recovery key first.'),
  S('Click Open BitLocker settings, then Suspend protection beside the Windows drive, and click Yes.',see='BitLocker stops checking the security chip, so the firmware update does not trigger the recovery screen.'),
  S('Do the update or repair. Afterwards open this screen again and check protection is on.',tip='If it says "protection is paused", click Open BitLocker settings and Resume protection before the computer goes home.')],'steps'),
 sec('On a Mac and on Linux',[
  'Mac: the screen shows whether FileVault is on, which recovery methods exist (personal key, Apple Account, organisation key) and whether Activation Lock is on. Ask the customer for what is needed before you start. On Apple silicon and T2 Macs the drive only works with its own logic board: back up before board repairs.',
  'Linux: the screen lists encrypted (LUKS) drives and whether the system drive unlocks with the security chip (TPM). A firmware update or Secure Boot change then asks for the passphrase or recovery key.']),
 sec('If the computer already asks for the key',[
  'Ask the customer to sign in at aka.ms/myrecoverykey (account.microsoft.com/devices/recoverykey) on their phone with every Microsoft account they use, and look for a key ID that matches the start of the ID on the screen.',
  'Work and school computers: their IT department has the key.',
  'Check for a printout or a text file named "BitLocker Recovery Key" on a USB stick or another computer.'])],
 systems=ALL, time='5 minutes', level='Needs care', screen='repair', related=['basics-firmware','basics-backup','win11-upgrade','mk-undo']),

G('mk-newbuild',MK,'New build check','Checking a newly built or upgraded desktop for the usual mistakes: memory speed and slots, monitor port, drivers, new drives, Secure Boot and network speed.',[
 sec('When to use it',[
  'After building a computer from parts, before it goes to the customer.',
  'After swapping memory, a graphics card, a drive or the motherboard.',
  'When a gaming computer feels slower than its parts should allow.']),
 sec('Run it',[
  S('Install Windows (or Linux), the motherboard chipset driver and the graphics driver first.'),
  S('Tick Technician mode, open Repair, and click Open beside New build check under Windows tools (or Linux tools).',see='Up to a minute later, one line per check, worst first, with a button where something can be opened straight away.'),
  S('Fix what it finds, then click Check again until only good and information lines are left.')],'steps'),
 sec('What it finds and how to fix it',[
  'Memory runs below the speed the kit is sold at: the speed profile is off. Open the firmware settings and turn on XMP (Intel boards) or EXPO or DOCP (AMD boards), save, and run the memory test.',
  'Both sticks on one channel: they halve the memory bandwidth. Move one, using the slots the board manual names for two sticks (usually A2 and B2).',
  'The monitor is plugged into the motherboard: the screen runs on the processor\'s graphics instead of the graphics card. Move the cable to the card.',
  'No graphics driver, or devices without a driver: install them from NVIDIA, AMD, Intel or the board maker. Device Manager opens from the result.',
  'A drive is not set up: Disk Management (GNOME Disks on Linux) opens from the result. Initialise it as GPT and make a volume.',
  'Unused space on the system drive: usually left after copying a smaller drive. Extend the system partition into it.',
  'Secure Boot or the security chip (TPM) off: needed for Windows 11 and many game anti-cheats. Turn them on in the firmware settings.',
  'Wired network at 100 Mbps: try another cable. Gigabit needs all eight wires.']),
 sec('Then test it',[
  S('Run the processor stress test from Hardware Tests for 10 to 30 minutes.',see='It should not freeze or restart, and the hottest temperature should stay under about 90 °C.'),
  S('Run a memory test: Windows Memory Diagnostic (it restarts the computer), or MemTest86 from the ISO Library for a longer test.'),
  S('Run the Health report for drive health, and install every update.')],'steps')],
 systems='Windows, Linux', time='5 minutes, plus testing', level='Needs care', screen='repair', related=['basics-firmware','mk-hardware','mk-iso','mk-updates']),

G('basics-firmware',START,'Opening the firmware settings (BIOS or UEFI)','How to get into a computer\'s firmware settings, and where to find the memory speed profile, Secure Boot, the security chip and virtualization.',[
 sec('Before you change anything',[
  S('If the drive is encrypted with BitLocker, save its recovery key first.',warn='Changing Secure Boot or the security chip makes BitLocker ask for the recovery key at the next start. Use Drive encryption and recovery key in MendKit to save it, and pause protection for one restart.'),
  S('Take a photo of each settings page you change, so you can put it back.')],'steps'),
 sec('Getting in from Windows (any brand)',[
  S('Click Start, Settings, System, Recovery. Beside Advanced startup click Restart now.',see='A blue screen with "Choose an option".'),
  S('Click Troubleshoot, Advanced options, UEFI Firmware Settings, then Restart.',see='The computer restarts straight into its firmware settings. If UEFI Firmware Settings is missing, the computer starts in the older BIOS mode: use the key below instead.')],'steps'),
 sec('Getting in with a key at start-up',[
  'Turn the computer on and tap the key about twice a second until the settings appear.',
  'Custom-built and most desktops: Delete (sometimes F2). Dell, Lenovo laptops, Acer, Asus laptops, Samsung, Toshiba: F2. HP: F10 (or Esc, then F10). Lenovo ThinkPad: F1 or Enter then F1. Microsoft Surface: hold Volume Up while pressing power.',
  'Many boards open in an "EZ mode" summary first. F7 (or Advanced Mode) shows every setting.']),
 sec('Where the usual settings are',[
  'Memory speed profile: called XMP on Intel boards, EXPO or DOCP on AMD boards. Usually on the first page or under Ai Tweaker, OC or Extreme Tweaker. Choose Profile 1.',
  'Secure Boot: under Boot or Security. It needs "CSM" or "Legacy" boot turned off first, and the drive must be GPT.',
  'Security chip (TPM): Intel PTT or AMD fTPM, under Security, Trusted Computing or Advanced. Set it to Enabled or Firmware TPM.',
  'Virtualization: Intel VT-x or Virtualization Technology, AMD SVM Mode, under Advanced or CPU Configuration.']),
 sec('Saving',[
  S('Press F10 (or go to Exit, Save Changes and Reset) and confirm.',see='The computer restarts with the new settings.'),
  S('If it will not start after a memory speed change, the memory is not stable at that speed. Most boards go back to safe settings after three failed starts; otherwise use "Load optimized defaults" (F5 or F9).',tip='A board that restarts on its own several times after a memory change is training the memory. Wait a few minutes before you decide it has failed.')],'steps')],
 systems='Windows and Linux computers', time='10 minutes', level='Needs care', related=['mk-newbuild','mk-encryption','basics-boot','win11-upgrade']),

G('cb-updates',CP,'Chromebooks: updates, model and end of support','Checking a Chromebook is up to date, finding its model, and finding out until when it gets updates.',[
 sec('Check for updates',[
  S('Click the clock at the bottom right, then the gear (Settings).'),
  S('Click About ChromeOS at the bottom of the left column, then Check for updates.',see='"Your Chromebook is up to date", or a download, then a Restart button. Restart when it appears.')],'steps'),
 sec('Until when it gets updates',[
  S('In About ChromeOS, click Additional details.',see='Under Update schedule, a line such as "This device will get automatic software and security updates until June 2031."',tip='After that date it keeps working but gets no more security updates. Banking and school sites may stop supporting it. Google lists every model\'s date on its Chromebook Auto Update policy page.'),
  S('Write the date on the job sheet, so the customer knows how long it has left.')],'steps'),
 sec('Finding the model',[
  'The sticker underneath shows the maker\'s model name and the serial number.',
  'On the screen: type chrome://system in the address bar and look at the "model_name" or "hardware_class" line, or look in About ChromeOS, Additional details.',
  'A school or work Chromebook says "Your device is managed by" at the bottom of the menu by the clock. Only that school or company can remove it.'])],
 systems=ANY, time='5 minutes', level='Easy', related=['cb-powerwash','cb-recovery']),

G('cb-powerwash',CP,'Resetting a Chromebook (Powerwash)','Wiping a Chromebook back to how it came, after backing up the files that are only on it.',[
 sec('Before you start',[
  S('Copy the Downloads folder (My files, Downloads) to a USB stick or Google Drive.',warn='Files in Downloads, Linux files and Android app data are only on the Chromebook. Powerwash deletes them for good. Files in Google Drive stay safe.'),
  S('Make sure the customer knows their Google Account password. They need it to sign in afterwards.'),
  'A school or work Chromebook re-enrols itself after Powerwash; only its organisation can remove that.']),
 sec('Powerwash',[
  S('Sign out. On the sign-in screen, press and hold Ctrl, Alt, Shift and R together.',see='A box titled "Reset this Chrome device".'),
  S('Click Restart, then Powerwash, then Continue.',see='The Chromebook restarts and wipes itself in a few minutes, then shows the welcome screen.'),
  S('Set it up with the customer\'s Google Account. Apps, settings and Drive files come back from the account.')],'steps'),
 sec('If it will not start at all',['Use "Recovering a Chromebook from a USB stick" instead. Powerwash needs ChromeOS to start.'])],
 systems=ANY, time='15 minutes', level='Easy', related=['cb-recovery','cb-updates']),

G('cb-recovery',CP,'Recovering a Chromebook from a USB stick','Reinstalling ChromeOS when the Chromebook says "ChromeOS is missing or damaged" or will not start.',[
 sec('You will need',[
  'Another computer (Windows, Mac, Linux or another Chromebook) with the Chrome browser.',
  'A USB stick or SD card of 8 GB or more. Everything on it is erased.',
  'The Chromebook\'s model: the recovery screen shows it, or use the sticker underneath.']),
 sec('Make the recovery stick',[
  S('On the other computer, open Chrome and add the "Chromebook Recovery Utility" extension from the Chrome Web Store.'),
  S('Open the extension, click Get started, and type the model (or pick the maker and model from the list).',see='It shows the size of the download and asks for the USB stick.'),
  S('Insert the stick, choose it and click Create now.',see='It downloads ChromeOS and writes it to the stick. This takes 10 to 30 minutes.')],'steps'),
 sec('Recover the Chromebook',[
  S('Turn the Chromebook off. Press and hold Esc and Refresh (the circular arrow), then press Power, then let go.',see='"ChromeOS is missing or damaged" or "Please insert a recovery USB stick".',tip='Chromeboxes and tablets have a small recovery button instead: check the maker\'s instructions for the model.'),
  S('Insert the recovery stick.',see='It checks the stick, then installs ChromeOS. It restarts by itself when done.',warn='Recovery erases everything on the Chromebook, including Downloads. If it still starts, back up first and try Powerwash instead.'),
  S('Remove the stick when asked, and set the Chromebook up with the customer\'s Google Account.')],'steps')],
 systems=ANY, time='45 minutes', level='Needs care', related=['cb-powerwash','cb-updates']),

G('phone-iphone-backup',CP,'Backing up an iPhone or iPad','Making a full backup of an iPhone or iPad to iCloud or to a computer, and checking it worked.',[
 sec('To iCloud',[
  S('On the iPhone, open Settings, tap the name at the top, then iCloud, then iCloud Backup.'),
  S('Turn on Back Up This iPhone and tap Back Up Now. Keep it on Wi-Fi and charging.',see='When it finishes, "Last successful backup" shows today\'s time.',tip='If iCloud says there is not enough space, back up to a computer instead (below), or the customer can buy more storage.')],'steps'),
 sec('To a computer',[
  S('Mac: connect the cable, open Finder and click the iPhone in the left column. Windows: install Apple Devices (or iTunes) from the Microsoft Store, connect, and click the phone icon.',see='"Trust This Computer?" on the iPhone: tap Trust and type the passcode.'),
  S('Choose "Back up all of the data on your iPhone to this computer", tick Encrypt local backup and set a password, then click Back Up Now.',warn='Write the backup password on the job sheet and give it to the customer. Without it the backup cannot be restored. Encrypted backups also keep saved passwords, Health data and Wi-Fi.'),
  S('Wait for "Latest backup to this computer" to show today\'s date.',tip='MendKit\'s Phone photos and backups screen lists every iPhone and iPad backup on this computer and how old it is.')],'steps'),
 sec('Check before you erase anything',[
  'The backup date is today, and photos are either in iCloud Photos or copied off (MendKit\'s Phone photos and backups copies them by USB).',
  'WhatsApp keeps its own backup: in WhatsApp, Settings, Chats, Chat Backup, Back Up Now.'])],
 systems=PHONE, time='20 minutes to 2 hours', level='Easy', screen='repair', related=['mk-phone','phone-reset','phone-storage']),

G('phone-android-backup',CP,'Backing up an Android phone','Backing up an Android phone to the Google Account and copying its photos off, before a repair, reset or new phone.',[
 sec('To the Google Account',[
  S('Open Settings, then Google, then Backup (on some phones: Settings, System, Backup).'),
  S('Turn on Backup by Google One and tap Back up now. Keep it on Wi-Fi and charging.',see='A list of what was backed up (apps, call history, contacts, settings, SMS) with today\'s time.'),
  S('Open Google Photos, tap the profile picture, and check "Backup complete".',tip='Photos backed up in "Storage saver" quality are slightly smaller than the originals. To keep the originals, copy them by USB too (below).')],'steps'),
 sec('Copy photos by USB',[
  S('Connect the phone to the computer and unlock it. Pull down from the top, tap the USB notification and choose File transfer.'),
  S('In MendKit, open Phone photos and backups and copy the photos into a folder per month.',see='Photos already copied are skipped, so running it again only copies new ones.')],'steps'),
 sec('Things the backup does not keep',[
  'WhatsApp chats: in WhatsApp, Settings, Chats, Chat backup, Back up.',
  'Files in the Downloads folder and other apps\' own files: copy them by USB.',
  'Samsung phones: Smart Switch (on the phone or a computer) copies almost everything to a new Samsung phone.'])],
 systems=PHONE, time='20 minutes to 1 hour', level='Easy', screen='repair', related=['mk-phone','phone-reset','phone-storage']),

G('phone-storage',CP,'Freeing up space on a phone','Making room on an iPhone, iPad or Android phone without losing photos or messages.',[
 sec('iPhone and iPad',[
  S('Open Settings, General, iPhone Storage.',see='A bar of what uses the space, suggestions such as "Offload Unused Apps", and every app by size.'),
  S('Tap Offload Unused Apps.',tip='Offloading removes the app but keeps its documents and data, so it comes back as it was when it is reinstalled.'),
  S('Tap Photos: if iCloud Photos is on, turn on Optimize iPhone Storage. Otherwise copy the photos off first, then delete large videos.',warn='Photos deleted go to Recently Deleted for 30 days. Only empty that album once the copies are checked.'),
  S('Tap Messages, Review Large Attachments, and delete videos nobody needs.',warn='Do not change Keep Messages (Settings, Messages) to 30 Days or 1 Year unless the customer asks: it deletes every older message and attachment for good, on every device signed in to Messages in iCloud.')],'steps'),
 sec('Android',[
  S('Open the Files by Google app (or Files on Samsung) and tap Clean.',see='Suggestions: junk files, duplicates, large files, old screenshots and apps not used for weeks.'),
  S('In Google Photos, tap the profile picture, then Free up space.',see='It removes only photos and videos already backed up to the Google Account.',warn='Check the backup quality first (Google Photos, profile picture, Photos settings, Backup quality). If it is Storage saver, the copies in the account are smaller than the originals on the phone, and Free up space deletes the originals: copy them to a computer first (MendKit\'s Phone photos and backups).'),
  S('In Settings, Apps, pick a large app such as a browser or social app, then Storage, Clear cache.',warn='Clear cache is safe. Clear storage (or Clear data) signs the app out and deletes what it kept on the phone.')],'steps')],
 systems=PHONE, time='15 minutes', level='Easy', related=['phone-iphone-backup','phone-android-backup']),

G('phone-reset',CP,'Before resetting, selling or giving away a phone or tablet','Signing out properly so the next owner is not locked out by Activation Lock or Google\'s factory reset protection, then erasing it.',[
 sec('Why the order matters',[
  'An iPhone or iPad still signed in to Find My asks for the old owner\'s Apple Account after it is erased (Activation Lock). An Android phone still signed in to Google asks for the old Google Account (factory reset protection). Neither can be bypassed by a repair shop.',
  'So: back up, sign out, then erase.']),
 sec('iPhone and iPad',[
  S('Back up first (see "Backing up an iPhone or iPad").'),
  S('If an Apple Watch is paired, unpair it in the Watch app first.'),
  S('Open Settings, General, Transfer or Reset iPhone, Erase All Content and Settings.',see='It asks for the passcode, then the Apple Account password to turn off Find My and Activation Lock. Then it erases the phone.',tip='If the customer has forgotten the Apple Account password, they can reset it at iforgot.apple.com before you start.'),
  S('Check it shows the Hello screen. Remove the SIM, and tell the customer to remove the device from their Apple Account device list.')],'steps'),
 sec('Android',[
  S('Back up first (see "Backing up an Android phone").'),
  S('Open Settings, Passwords and accounts (or Accounts), tap each Google account and tap Remove account. On Samsung, also remove the Samsung account.',see='Once no Google account is listed, factory reset protection is off.'),
  S('Open Settings, System, Reset options, Erase all data (factory reset).',see='The phone restarts and erases itself, then shows the welcome screen.'),
  S('Remove the SIM and any memory card.')],'steps'),
 sec('If a phone is already locked',[
  'iPhone: the previous owner can remove it at icloud.com/find (All Devices, choose it, Remove This Device). With the original receipt, Apple can remove Activation Lock.',
  'Android: the phone must be set up with a Google Account that was on it before the reset. The previous owner signs in on the setup screen. If they cannot be reached, only the phone\'s maker can help, with proof of purchase.'])],
 systems=PHONE, time='20 minutes', level='Needs care', related=['phone-iphone-backup','phone-android-backup','mk-phone']),
]
