from lib import *
from toollib import tool
# Guides for the drives and USB kits: Recover deleted files, Image a failing drive, the SSD upgrade assistant,
# the MendKit Rescue USB and the Windows install USB. Written for the shop owner and the technician.
MK='Using MendKit'
ALL='Windows, macOS, Linux'
OPEN='Tick Technician mode at the bottom left, click Backup & Erase in the menu, and scroll to "Drives and USB kits". (The same cards are in the ISO Library, and every one is in the Search everything box at the top left.)'

GUIDES=[
G('mk-recover',MK,'Recover deleted files','Getting back deleted photos and documents, an emptied Recycle Bin or a formatted memory card: the quick places first, then a deep search of the drive, card or a disk image.',[
 sec('Right away',[
  S('Stop using the drive the files were on.',warn='Every file saved to it from now on can overwrite what you want back: downloads, installs, updates, even web browsing. For a memory card or USB drive, take it out and keep it aside.'),
  'Have a second drive ready for the recovered files, such as a USB drive with at least as much free space as the files you are looking for. MendKit refuses to save them on the drive being searched, including another partition of the same drive.',
  'If the drive clicks, is very slow, or MendKit says it is failing, image it first (see "Image a failing drive") and search the image instead.']),
 sec('Look in the quick places',[
  S('Tick Technician mode at the bottom left, open Repair, and click Open beside Recover deleted files.',see='Look here first lists the places on this computer where a deleted file may still be whole, with its name and folder.'),
  S('Recycle Bin or Trash: click the open button, find the file, then right-click it and choose Restore (Windows and Linux) or Put Back (Mac).'),
  S('Previous Versions (Windows): open the folder the file was in, right-click an empty part of the window, choose Properties, then the Previous Versions tab. Pick a date and click Open, then copy the file out.',tip='MendKit shows how many saved copies there are when it runs as administrator. None saved means this will not help.'),
  S('File History (Windows), Time Machine (Mac) or Timeshift (Linux): plug the backup drive in, open it with the button, go back to a date when the file was there and restore it.'),
  S('OneDrive, iCloud Drive or Google Drive: deleted files stay in the online recycle bin for about 30 days. Sign in on the website and look there.')],'steps'),
 sec('Search the drive',[
  S('On Windows, choose the tool: Windows File Recovery (free, by Microsoft) or PhotoRec (free, open source). Click Install beside one that is not installed yet.',tip='Windows File Recovery reads an NTFS drive\'s own file table first, so recently deleted files usually come back with their names and folders. PhotoRec searches by content everywhere and also reads disk images. On a Mac and Linux, PhotoRec is used.',warn='If the files were on the drive Windows runs from, installing anything writes to it. For very important files, connect the drive to another computer, or start this one from the Technician USB.'),
  S('Under 1, choose where the files were: a drive, a memory card, or "A disk image" made by Image a failing drive.',see='A box appears when something would write to the chosen drive (it is the drive the computer runs from, or MendKit itself is on it).',tip='A drive marked "SSD inside the computer" gives a low chance: SSDs wipe deleted space within minutes.'),
  S('Under 2, tick the kinds of files to look for.',tip='Photos and Documents are ticked to start with. Everything finds many more files and takes longer.'),
  S('Tick "The drive or card was formatted" only if it was, or if the computer says it needs formatting.',see='PhotoRec then searches all of the drive, not only its free space; Windows File Recovery uses its extensive mode. FAT and exFAT cards and sticks always use extensive mode.'),
  S('Under 3, click Choose a folder and pick a folder on a different drive.',warn='MendKit refuses a folder on the drive being searched, or on another part of the same physical drive, because writing there can overwrite the files being recovered.'),
  S('Click Start searching.',see='On Windows, restart MendKit as administrator first. On a Mac or Linux, MendKit asks for your password. The bottom panel counts the files found so far.',tip='A memory card takes a few minutes; a large hard drive can take several hours. Cancel stops it, and files found up to then are kept. If the drive\'s own health record says it is failing, MendKit stops first and offers to image it.'),
  S('When it finishes, click Open the recovered files.',see='A folder called "Recovered files" with the date. PhotoRec\'s results are sorted into Photos, Documents, Videos, Music and Other; Windows File Recovery keeps the original folders where it can.')],'steps'),
 sec('Going through the results',[
  'The results screen says how many files came back and of what kind. The same line goes into the customer report and the job report.',
  'With a content search (PhotoRec, or Windows File Recovery on a card or formatted drive), file names and folders are usually lost: files have new names such as f0012345.jpg. Use the picture view in File Explorer or Finder to look through photos quickly.',
  'Some files will be old, from long before, or only partly readable because part of them was overwritten. That is normal.',
  'Copy the ones the customer wants to their usual folder. The rest can be deleted.',
  'On a Mac, the built-in drive is encrypted and clears deleted space, so only Time Machine or iCloud can bring files back from it. The search is for USB drives, memory cards and disk images.']),
 sec('When to stop',['If the drive clicks, is not seen at all, or the files are valuable and the search finds nothing, stop. A drive that is failing gets worse every time it runs. Image it, or send it to a professional data recovery service.'])],
 systems=ALL, time='10 minutes to several hours', level='Takes care', screen='repair', related=['mk-image-failing','testdisk','mk-old-drive','mk-copy-check']),

G('mk-image-failing',MK,'Image a failing drive','When a drive is failing: copy everything that can still be read to an image on another drive first, then recover files from the image, never from the failing drive again.',[
 sec('Why image first',[
  'A failing drive can stop working for good at any time, and every hour it runs can make it worse. A disk check that repairs, defragmenting, a full virus scan or a backup that reads every file twice can be the last thing it does.',
  'So MendKit reads each drive\'s own health record (SMART). When a drive reports that it is failing, the Dashboard says so, and MendKit asks before any heavy job on it: Image this drive first, or Carry on anyway. Carrying on is remembered for 30 minutes for that drive.',
  'GNU ddrescue (free, open source) copies the easy parts first and skips the damaged areas, then goes back for them. A map file records what has been read, so the copy can stop and carry on later, even after a restart.']),
 sec('Before you start',[
  S('Have a second drive with more free space than the whole failing drive (not only its files): an image is the size of the drive.'),
  S('On Windows, use the MendKit Rescue USB: ddrescue does not run on Windows. Start the computer (or another one with the failing drive connected by a USB adapter) from the stick. On a Mac or Linux, install ddrescue from Tools if MendKit asks.',tip='Do not image the drive the computer is running from while it runs: MendKit refuses and says to use the Rescue USB, so nothing writes to it during the copy.'),
  S('Do not run disk checks, repairs or scans on the failing drive before it is imaged.')],'steps'),
 sec('Make the image',[
  S(OPEN+' Click Image a failing drive.',see='Every drive with its health. A failing drive is marked in red with the reason, such as sectors it can no longer read.'),
  S('Under 1, choose the failing drive.'),
  S('Under 2, choose "To an image file on another drive" and click Choose a folder on a different drive.',see='MendKit names the image and its map after the drive\'s model and serial number, so the same drive always resumes the same copy. It refuses a folder on the failing drive itself, and says if the chosen drive is too small.'),
  S('Click Pass 1: copy the readable parts.',see='The bottom panel shows how much has been read and how much is bad, every few seconds. It can take hours for a large drive.',tip='Cancel stops it safely: the map is saved. Clicking Pass 1 again carries on where it stopped.'),
  S('When pass 1 finishes, click Pass 2: go back for the hard parts.',see='ddrescue retries each bad area three times. On a badly damaged drive this is slow; you can stop it once the readout stops improving.'),
  S('Read the readout.',see='For example: "Read 99.98% of the drive (500 GB of 500 GB). Bad: 96 kB in 12 areas could not be read." It is in the results, the customer report and the job report.')],'steps'),
 sec('Recover from the image',[
  S('On Linux and the Rescue USB, click Open an image read-only, then Copy files from it: Migrate, Copy from an old drive, choosing the folder MendKit shows.',tip='The image is opened read-only: nothing writes to it either.'),
  S('On a Mac, Open an image read-only shows its volumes in the Finder (Mac and FAT drives; NTFS needs Linux or the Rescue USB).'),
  S('For deleted files, click Search an image for deleted files: Recover deleted files with "A disk image" chosen. This works on Windows too.'),
  S('Read a map file shows the readout of any ddrescue map, for example one made on the Rescue USB, back on Windows.')],'steps'),
 sec('Straight onto a replacement drive',[
  'For a drive being replaced anyway, ddrescue can copy straight onto the new drive instead of into a file. Choose "Straight onto a replacement drive", pick it (only drives at least as large are listed, never the system drive), and type ERASE.',
  S('MendKit checks the drive is still the same one (model, size, serial) just before it writes.',warn='Everything on the replacement drive is replaced. Getting the two drives the wrong way round would destroy what you are trying to save: check the model and serial in the list against the drives\' labels.')]),
 sec('Take care',['If the drive clicks, grinds or is not seen at all, stop: a professional lab can open it in a clean room, and every attempt here lowers their chance.','Keep the failing drive aside, unchanged, until the customer has their files back and has checked them.'])],
 systems=ALL, time='1 hour to a day', level='Needs care', screen='drive', need=['A drive with more free space than the whole failing drive','On Windows: the MendKit Rescue USB'], related=['mk-rescue-usb','mk-recover','ddrescue','mk-old-drive','smartmontools']),

G('mk-ssd-upgrade',MK,'SSD upgrade: from a hard disk to an SSD','Moving a computer to a new SSD, by cloning the old drive with Rescuezilla or by installing Windows fresh and migrating, with checks before and after.',[
 sec('What it does',[
  'MendKit checks both drives (health, sizes, space used, how the old drive is laid out, BitLocker), chooses the way to do it, lists the steps, and checks the result on the new drive.',
  'Clone: Rescuezilla (free, from the ISO Library) copies the old drive onto the SSD exactly, partition by partition. MendKit chooses it when the old drive is healthy and every partition fits on the SSD as it is.',
  'Fresh install and migrate: Windows is installed fresh on the SSD (with a Windows install USB), then MendKit\'s migration brings the files and settings across from the old drive. MendKit chooses it when the old drive is failing (a clone stops at read errors), the SSD is smaller than where the old partitions end (cloning tools copy partitions at their size), or you say the old installation is not worth keeping.',
  'MendKit itself writes nothing to either drive here. Rescuezilla does the clone, with its own confirmation.']),
 sec('Check and plan',[
  S('Connect the SSD: in a second slot, or with a USB adapter or enclosure.'),
  S(OPEN+' Click SSD upgrade assistant.',see='The old drive (the one this system runs from) and a list of the other drives.'),
  S('Choose the new SSD. Tick "The old Windows is not worth keeping" if it is slow, full of leftovers or was infected.'),
  S('Click Check both drives.',see='The checks, worst first, then the way MendKit chose and the steps for it. "Stop" lines (too small, faulty, BitLocker locked) say what to do first.')],'steps'),
 sec('Clone with Rescuezilla',[
  S('If BitLocker is on, save the recovery key and pause protection (Drive encryption screen) first.',warn='A clone of a BitLocker drive asks for the recovery key at its first start if protection was not paused.'),
  S('Put Rescuezilla on the Technician USB (ISO Library), start the computer from the stick with both drives connected, and choose Clone.'),
  S('Choose the source and destination exactly as MendKit names them: model, size and serial number.',warn='The destination is erased. The serial numbers in MendKit\'s steps are how to tell two drives of the same size apart.'),
  S('When it finishes, shut down, put the SSD in place of the old drive (or first in the start-up order), and start Windows.'),
  S('If the SSD is larger, give the extra space to Windows: Disk Management, right-click C:, Extend Volume.',tip='If the recovery partition sits between C: and the free space, Extend Volume is greyed out. Microsoft\'s steps: reagentc /disable, delete the recovery partition, extend C:, make a new recovery partition and reagentc /enable. Or leave the space as a separate drive.')],'steps'),
 sec('Fresh install and migrate',[
  S('If the old drive is failing, image it first (Image a failing drive).'),
  S('Make a Windows install USB (see that guide), with the drivers from this computer if it needs any to see the SSD.'),
  S('Fit the SSD, start from the install USB and install Windows on the SSD. Keep the old drive aside, untouched.'),
  S('Connect the old drive (or open its image) and use Migrate, Copy from an old drive, to bring the files and settings across.')],'steps'),
 sec('Check the new drive',[
  S('Start from the SSD, open the SSD upgrade assistant and click Check the new drive.',see='Whether the computer started from the new drive, TRIM is on, the partitions are aligned, the recovery environment is set up, BitLocker is back on if it was before, and any unused space. The results go into the customer report and the job report.'),
  S('Fix what it lists: each line says how (for example, as administrator: fsutil behavior set DisableDeleteNotify 0 to turn TRIM on).'),
  S('Keep the old drive as a spare backup until the customer has checked their files, then erase it (Backup & Erase) or hand it back.')],'steps')],
 systems=ALL, time='1 to 3 hours', level='Takes care', screen='drive', need=['The new SSD','A USB adapter or a second slot','The Technician USB (Ventoy) with Rescuezilla'], related=['mk-windows-usb','mk-image-failing','mk-encryption','mk-old-drive','mk-iso']),

G('mk-rescue-usb',MK,'MendKit Rescue USB','A USB stick that starts a computer that will not start, with MendKit on it: copy files off, test drives and memory, image a failing drive, scan for malware and read the Windows settings, with the internal drive read-only.',[
 sec('What goes on it, and why SystemRescue',[
  'The Rescue USB is your Technician USB (Ventoy) with three more things: SystemRescue, a small official Linux system to start the computer from; MendKit for Linux (the AppImage); and a small starter that opens MendKit by itself.',
  'Why SystemRescue: it is free and official, about 1 GB, starts on new (UEFI) and older (BIOS) computers, is supported by Ventoy, and already holds the tools the rescue work needs without internet: ddrescue, smartmontools, memtester, PhotoRec, ntfs-3g and BitLocker support. It also has everything MendKit for Linux needs to run.',
  'What it does not do: start with Secure Boot on (turn Secure Boot off for the rescue session, see below), or scan for malware without internet (ClamAV and its signatures are downloaded when needed).',
  'Nothing large is hosted by MendKit: you download SystemRescue from its own site, and MendKit for Linux comes from MendKit\'s releases, checked against its published SHA-256.']),
 sec('Build it',[
  S('Put Ventoy on a USB stick of 32 GB or more if it does not have it yet (see the Ventoy guide).',warn='Installing Ventoy erases the stick once. After that, adding to it never erases anything.'),
  S(OPEN+' Click Rescue USB.'),
  S('Click Choose the stick and choose the top of the Ventoy stick.',see='"Ventoy found" beside it.'),
  S('Click Open the download page, download the newest SystemRescue ISO (amd64), then click Choose the ISO.',tip='Show its SHA-256 lets you compare the file with the checksum on SystemRescue\'s download page.'),
  S('Check the list of what goes on the stick, then click Build the Rescue USB.',see='The ISO is copied, MendKit for Linux is copied or downloaded and checked, and the starter and Ventoy\'s settings are added. Your own Ventoy settings are kept; a copy of the old settings file is saved beside it.')],'steps'),
 sec('Use it',[
  S('If the computer\'s drive uses BitLocker, have the recovery key ready.',tip='Turning Secure Boot off makes Windows ask for the BitLocker key at its next start. The key is in the customer\'s Microsoft account (account.microsoft.com/devices/recoverykey), on a printout, or with their company\'s IT.'),
  S('Turn Secure Boot off in the firmware settings (see "Starting from a USB stick"), plug the stick in and start from it.'),
  S('In the Ventoy menu choose the SystemRescue ISO, then its first entry.',see='After about 10 seconds the desktop starts by itself, and MendKit opens in Rescue mode. Press Ctrl+C at the countdown to stay at the text prompt.'),
  S('In MendKit Rescue, open the partition you need: Open read-only.',see='The drive is set read-only in the system itself before it is opened, so nothing on it can change, even by mistake.'),
  S('Then choose what to do: Copy files off (Migrate, Copy from an old drive), Test the drives, Test the memory, Image a failing drive, Scan for malware, or Read the Windows details.',tip='The results are saved in MendKit\'s reports for this session; save the customer report onto another drive before you shut down, because the rescue system keeps nothing after a restart.'),
  S('Turn Secure Boot back on afterwards.')],'steps'),
 sec('BitLocker drives',[
  'A drive locked by BitLocker shows as BitLocker. Its files cannot be read without its 48-digit recovery key: there is no way around that.',
  S('Type the recovery key in the box beside the drive and click Unlock read-only.',see='MendKit opens it with cryptsetup\'s BitLocker support, read-only. The key goes straight to cryptsetup and is never shown, logged or saved.',tip='dislocker, also on SystemRescue, is another way to open BitLocker drives by hand.')]),
 sec('If MendKit does not start by itself',[
  'At the text prompt, type startx and press Enter to start the desktop. If the desktop opens but MendKit does not, open a terminal and type mendkit-rescue.',
  'If that says the MendKit folder was not found, check the stick is plugged in directly (not through a hub), and that it has the MendKit folder at its top.',
  'The starter writes what happened to /tmp/mendkit-rescue.log.']),
 sec('Repairs',[S('To repair a drive (a disk check, deleting malware), click Open for repair and confirm.',warn='The drive can then be written to. On a failing drive, image it first; copy the customer\'s files off before any repair.')])],
 systems=ALL, time='20 minutes to build', level='Takes care', screen='drive', need=['A USB stick of 32 GB or more with Ventoy','The SystemRescue ISO','Internet, to download MendKit for Linux and for malware signatures'], related=['ventoy','basics-boot','mk-image-failing','mk-old-drive','mk-encryption']),

G('mk-windows-usb',MK,'Windows install USB with an answer file','A Windows 10 or 11 install stick that answers Setup\'s questions for you: the account, region, keyboard, time zone, no privacy questions, fewer suggested apps, drivers from the old computer, and your setup profile at the first sign-in.',[
 sec('What it does and does not do',[
  'MendKit writes an answer file (autounattend.xml) from your choices and puts it on the stick with Microsoft\'s Windows files. Setup reads it by itself.',
  'It never chooses or erases a disk. Setup always stops at "Where do you want to install Windows?" so you pick the drive.',
  'The answer file is checked against the settings Windows Setup expects before it is written. Show the answer file lets you read it (a password shows as hidden).']),
 sec('Get the ISO',[
  S(OPEN+' Click Windows install USB.'),
  S('Click Windows 11 download page (or Windows 10), download the ISO from Microsoft, then choose it.',see='MendKit checks it is Windows installation media, reads its language, and says if its install image is over 4 GB (most Windows 11 ISOs are).')],'steps'),
 sec('Your choices',[
  S('Account: a local account with the customer\'s name, where the customer chooses the password at the first sign-in (the usual shop choice), or a password you type, or the customer signs in with a Microsoft account during setup (needs internet).',warn='A password typed here is stored in the answer file in Windows\' own encoding, which only hides it from a glance. Remove the stick\'s answer file or erase the stick after the install.'),
  S('Region, keyboard and time zone. The keyboard follows the region; change it if the customer uses another.'),
  S('Skip the licence, OEM and privacy questions: the optional data settings are left off.'),
  S('Fewer suggested apps: stops Windows installing "suggested" consumer apps by itself, as far as Windows allows. Home and Pro still come with their built-in apps; Remove preinstalled apps takes those off afterwards.'),
  S('Edition: let Setup choose (it uses the key stored in the computer, if any), or Home or Pro.',tip='Microsoft\'s generic keys only choose the edition; they do not activate Windows. A computer whose firmware key is for Home will not activate Pro.'),
  S('Windows 11 on unsupported hardware: skips the TPM, Secure Boot, memory and processor checks.',warn='Microsoft does not support it: updates, including security updates, may be withheld, and a later version may refuse to install. Processors without SSE4.2 and POPCNT cannot run Windows 11 24H2 at all. MendKit asks again before it makes such a stick.'),
  S('At the first sign-in, run: one of your setup profiles.',see='A portable MendKit and the profile go on the stick. Setup copies them to C:\\MendKit, and at the first sign-in MendKit shows what the profile installs and changes and runs it after a one-minute countdown.'),
  S('Drivers from the old computer: choose its MendKit driver backup (System information, Driver backup, on the old computer).',see='Only the storage and network controller drivers are offered: the ones Setup may need to see the drive or get online.')],'steps'),
 sec('Write the stick',[
  S('Technician USB (Ventoy): nothing is erased. Choose the Ventoy stick; the ISO goes on as it is and Ventoy hands Setup the answer file.',tip='Ventoy offers the answer file for 10 seconds when the ISO starts. With Secure Boot on, Ventoy needs its key enrolled once per computer (see the Ventoy guide). If Setup shows no drive, click Load driver and open the stick\'s MendKit-Setup folder for this kit. Each kit\'s answer file (with any password you typed) stays on the Technician USB as another choice: delete its mendkit-kit file in ventoy\\script and its MendKit-Setup folder when the install is done.'),
  S('Dedicated stick: erases it. Choose the stick (only USB sticks and memory cards of 8 GB or more are listed, never the system drive or a drive MendKit or the ISO is on) and type ERASE.',see='One FAT32 partition, which starts with Secure Boot on every UEFI computer. An install image over 4 GB is split into pieces Setup reads as one. Drivers go in $WinPEDriver$, which Setup loads by itself. On Windows the stick also starts older (BIOS) computers.',warn='MendKit checks the stick is still the same one (number, size, model, serial) twice, the last time just before it erases. Everything on it is destroyed.'),
  S('On a Mac or Linux, install wimlib from Tools first if the ISO\'s install image is over 4 GB.'),
  S('Click Make the install USB.',see='Each step in the bottom panel, then the result: the files were checked on the stick.')],'steps'),
 sec('Install',[
  S('Start the computer from the stick (see "Starting from a USB stick").'),
  S('Setup asks only which drive to install on. Choose it, and delete old partitions only if you mean to.',warn='Deleting a partition destroys what is on it. Copy the customer\'s files off first.'),
  S('When the desktop appears, MendKit opens by itself if you chose a setup profile.'),
  S('Then unplug the install stick, and keep it out of other computers.',warn='Windows looks for an answer file at the top of a USB stick by itself. Left in another computer that is being reset (Reset this PC) or set up, it could give that computer the account and first sign-in steps meant for this one. It never chooses or erases a drive.')],'steps')],
 systems='Windows (best), macOS, Linux', time='30 minutes plus the download', level='Takes care', screen='drive', need=['A Windows ISO from Microsoft','A USB stick of 8 GB or more, or the Technician USB (Ventoy)'], related=['mk-setup','basics-boot','ventoy','rufus','mk-debloat','mk-ssd-upgrade']),

tool('wimlib','Splits a Windows install image over 4 GB so it fits a FAT32 USB stick.',
 ['wimlib is a free, open-source toolkit for Windows image (WIM) files. MendKit uses one of its commands, wimlib-imagex split, when it makes a Windows install USB on a Mac or Linux.'],
 ['The Windows ISO\'s install.wim is over 4 GB (most Windows 11 ISOs) and you are making a dedicated install stick on a Mac or Linux. On Windows, MendKit uses Microsoft\'s DISM instead.'],
 [S('You do not need to run it yourself: Windows install USB calls it.'),
  S('To split an image by hand: wimlib-imagex split install.wim install.swm 3800',see='install.swm, install2.swm and so on, each under 4 GB. Windows Setup reads them as one when they are in the sources folder.')],
 time='A few minutes', level='Easy', ui='cli', related=['mk-windows-usb','rufus','ventoy']),
]
