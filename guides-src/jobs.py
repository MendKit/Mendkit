from lib import *
# Guides for the job behind a check-in (snapshot, hand-back checks, job report), Before and after (simple
# mode) and Check a copy.
MK='Using MendKit'
ALL='Windows, macOS, Linux'

GUIDES=[
G('mk-job',MK,'Check-in, hand-back checks and the job report','Recording how a customer\'s computer came in, checking nothing was lost or left changed before it goes back, and printing a report of the work for the customer.',[
 sec('What it is for',[
  'A snapshot at check-in records the computer as it arrived: programs, accounts, security settings, startup items, printers, devices with a problem, and the names and sizes of the files in the customer\'s folders.',
  'Before hand-back, a second snapshot is compared with the first. Files that went missing, accounts added for the repair, a firewall left off or a restart still waiting show up before the customer does.',
  'The job report gives the customer one or two pages: what they reported, what you found and did, the speed score before and after, and how the computer was left.',
  'MendKit never reads what is inside the files, and never reads a password. The snapshot stays on this computer and is deleted with the check-in.']),
 sec('At check-in',[
  S('Tick Technician mode at the bottom left and click Check-in.'),
  S('Fill in the customer\'s name, phone, the problem in their words, what they left with it and its condition, then click Check in and measure speed.',see='The speed test takes about 10 seconds. The job screen opens when it is done.'),
  S('Under "1. Snapshot at check-in", click Take the snapshot before you change anything.',see='A line in amber counts the files as they are listed. A minute or two later the snapshot lists how many programs, files, folders, accounts and printers it recorded, and each folder with its file count.',tip='On Windows, run MendKit as administrator to include the folders of the computer\'s other accounts. On a Mac, MendKit needs Full Disk Access (the Permissions screen) to read the Desktop, Documents and Downloads folders.'),
  S('If a folder says "not all listed", it was too large to list within four minutes or part of it could not be opened. Files in those parts are left out of the comparison rather than reported as missing.')],'steps'),
 sec('During the job',[
  S('Use the job screen\'s notes as you go: What you found, What you did, Parts used or ordered, Advice for the customer.',see='Notes are saved when you leave a box or click Save notes. They go into the report.',warn='Do not write the customer\'s password in these notes: the report is printed for the customer and may be kept or shared. If a note looks like a password or PIN, a red warning says which box, and the report asks before it is made.'),
  'Repairs and checks run with MendKit during the job are listed in the report automatically, with anything they found that needed attention.']),
 sec('Before you hand it back',[
  S('Open Check-in and click Open job beside the customer.'),
  S('Under "3. Before you hand it back", click Run the hand-back checks.',see='A second snapshot is compared with the first. The results are listed worst first: Problem, Check, Not checked, Note, OK.'),
  S('Sort out every Problem and Check line. Where a button is shown (Open the Undo Center, Free up space, Open Updates, Open the Crash Analyzer), it opens the screen that helps.',tip='Files missing since check-in come first. Find them before anything else; restore from your backup if needed. "Folders that cannot be read now" usually means an external drive is not connected.'),
  S('Click Run the checks again until only OK and Note lines are left.'),
  S('Click Measure speed now to record the speed score after the work.'),
  S('Work through "Check by hand": the items MendKit cannot check, such as the charger going back, the customer\'s own sign-in working and no USB stick left in it. Tick each one.',see='Ticks are saved as you go and printed on the report.')],'steps'),
 sec('The job report',[
  S('Under "4. Job report for the customer", click Save the report (PDF) or Print the report.',see='Save asks where to put the PDF, suggesting a name that is not used yet. MendKit never replaces a file: if you choose a name that is already there, it says so and nothing is written.'),
  S('The first time, click Shop details on the job screen (or Get help on the Dashboard) and fill in "Technician contact" with the shop\'s name, phone and email, then Save contact.',see='They are printed at the top of every report from this computer, and offered to the customer under Get help.'),
  'The report shows the customer what was found and how the computer was left, without the instructions meant for you. The file comparison gives counts, and names only of files that are missing.']),
 sec('Deleting a check-in',[
  S('On the Check-in screen, click Delete beside the customer and confirm.',see='The check-in, its notes and both snapshots are deleted from this computer. The customer\'s own files are not touched. It cannot be undone, so save the report first.')],'steps')],
 systems=ALL, time='5 minutes at check-in, 5 minutes at hand-back', level='Easy', screen='checkin', related=['mk-before-after','mk-copy-check','mk-reports','mk-undo']),

G('mk-before-after',MK,'Before and after: is everything still there?','Taking a snapshot of a computer before someone works on it or before a big update, and comparing afterwards to see what went missing or changed.',[
 sec('When to use it',[
  'Before a repair shop, a relative or a remote helper works on the computer.',
  'Before a big update, a Windows 11 upgrade, or a clean-up that deletes files.',
  'After a migration, on the old computer, to see that nothing was moved away by mistake.']),
 sec('Take the snapshot',[
  S('Click Undo Center in the menu on the left and scroll to "Before and after".'),
  S('Click Take a snapshot.',see='A minute or two later, a line says when it was taken and how many programs, files, folders, accounts and printers it recorded.',tip='Only the names and sizes of your files are recorded, never what is inside them, and no passwords. The snapshot stays on this computer until you delete it.')],'steps'),
 sec('Compare afterwards',[
  S('Open the Undo Center again and click Compare with now.',see='The changes since the snapshot, worst first: files missing, folders that cannot be read, programs removed or added, new accounts and administrators, security settings turned off, and free space.'),
  S('For files that are missing, look in the Recycle Bin (the Trash on a Mac) first, then in a backup.',tip='A file moved to another folder is listed as moved, not missing.'),
  S('For a security setting that was turned off, or an account you do not recognise, ask whoever worked on the computer.')],'steps'),
 sec('Starting again',[
  'Take a new snapshot replaces the old one, so later comparisons start from now. MendKit asks first.',
  'Delete the snapshot removes it and its list of file names. Your files are not touched.'])],
 systems=ALL, time='5 minutes', level='Easy', screen='undo', related=['mk-undo','mk-copy-check','basics-backup']),

G('mk-copy-check',MK,'Check a copy','Comparing a folder with a copy of it to prove every file made it across: after a backup, a migration, copying by hand, or recovering files to a USB drive.',[
 sec('What it checks',[
  'Every file in the original folder is looked for in the copy, by its name and size. Files that are not there, and copies of a different size, are listed.',
  'With "Also compare what is inside each file" ticked, both copies of every file are read and compared (SHA-256, the same check MendKit\'s backup and migration use). This finds a copy damaged on the way even when its size is right.',
  'Names that differ only in capitals, accents written the Mac way, names changed so Windows or a USB drive can hold them ("Invoice 1：2.pdf" for "Invoice 1:2.pdf"), and files MendKit kept beside one of the same name as "(restored)" or "(migrated)" count as copied.',
  'It only reads both folders. Nothing is copied, changed or deleted.']),
 sec('Check a copy',[
  S('Click Migrate in the menu on the left, then Check a copy under "Make sure nothing was left behind".',tip='In Technician mode it is also on the Repair screen, and in the search box at the top left.'),
  S('Beside Original folder, click Choose... and pick the folder that was copied, such as Documents.'),
  S('Beside Folder with the copy, click Choose... and pick where it was copied to.',warn='For a MendKit backup, choose the folder inside its "files" folder that matches, such as files/documents. Choosing the top of the backup is refused with a note saying which folder to pick.'),
  S('Leave "Also compare what is inside each file" ticked unless the folders are very large and you only need a quick check, then click Check the copy.',see='The bottom panel counts the files as both folders are listed, then shows how far the content check has got. Stop in that panel ends the check and keeps what was compared so far.'),
  S('Read the result.',see='A headline such as "Every file is in the copy, with the same contents", or "3 files not in the copy", then one box per kind of finding with the files named.')],'steps'),
 sec('What the results mean',[
  'Not in the copy: copy these files again. Running a MendKit backup or migration again copies only what is missing and never replaces a file.',
  'A different size in the copy: the copy was cut short, or is an older or newer version. Open the original to check it is the right one, then copy it again.',
  'Same size, different contents: damaged on the way, or one side was edited since. Open both to see which is right.',
  'Could not be checked: the file was open in another program, or a folder could not be opened. Close programs and check again.',
  'Only in the copy: normal when the copy\'s folder already held other files.',
  'If the drive is unplugged or goes to sleep part-way, MendKit stops and says so, instead of calling every remaining file missing. Connect it again and check again.']),
 sec('Keep the list',[
  S('Click Save the list (CSV) to save every finding as a spreadsheet, for working through or for the job record.',see='It is saved as a new file. MendKit never replaces a file that is already there.')],'steps')],
 systems=ALL, time='2 minutes, longer for large folders', level='Easy', screen='migrate', related=['mk-migrate','mk-drive-backup','mk-recover','mk-job'])
]
