from lib import *
# Guides for the bench and shop features: burn-in, memory test, the shop job queue and the health check-in.
# Each is written so a shop owner who does not fix computers can follow it, with the detail a technician needs.
MK='Using MendKit'
ALL='Windows, macOS, Linux'

GUIDES=[
G('mk-burnin',MK,'Burn-in test and certificate','Running a computer\'s processor, graphics, memory and drives at full load for a set time after a build or repair, watching the temperatures, and printing a pass or fail certificate for the customer.',[
 sec('What it is for',[
  'A burn-in proves a computer is stable before it goes home: a freshly built PC, one with new memory or a new graphics card, or one that crashed at random and has been repaired. Faults that only show when a part is hot and busy (a weak power supply, unstable memory, poor cooling, an overclock) show up here instead of at the customer\'s.',
  'MendKit runs the load itself, so nothing has to be installed: every processor thread does sums it checks against a known answer; the graphics card draws a heavy picture in its own window, timed frame by frame, with a check picture compared every few seconds; memory is filled with patterns and read back; and each drive is read across its whole surface.',
  'At the end you get a certificate with the shop\'s name, the computer\'s model, serial number and parts, and the result for each part, to print or save as a PDF.']),
 sec('Safe by design',[
  'Every part has a temperature limit, a few degrees under where it protects itself: processor 95 °C, graphics 90 °C (its hot-spot sensor 105 °C), NVMe drives 75 °C, other drives 60 °C. Two readings in a row at the limit, or one reading 5 °C over it, stop the test at once. You can lower the limits under "Temperature limits".',
  'A laptop running on battery stops below 20% charge. On a Mac, the test stops if macOS reports that it is too hot (thermal pressure "trapping" or "sleeping").',
  'Drives are opened read-only. The optional write test makes a new file in the drive\'s free space (never more than a tenth of it, and never closer than 2 GB to full), writes it twice at most so an SSD is not worn, reads it back, and deletes it at the end, even when the test is stopped.',
  'Memory: MendKit leaves the larger of 1.5 GB or a fifth of the memory free, never tests more than half of it, and gives memory back straight away if other programs need it, so the computer stays usable.',
  S('If no processor temperature can be read, MendKit says so before it starts and asks you to agree to run without it.', warn='Without temperature readings only the processor\'s own protection guards against heat. Install LibreHardwareMonitor on Windows (and leave it open) or lm-sensors on Linux, or on a Mac tick "Read temperatures (asks for the password)".')]),
 sec('Run a burn-in',[
  S('Plug a laptop into power, close other programs and make sure the vents are clear.'),
  S('Windows: from the Tools screen, install LibreHardwareMonitor and open it, so MendKit can read the processor, graphics and drive temperatures. Click "Restart as administrator" on the Dashboard if you want the drives\' surface read too.', tip='Linux: install lm-sensors from Tools and run "sudo sensors-detect" once. Mac: the password is asked for when you start, for temperatures and for reading a drive.'),
  S('Click Hardware Tests in the menu on the left, then Burn-in.', see='MendKit reads the sensors, drives and free memory for a few seconds, then shows what it can test, with the temperatures now.'),
  S('Tick the parts to test. Under Drives, tick the drives to read, and tick "Write a test file" only on a drive you want the write test on.'),
  S('Choose All together (the hardest test, and the one that finds power supply faults) or One at a time (each part gets an equal share of the time), and the time: 15 minutes for a quick check, 1 hour after a repair, 4 hours for a new build.'),
  S('Click Start the burn-in. Read the question: it lists the parts, the limits and what is written to the drives. Click Start the burn-in in the question.', see='The graphics window opens (unless you ticked to keep it hidden), the fans speed up, and the panel shows the temperatures, processor speed, graphics frame time, memory and drive progress every few seconds.'),
  S('Leave the computer alone until it ends. Stop the burn-in ends it early; the result then says "Not finished".')],'steps'),
 sec('Reading the result',[
  'PASSED: every part that ran finished with no calculation, memory, drive or graphics error and nothing overheated. Parts that could not be tested are listed as "Not tested" with the reason, for example graphics running in software because the driver is missing.',
  'FAILED: at least one error, or the test stopped for heat, or the computer restarted during it (MendKit notices this the next time it opens, and records the burn-in as failed).',
  'Processor "calculation errors" or "corrected hardware errors" (Windows WHEA reports, Linux machine-check messages) point to an unstable processor, memory or power supply, or an overclock: put the firmware settings back to their defaults and test again.',
  '"Slowed itself to stay cool" for a short while is normal. For more than a quarter of the time, clean the fans and vents, check the cooler and renew the thermal paste.',
  'Graphics "stutters" or "freezes over a second" with no errors usually mean a driver problem; "check picture came out wrong" or "the graphics driver stopped responding" point to the card or its power.',
  S('Click Save the certificate (PDF) or Print the certificate.', see='The certificate has the shop\'s name and contact (from Get help, Technician contact), the computer\'s model, serial number, processor, memory, graphics and drives, the verdict, the result for each part, the highest temperatures and the processor\'s speed range.', tip='The burn-in is also listed under Reports, and on the job report of a check-in.')]),
 sec('For the technician',[
  'Temperatures: Windows through LibreHardwareMonitor when it runs (otherwise the ACPI zone, NVIDIA through nvidia-smi and, as administrator, drive SMART temperatures), with the processor\'s speed and "% Performance Limit" from Windows\' own counters (a limit under 100% counts as slowed) and graphics load from the GPU engine counters. Linux through sensors -j or /sys/class/hwmon, cpufreq and the Intel throttle counters, amdgpu busy percent. Mac through pmset -g therm, and powermetrics with the password (die temperatures on Intel, thermal pressure and cluster frequencies on Apple silicon).',
  'The graphics load is WebGL 2 in a separate MendKit window. Each frame is timed with a read-back, so the time is the card\'s; the work per frame is adjusted to about 25 ms, which keeps the card busy without tripping the driver\'s watchdog. A computer with no hardware graphics driver runs in software (SwiftShader, llvmpipe): MendKit names the renderer and marks graphics as not tested.',
  'The drive read samples 256 one-megabyte blocks spread across the whole drive per pass, over and over; reads over a second are counted as slow (on a hard drive, often a weak area). Reading the whole surface of a drive needs administrator rights (Windows: run as administrator; Mac and Linux: the password is asked for).',
  'A burn-in that was running when MendKit or the computer stopped is found at the next start: if the computer restarted it is recorded as failed, with a blue screen or power loss named on Windows; the write test\'s leftover file is removed.',
  'Run from the technician USB, MendKit keeps each computer\'s burn-ins apart by the computer\'s own id: "Last burn-in" is always this computer\'s, and a certificate describes the computer as it was when tested (its model, serial number and parts are saved with the result), wherever it is printed.'])],
 systems=ALL, time='15 minutes to 4 hours', level='Easy', screen='hardware', related=['mk-hardware','mk-memtest','mk-newbuild','lhm','lm-sensors','occt']),

G('mk-memtest',MK,'Memory test','Testing a computer\'s memory (RAM) with the test built into Windows, memtester on Linux, Apple Diagnostics on a Mac, or Memtest86+ from a USB stick.',[
 sec('When to test the memory',[
  'Random crashes or blue screens, programs closing on their own, files that come out damaged, or a computer that freezes under load.',
  'After fitting new memory, or turning on its speed profile (XMP, EXPO or DOCP) in the firmware settings.',
  'The burn-in also tests the memory MendKit can borrow while Windows, macOS or Linux runs. The tests below go further: they test the memory the system itself is using too.']),
 sec('Windows: Windows Memory Diagnostic',[
  S('Click Hardware Tests, then Memory test.', see='The last result Windows recorded, or "No result yet".'),
  S('Save your work and close programs, then click Schedule Windows Memory Diagnostic and read the question. Click Open Windows Memory Diagnostic.', see='Windows asks for administrator permission, then its own window offers "Restart now and check for problems" or "Check for problems the next time I start my computer".', warn='The computer restarts. The test runs before Windows starts and takes 15 to 30 minutes; the computer cannot be used meanwhile.'),
  S('After the restart, open MendKit.', see='The Dashboard shows the result once, and Hardware Tests, Memory test keeps it: "No memory errors", or "Memory errors found" with what to do. MendKit reads it from Windows\' event log (MemoryDiagnostics-Results), so nothing has to be written down.'),
  S('If it found errors, run Memtest86+ (below) to find which module, then replace it.')],'steps'),
 sec('Linux: memtester',[
  S('Click Hardware Tests, then Memory test. If memtester is not installed, click Install memtester.'),
  S('Click Test ... GB with memtester and type the password when asked.', see='memtester tests the free memory once, leaving enough for the computer to keep working. A few minutes per gigabyte.', tip='The password lets memtester lock the memory in place, which makes the test reliable. Without it, it says so and the result is marked as less reliable.'),
  S('Read the result: "No memory errors", or "Memory errors found" naming the tests that failed.')],'steps'),
 sec('Mac: Apple Diagnostics',[
  'Apple Diagnostics is built into every Mac and runs from the start-up screen. MendKit shows the steps for the Mac in front of you (Apple silicon or Intel) under Hardware Tests, Memory test.',
  'Apple silicon: shut down, press and hold the power button until "Options" appears, then press and hold Command and D. Intel: turn the Mac on and hold D straight away (or Option and D).',
  'Reading the code at the end: ADP000 means no issues found. PPM001 means there may be an issue with a memory module; PPM002 to PPM016 point to the onboard memory, which is part of the logic board and needs Apple or an Apple Authorised Service Provider.']),
 sec('Every system: Memtest86+ from a USB stick',[
  S('Under Memory test, click Memtest86+ download page, or open the ISO Library, which also has the tools to make the USB stick (Rufus, Ventoy, balenaEtcher).'),
  S('Start the computer from the stick (see the guide "Starting a computer from a USB stick").', see='Memtest86+ starts by itself and tests all the memory, over and over.'),
  'Pass: how many times all the memory has been tested. Let it finish at least one pass; four, or overnight, is better.',
  'Errors: must stay at 0. Any error means faulty memory, or a speed profile set too high, and the screen turns red with each error listed.',
  S('To find the faulty module, test one module at a time in the first slot.', tip='Press Esc to stop and restart. Memtest86+ does not change anything on the drives.')],'steps')],
 systems=ALL, time='15 minutes to overnight', level='Easy', screen='hardware', related=['mk-burnin','mk-iso','basics-boot','memtester','mk-crash']),

G('mk-job-queue',MK,'Shop job queue, intake form and labels','Keeping every repair in the shop in one list shared by all the shop\'s computers: check-in, a printed intake form and a QR label, status, notes, time, parts, and the link to the computer\'s check-in, hand-back checks and job report.',[
 sec('What it is for',[
  'Every computer that comes in gets a job with a number. The job holds the customer\'s name and contact, the computer, the problem in their words, what they left with it, its condition, the status (checked in, diagnosing, waiting for parts, waiting for customer, in progress, ready, picked up), notes with times, time spent, parts with prices, and the technician.',
  'Every MendKit in the shop that is set to the same folder sees the same jobs. The folder can be a shared network folder (a NAS or a Windows share) or a folder kept in step by OneDrive, Dropbox or Google Drive.',
  'The intake form is printed for the customer to read and sign. A label with a QR code goes on the computer: scan it with the laptop\'s camera, or type the job number, and the job opens.']),
 sec('Set it up (once per computer)',[
  S('Tick Technician mode at the bottom left, and click Job queue in the menu (under Shop).'),
  S('Type your name (it goes on notes and the timer), then click Choose the shared folder and pick the shop\'s shared folder.', see='MendKit makes a "MendKit Jobs" folder inside it. Choose the same folder on every computer in the shop.', warn='The jobs hold customers\' names and contact details. Use a folder only the shop\'s own computers can reach. MendKit never asks for or keeps the folder\'s password: connect to the share the usual way first.'),
  S('Open Get help and fill in Technician contact with the shop\'s name, phone and email. It is printed at the top of the intake form and the label.', tip='Under Settings on the Job queue screen, type the diagnostic fee (it goes on the intake form for every computer) and choose the label size: a label printer (62 x 29 mm), an address label (3.5 x 1.1 in), or plain paper to cut out.')],'steps'),
 sec('Check a computer in',[
  S('Click New job, fill in the customer\'s name, phone or email, the computer, what is wrong in their words, what they left with it and its condition, and click Check in.', see='The job opens with its number.', warn='Never type a customer\'s password into MendKit: a note or box that looks like it holds one is refused. If you need it, the customer writes it by hand on the printed intake form.'),
  S('Click Print the intake form. The customer reads it, ticks the boxes and signs.', see='One page: the shop\'s heading, the job number and its QR code, the customer and the computer, what is wrong, what was left with it, its condition, a boxed line where the customer may write a password by hand, the consent boxes (data on a failing drive may be lost; back up first; the diagnostic fee; a price before further work) and signature lines.', tip='Shred the password part of the form when the computer is collected.'),
  S('Click Print the label and stick it on the computer.', see='Job number, customer name, the date and a QR code.')],'steps'),
 sec('Work on the job',[
  S('On the customer\'s computer, run MendKit, open the Job queue and click Scan a label. Hold the label up to the camera.', see='The job opens. If there is no camera, type the number on the label in the box beside Scan a label and press Enter.'),
  S('Click Start work on this computer.', see='MendKit checks the computer in on itself (with the speed score), and the job records the computer\'s model, serial number, system, processor and memory. Its check-in holds the snapshot, the hand-back checks and the job report, as described in "Check-in, hand-back checks and the job report".'),
  S('Click Open the check-in on this computer and take the snapshot before changing anything.'),
  S('Change the status as the job moves on, click Start the timer when you start working and Stop the timer when you stop, add notes, and add parts with their prices.', tip='Two people can work on the same job from different computers. If you both change the same box at the same moment, MendKit shows both versions and asks which to keep; notes, time and parts from both are always kept.'),
  S('Before hand-back, run the hand-back checks on the computer, then click Send the snapshot and hand-back results to this job, and Save the job report (PDF).'),
  S('On a customer\'s computer, click Disconnect from the job queue (on its check-in screen, under "Before it goes home") before it leaves, so it keeps no path to other customers\' jobs.')],'steps'),
 sec('Find, filter and export',[
  'The list shows open jobs, newest first. Choose a status, type part of a name, phone number, computer or problem, or set the dates to narrow it down.',
  'Export (CSV) saves the jobs shown as a spreadsheet: number, status, customer, contact, computer, problem, technician, dates, time spent, parts and their total. Text a spreadsheet would run as a formula is made plain text.']),
 sec('For the technician',[
  'One JSON file per job in "MendKit Jobs/jobs". Each save is written to a temporary file and renamed over the job, and the version it replaces is kept in "jobs/.prev", so a file cut short by a computer switching off is put back from that copy (and the screen says so). A file with no good copy is moved to "damaged", never deleted.',
  'While it saves, MendKit holds a lock file in ".locks" (released straight after; one left by a computer that stopped is broken after 30 seconds). Each save names the version it started from; if another computer saved in between, the two are merged field by field and lists are joined, with removed notes and parts remembered so a merge does not bring them back.',
  'A sync program\'s "conflicted copy" of a job is merged in and moved to "merged-copies". Job numbers are claimed with a file in "numbers" that only one computer can create; two computers offline from a synced folder can still pick the same number, and the list says so. The QR code holds the job\'s unique id, so scanning always opens the right one.',
  'Nothing in the folder is deleted by MendKit except its own lock and temporary files.',
  'A MendKit on the technician USB keeps one data folder for every customer\'s computer it is used on. A job is linked to a computer by that computer\'s own id (from Windows, macOS or Linux, kept in the job only as a scrambled key), so one customer\'s job never shows as "on this computer" on the next customer\'s computer, even though the stick holds both check-ins.'])],
 systems=ALL, time='5 minutes to set up, 2 minutes per job', level='Easy', screen='queue', related=['mk-job','mk-burnin','mk-health-checkin','mk-reports']),

G('mk-health-checkin',MK,'Health check-in','A monthly check of a customer\'s computer that tells them, by name and with the shop\'s phone and email, when something needs attention: a failing drive, backups stopped, the drive filling up, updates stuck or protection turned off.',[
 sec('What it does',[
  'Once a month, after MendKit\'s quiet monthly maintenance, the computer looks at its drive health, its backups (File History, Time Machine, Timeshift or MendKit\'s weekly backup: stopped or out of date), free space, updates, and the antivirus and firewall (Windows) or Gatekeeper (Mac).',
  'If something needs attention, a notification names the problem and the shop: for example "Your computer needs attention: Backups have stopped. Contact Corner Computer Repair on 555-0142." Clicking it opens MendKit on the results, with an Email button.',
  'The email opens in the customer\'s own mail program, already written: what was found and the computer\'s model and serial number (MendKit\'s Get help email). Nothing is sent unless the customer presses Send.']),
 sec('Why it does not send by itself',[
  'Sending without the customer would need either the shop\'s email password stored on every customer\'s computer, or a web address that anyone who found it could send messages to, and a service in between that would see customers\' details. Both were ruled out: a password on a customer\'s computer can be copied, and the shop would be trusting a third party with its customers\' information.',
  'So the customer sees exactly what would be sent and decides. It also means nothing about one customer is ever on another customer\'s computer.']),
 sec('Turn it on at hand-back (technician)',[
  S('Install MendKit on the customer\'s computer (a copy run from the technician USB leaves with you, so it cannot do this).'),
  S('Make sure Get help, Technician contact has the shop\'s name and an email or phone number on this computer.'),
  S('Open the check-in\'s job screen (or the job in the Job queue) and scroll to Health check-in.', see='The card explains what it does, in words to read to the customer.'),
  S('Read it to the customer. If they agree, tick "The customer agrees" and click Turn on the health check-in, then confirm.', see='The monthly maintenance is turned on too if it was off (the 1st of each month at midday). The card then says it is on.', warn='Only turn it on with the customer\'s agreement.')],'steps'),
 sec('For the customer',[
  S('The Dashboard shows "Health check-in is on" with the date of the last check.'),
  S('Click Check now to run the check straight away.', see='The results open: each item with a tick, or what needs doing.'),
  S('Click Turn off to stop it at any time. Nothing else changes: the monthly maintenance carries on (it is turned off on the Updates screen), and nothing is removed.')],'steps'),
 sec('What is kept on the computer',[
  'Whether it is on, when it was turned on, the shop\'s name, phone and email, the shop\'s job number, and the last check\'s findings (in MendKit\'s own Reports). No customer name and nothing about the customer\'s files.',
  'Disconnect the computer from the shop\'s job queue before it goes home (on its check-in screen): the health check-in does not need it.'])],
 systems=ALL, time='2 minutes at hand-back', level='Easy', screen='dashboard', related=['mk-job','mk-job-queue','mk-drive-backup','mk-updates','mk-dashboard']),
]
