from lib import *
# Guides for the security tools: virus removal, the full uninstaller, sign-in help and network tools. Written for an
# owner fixing their own computer and for a technician at the bench.
MK='Using MendKit'
ALL='Windows, macOS, Linux'
OPEN=lambda name: S(f'Open MendKit and tick Technician mode at the bottom left. Click Repair, scroll to "Cleanup and recovery" and click Open beside {name}.', tip=f'Or type {name.split()[0].lower()} in the search box at the top of MendKit.')

GUIDES=[
G('mk-virus-removal',MK,'Virus removal: one guided job for an infected computer','Every step of a malware clean-up in order: a safety point, what starts with the computer, the built-in scanner, second opinions, remote access programs, hijacked settings and the browsers, then a before-and-after summary for the job report and the customer.',[
 sec('What the job does, in order',[
  'Windows: 1. a restore point; 2. what runs and starts (startup programs, scheduled tasks, services and hidden WMI tasks), with anything suspicious marked; 3. Microsoft Defender: new definitions and a full scan; 4. the Defender offline scan, which restarts the computer (off unless you tick it); 5. Malwarebytes; 6. AdwCleaner; 7. ESET Online Scanner (off unless you tick it); 8. remote access programs; 9. hijacked settings; 10. browser cleanup; 11. the before-and-after summary.',
  'Mac: a Time Machine local snapshot, launch agents and daemons and cron jobs, XProtect and Gatekeeper, a ClamAV scan of the places malware hides, remote access, hijacked settings, browser cleanup and the summary.',
  'Linux: a Timeshift snapshot where Timeshift is set up, autostart programs, systemd services, cron jobs and preloaded libraries, ClamAV, rkhunter, remote access, hijacked settings, browser cleanup and the summary.',
  'MendKit never uses anything from Kaspersky. Second opinions come from Malwarebytes, AdwCleaner (also by Malwarebytes) and ESET.']),
 sec('Before you start',[
  S('Ask the owner what happened: a pop-up that said to call a number, a program someone asked them to install, slowness, adverts everywhere, a browser home page that changed. Note it in the check-in.',tip='If someone was given remote access or card details, the owner should call the bank today, whatever the scans find.'),
  S('Plug in the charger and connect to the internet. The full scan and the second opinions take from 30 minutes to a few hours.'),
  S('On Windows, click Restart as administrator on the Dashboard first, so the scans and removals do not stop to ask.')],'steps'),
 sec('Run the job',[
  OPEN('Virus removal'),
  S('Read the plan. Untick a step to leave it out (for example the offline scan when the owner cannot wait), then click Start the job.',see='The steps in order. The first one waiting has its own button; the others wait their turn.'),
  S('For each step, click its button, read the question and click Yes, run it.',see='The panel at the bottom shows what is happening. When a step finishes it shows what it found, and the next step opens.',warn='Nothing runs without its question. If a step should not run, click Skip this step and say why in a few words ("Customer declined", "Another antivirus is installed"): the reason goes into the report.'),
  S('Malwarebytes and ESET Online Scanner open in their own windows. Scan there and quarantine what they find there, then come back and click Read Malwarebytes\' report or Record ESET\'s results.',tip='MendKit installs Malwarebytes from the official source if it is missing. ESET\'s scanner is downloaded from ESET and opened only if Windows shows it is signed by ESET. For ESET, type the number of detections and what they were; Malwarebytes\' reports are read from its own folder.'),
  S('AdwCleaner (installed from the official source if missing) scans from MendKit, which shows what it found. Click Quarantine what AdwCleaner found and Yes, quarantine to let AdwCleaner move all of it into its own quarantine.',tip='Close the browsers first. Some items finish at the next restart; AdwCleaner\'s Quarantine screen can put any of them back.'),
  S('Remote access programs, Hijacked settings and Browser cleanup each scan in place. Tick what to remove or put back, then confirm. They are the same tools as in Repair, so their changes are in the Undo Center.'),
  S('Last, click Write the before-and-after summary.',see='What started with the computer before and after, what was found, what was removed or quarantined, what was left and why, and which steps were skipped. It is saved in Reports, goes into the job report of the open check-in, and into the customer report (Save customer report, PDF).')],'steps'),
 sec('The offline scan (Windows)',[
  S('It catches malware that hides while Windows is running. Tick it in the plan, run the full scan first, then click Restart into the offline scan and Yes, restart now.',warn='The computer restarts at once with no further warning, and scans for about 15 minutes before Windows starts. Save and close everything first.'),
  S('When Windows is back, sign in, open MendKit and Virus removal again. Click Read the offline scan result.',see='What the offline scan found, read from Defender\'s history. The job continues from where it was.')],'steps'),
 sec('Quarantine, not delete',[
  'Every tool is used in the way that keeps a copy: Defender, Malwarebytes, AdwCleaner and ESET quarantine what they find. ClamAV only reports; ticking its findings moves them to MendKit\'s quarantine, which the Undo Center can put back.',
  'Something removed by mistake: restore it from the tool that quarantined it (Windows Security, Protection history; Malwarebytes, Detection history; AdwCleaner, Quarantine), or from the Undo Center for anything MendKit moved.',
  'rkhunter and the Mac checks only report: each warning says what to look at by hand. rkhunter often warns about changed system files after updates; those are not infections.']),
 sec('After the job',[
  'The summary\'s last line is for the owner: from another device known to be clean, change the email password and the passwords of any bank or shop used on this computer, and turn on two-step verification.',
  'If anything is still marked suspicious, check it with the owner. Turn off what nobody knows in Startup items (Repair).',
  'Abandon this job clears MendKit\'s own record of the job. Nothing on the computer is changed.'])],
 systems=ALL, time='1 to 3 hours, mostly waiting', level='Takes care', need=['Technician mode','An internet connection','The charger plugged in'], screen='repair', related=['remote-audit','mk-hijack','mk-browsers','malwarebytes','adwcleaner','clamav','rkhunter','mk-job','mk-undo']),

G('mk-uninstaller',MK,'Uninstall a program completely, with its leftovers','Runs a program\'s own uninstaller, then finds what it left behind (folders, registry keys, startup entries, scheduled tasks, services, firewall rules and shortcuts) and moves the clear leftovers to a quarantine kept for 30 days.',[
 sec('How it works on each system',[
  'Windows: the list comes from the same place as Settings, Apps: each program with its size, maker and the date it was installed. The program\'s own uninstaller runs first, with the same time limits and Cancel as the remote access audit. Then MendKit looks for leftovers the way Migrate finds a program\'s parts: its folder, its folders in AppData and ProgramData, registry keys under its maker and name, values pointing into its old folder, shortcuts, scheduled tasks, services and firewall rules.',
  'Mac: an app that has its own uninstaller uses it; otherwise the app goes to the Trash. Leftovers are looked for in your Library folders (Application Support, Caches, Preferences, Containers, Saved Application State, Logs, launch agents) under its name and its bundle id.',
  'Linux: the package manager removes it (apt, dnf, pacman or zypper), or flatpak or snap. Leftovers are its folders in ~/.config, ~/.local/share, ~/.cache and ~/.var/app.']),
 sec('Remove a program',[
  OPEN('Uninstall a program completely'),
  S('Find the program: type part of its name in the search box, or sort by size or install date.',see='Each program with its size, maker and install date. Grey labels warn: "this account only" (installed for one account), "other programs may need it" (a runtime such as Visual C++ or .NET), "security software" and "driver or maker\'s tool".',tip='On Windows, click Restart as administrator on the Dashboard first. A program installed for one account only is removed from that account, without administrator rights.'),
  S('Click Uninstall beside it, read the question and click Yes, uninstall it.',see='The program\'s own uninstaller opens. Answer its questions as you would normally. MendKit waits for it to finish.',warn='Only the program you chose is removed. If the uninstaller offers to remove other programs, untick them there.'),
  S('When it has finished, click Scan for leftovers.',see='What it left behind, in groups. Only clear leftovers are ticked; each line says why it is or is not ticked.'),
  S('Check the ticks, then click Move the ticked leftovers to the quarantine and Yes, move them.',warn='Folders in AppData can hold the owner\'s own work (saved files, game saves). Ask before moving one.')],'steps'),
 sec('What is never ticked',[
  'Anything another installed program also uses: a maker\'s key or folder used by its other products, files listed as shared DLLs, and common folders (Program Files, AppData, Common Files, the Windows folder).',
  'Runtimes, Windows parts and updates (marked in MendKit\'s program kinds list): other programs need them.',
  'Drivers are listed but never removed: use Device Manager or the maker\'s own removal tool. Security software often has its own removal tool that removes its drivers too.',
  'Folders and registry keys named after the maker rather than the program (AppData\\Adobe, HKCU\\Software\\Adobe): other programs by the same maker keep their settings there. The line names the maker\'s other program when one is installed.',
  'Leftovers in the quarantine and other records stay with the computer they were made on: MendKit run from a USB stick never offers one customer\'s leftovers on the next customer\'s computer.']),
 sec('Put leftovers back',[
  S('Open Undo Center. Under "Leftovers in the quarantine", click Put back beside the program and Yes, put them back.',see='Folders go back where they were; registry keys are imported from the copy saved before they were removed; scheduled tasks and firewall rules are recreated.'),
  'Something new at the same place is never replaced: that item stays in the quarantine and the log says so.',
  'The quarantine is kept for 30 days, then deleted. On Windows it is in ProgramData\\MendKit\\Quarantine (or a MendKit Quarantine folder on the drive the program was on), so it never needs to be copied across drives.'],'steps'),
 sec('Separate from updates',[
  'Updating apps never uninstalls anything. The uninstaller is a separate screen with its own question, and MendKit\'s tests check that the update code cannot reach it.'])],
 systems=ALL, time='5 to 15 minutes', level='Takes care', need=['Technician mode','Administrator rights for programs installed for every account'], screen='repair', related=['revo','bcu','mk-undo','mk-programs']),

G('mk-signin-help',MK,'Sign-in help: an owner locked out of their computer or account','Legitimate ways back in for the owner: Microsoft and Apple account recovery, resetting a local account\'s password from another administrator account, a password reset disk, and a spare administrator account. The owner\'s confirmation is recorded first.',[
 sec('What MendKit does and does not do',[
  'It uses the methods the system provides to an administrator, with the owner\'s permission: the account provider\'s own recovery pages, a reset from another administrator account (Windows, Linux), System Settings on a Mac, and Windows\' own reset disk wizard.',
  'It never breaks into an account: no password cracking, no tools that get past the sign-in screen from a USB stick, nothing that reads password hashes.',
  'Passwords are never stored or written to a log. A new password goes straight to Windows or chpasswd and the boxes are cleared afterwards.']),
 sec('First: which kind of account?',[
  S(OPEN('Sign-in help')['t'],see='Accounts on this computer, each marked local, Microsoft account, or work or school account. The account signed in now is marked.'),
  'Microsoft account (an email address at the sign-in screen): its password belongs to Microsoft. Use "Recover a Microsoft account" below; resetting it on the computer is not possible.',
  'Work or school account: its organisation\'s IT department resets it.',
  'Local account: an administrator on this computer can reset it, as below.']),
 sec('Recover a Microsoft account or Apple Account',[
  S('Click the recovery page for the provider. It opens in the browser.',see='Microsoft: account.live.com/password/reset. Apple: iforgot.apple.com. Each lists what the provider asks for.'),
  S('Use a phone number or email address on the account, or the authenticator app, if the owner still has one.'),
  S('Microsoft\'s recovery form is for when none of those work. Fill it in on a device and at a place the owner has used before, with as much detail as possible (old passwords, subjects of recent emails, contacts). Microsoft replies within 24 hours, to an email address the owner can read.',tip='The form can be sent up to two times a day. If two-step verification is on and every way to verify is lost, Microsoft cannot help: a new account is the only way.')],'steps'),
 sec('Reset a local account\'s password (Windows and Linux)',[
  S('Sign in with another administrator account (or ask the owner to) and open Sign-in help. On Windows, click Restart as administrator on the Dashboard first; on Linux, MendKit asks for the administrator password when it resets.',warn='MendKit does not reset the account it is running in. To change that one, press Ctrl+Alt+Delete and choose Change a password (Windows) or run passwd in Terminal (Linux).'),
  S('Choose the account and click Reset its password.'),
  S('1. Record the owner\'s confirmation: their full name, how you checked the computer is theirs (photo ID, proof of purchase, known customer, a written request for a business computer), and your name. Click Record the confirmation.',see='It is kept in the job record for 12 hours. Without it the reset is refused.',warn='Do not type passwords here: the confirmation is kept.'),
  S('2. Tell the owner what becomes unreadable.',see='On Windows: files encrypted with EFS, passwords saved in Credential Manager and some browser and Wi-Fi passwords for that account are lost when the password is reset rather than changed. MendKit lists what it found for the account.'),
  S('3. Type the new password twice and click Reset the password. Give it to the owner only, and ask them to change it after signing in.')],'steps'),
 sec('Mac',[
  S('Apple Account: iforgot.apple.com, from the button in Sign-in help.'),
  S('Another account on the Mac: an administrator opens System Settings, Users & Groups, clicks the info button beside the account and Reset Password. Sign-in help opens Users & Groups and shows the steps.',warn='Tell the owner first: the account\'s login keychain (saved passwords) cannot be opened with the new password. macOS offers to make a new keychain; the old one is kept and opens again with the old password if it is remembered.')]),
 sec('Prevent the next lock-out',[
  S('Password reset disk (Windows, local account signed in now): click Make a password reset disk and follow Windows\' wizard with a USB stick.',warn='Anyone who has the stick can get into the account. Keep it somewhere safe.'),
  S('Safety-net administrator: a second administrator account with a password the owner writes down and keeps away from the computer. Record the owner\'s confirmation, type the name and password and click Add the administrator.',see='It is listed under "Accounts MendKit added" and in the Undo Center. Remove takes it away again; its home folder is kept.')])],
 systems=ALL, time='10 minutes, plus the provider\'s reply for online accounts', level='Takes care', need=['The owner present or their written request','Another administrator account for a local reset'], screen='repair', related=['basics-admin','mk-job','mk-undo']),

G('mk-network-tools',MK,'Network tools: devices, Wi-Fi channels, DNS speed and the router','What is on the local network and how well it works: every device with its maker, Wi-Fi channel congestion, DNS speed with a switch to a faster service, the router\'s page, and a port check. Everything only reads, except switching DNS, which can be undone.',[
 sec('Find devices',[
  OPEN('Network tools'),
  S('Click Find devices.',see='After up to a minute: each device on the network with its address, name, maker and model, and what kind it is (router, printer, storage, camera, TV or media player, phone or tablet, computer). The router and this computer are marked.',tip='A device that is asleep or blocks pings may be missing: wake it and click Find devices again.'),
  'How it works: MendKit asks every address in this computer\'s own network once (a ping, or a quick knock on a common port), then reads the computer\'s address table, listens for the names devices announce (Bonjour and UPnP), and looks up the maker from the first half of the hardware address.',
  'Only the local network is checked: never an address outside it, and never at all on a public network. On a very large network only the 254 addresses around this computer are checked.',
  'Phones and tablets often use a made-up ("private") hardware address, so their maker is hidden. They are listed as such.']),
 sec('Wi-Fi channels',[
  S('Click Check Wi-Fi channels.',see='The networks heard here, each with its channel, band and signal, and one plain suggestion: the least crowded channel (1, 6 or 11 on 2.4 GHz) or moving to 5 GHz.'),
  S('To change the channel, open the router\'s page (below) and look under Wireless or Wi-Fi settings.',tip='On Windows 11, Windows lists nearby networks only for apps allowed to use the location. If MendKit says so, click Open location settings, turn on Location services and "Let desktop apps access your location", then check again.'),
  'Mac: read with Apple\'s system_profiler. Linux: read with NetworkManager (nmcli).'],'steps'),
 sec('DNS speed',[
  S('Click Test DNS speed.',see='Each DNS service (the one used now, Cloudflare, Google, Quad9 and Cloudflare for Families) with its typical lookup time and failures, and a suggestion: keep the current one, or switch because it fails or is at least twice as slow.'),
  S('To switch, click Switch this connection to it beside the service and Yes, switch.',see='The connection now looks up websites with that service. The old setting is recorded first.',warn='Some internet providers and work networks need their own DNS servers. If a website or the work VPN stops working, put the old setting back.'),
  S('To undo: Undo Center, "DNS servers MendKit set", Put back. It restores exactly what was there, if nothing has changed it since.')],'steps'),
 sec('Router page and port check',[
  S('Click Open the router\'s page to open it in the browser. The sign-in is usually on a sticker on the router.'),
  S('Port check: type the address of a device on this network and click Check.',see='Which common ports answer (web page, file sharing, printing, remote desktop and others). Use it to see why a printer or storage box cannot be reached.',warn='Only addresses on the local network can be checked. MendKit refuses anything outside it.')],'steps'),
 sec('In the report',[
  S('Click Add to the report to save what was found (devices, Wi-Fi, DNS) as a report for the job and the customer report.')])],
 systems=ALL, time='5 minutes', level='Easy', screen='repair', related=['mk-undo','mk-reports']),
]
