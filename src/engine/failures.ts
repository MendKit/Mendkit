import { Level } from './types';

/**
 * Plain-language explanations for well-known failure codes and phrases.
 *
 * A step that fails with no specific note of its own is looked up here, so the results screen says what
 * went wrong and what to do next instead of a bare exit code. Every message follows the same rules: short,
 * sentence case, no jargon, never blames the person, says what to do next, and never suggests uninstalling,
 * formatting or deleting anything as a routine fix.
 */
export interface Explanation {
  /** What went wrong and what to do next. */
  message: string;
  level: Level;
  /** What was recognised: a code such as 0x8A150011, "exit 1603", or the name of a phrase. */
  key: string;
}

interface Entry {
  message: string;
  /** Defaults to problem. "attention" is for outcomes that need a person but are not faults (restart needed, cancelled). */
  level?: Level;
  /** A catch-all code ("the installer failed"): used only when nothing more specific is found in the output. */
  vague?: boolean;
}

const ADMIN = 'On the Dashboard, click Restart as administrator, then try again.';
const MAKER = "install it from the maker's website";
const MAKER_CAP = "Install it from the maker's website";
const WG_UPDATE = 'Update App Installer from the Microsoft Store, then try again.';
const lower = (t: string) => t[0].toLowerCase() + t.slice(1);
const WG_RESET = 'Open a terminal as administrator, run "winget source reset --force", then try again.';

// ---------------------------------------------------------------------------------------------------------
// winget. Codes and symbols are checked against microsoft/winget-cli's returnCodes.md by the tests.
// ---------------------------------------------------------------------------------------------------------

export interface WingetCode extends Entry {
  hex: string;
  symbol: string;
}

const P = 'APPINSTALLER_CLI_ERROR_';
const S = 'WINGET_INSTALLED_STATUS_';
const C = 'WINGET_CONFIG_ERROR_';

const WG_INTERNAL = `winget (the Windows app installer) hit an internal fault. Restart the computer and try again. If it repeats, ${lower(WG_UPDATE)}`;
const WG_ENTRY = `winget's catalog entry for this app is faulty or too new for this version of winget. ${WG_UPDATE} If it still fails, ${MAKER}.`;
const WG_CATALOG = `winget's app catalog on this computer is damaged or out of date. ${WG_RESET}`;
const WG_SOURCE_SETUP = `winget's list of app catalogs on this computer is set up wrongly. ${WG_RESET}`;
const WG_SERVER = "winget's catalog server gave an answer winget could not use. This is usually temporary: wait a few minutes and try again.";
const WG_STORE = 'The Microsoft Store could not supply this app. Open the Microsoft Store, sign in, and install or update it from there.';
const WG_LOGIN = 'This app catalog needs a sign-in that did not succeed. Sign in to the Microsoft Store or the work account this computer uses, then try again.';
const WG_RESUME = 'winget could not pick up an earlier, interrupted installation. Start the installation again from the beginning.';
const WG_FONT = 'The font could not be installed or removed cleanly. Restart the computer and try again.';
const WG_PORTABLE = `This app is a "portable" kind that winget could not put in place. Restart MendKit as administrator and try again, or ${MAKER}.`;
const WG_ARCHIVE = `The download unpacked wrongly, which usually means it arrived damaged. Try again; if it repeats, ${MAKER}.`;
const WG_CONFIG_FILE = 'The winget configuration file has a mistake in it. MendKit does not write these files; check the file named in the log.';
const WG_CONFIG_RUN = 'A step in a winget configuration file failed. The log names the step; fix that step and run the configuration again.';
const WG_CHECK = 'winget could not confirm that the app is properly installed. Open the app to check it works; if it does not, run its installer again to repair it.';

const w = (hex: string, symbol: string, message: string, more: Partial<Entry> = {}): WingetCode => ({ hex, symbol, message, ...more });

export const WINGET_CODES: WingetCode[] = [
  // General errors
  w('0x8A150001', P + 'INTERNAL_ERROR', WG_INTERNAL, { vague: true }),
  w('0x8A150002', P + 'INVALID_CL_ARGUMENTS', `This version of winget does not understand the command MendKit gave it, which means winget is out of date. ${WG_UPDATE}`),
  w('0x8A150003', P + 'COMMAND_FAILED', 'winget could not carry out the command. Restart the computer and try again; the log has the details.', { vague: true }),
  w('0x8A150004', P + 'MANIFEST_FAILED', WG_ENTRY),
  w('0x8A150005', P + 'CTRL_SIGNAL_RECEIVED', 'It was stopped before it finished. Run it again when you are ready.', { level: 'attention' }),
  w('0x8A150006', P + 'SHELLEXEC_INSTALL_FAILED', `The app's own installer started but did not finish. Close the app if it is open, restart the computer and try again. If it still fails, ${MAKER}.`, { vague: true }),
  w('0x8A150007', P + 'UNSUPPORTED_MANIFESTVERSION', `winget on this computer is too old to read this app's catalog entry. ${WG_UPDATE}`),
  w('0x8A150008', P + 'DOWNLOAD_FAILED', `The download did not complete. Check the internet connection and try again. If other downloads work, the maker's server is busy or blocking it: try later, or ${MAKER}.`),
  w('0x8A150009', P + 'CANNOT_WRITE_TO_UPLEVEL_INDEX', WG_CATALOG),
  w('0x8A15000A', P + 'INDEX_INTEGRITY_COMPROMISED', WG_CATALOG),
  w('0x8A15000B', P + 'SOURCES_INVALID', WG_SOURCE_SETUP),
  w('0x8A15000C', P + 'SOURCE_NAME_ALREADY_EXISTS', 'An app catalog with that name is already set up in winget, so nothing needed adding.', { level: 'attention' }),
  w('0x8A15000D', P + 'INVALID_SOURCE_TYPE', WG_SOURCE_SETUP),
  w('0x8A15000E', P + 'PACKAGE_IS_BUNDLE', WG_ENTRY),
  w('0x8A15000F', P + 'SOURCE_DATA_MISSING', WG_CATALOG),
  w('0x8A150010', P + 'NO_APPLICABLE_INSTALLER', `The maker does not offer a version of this app for this computer (its processor type or Windows version). Check the maker's website for what it needs.`),
  w('0x8A150011', P + 'INSTALLER_HASH_MISMATCH', `The download does not match what winget's catalog expects, so it was not run. The maker has usually just released a new version and the catalog has not caught up. Try again in a day or two, or ${MAKER}.`),
  w('0x8A150012', P + 'SOURCE_NAME_DOES_NOT_EXIST', WG_SOURCE_SETUP),
  w('0x8A150013', P + 'SOURCE_ARG_ALREADY_EXISTS', 'That app catalog is already set up in winget under another name, so nothing needed adding.', { level: 'attention' }),
  w('0x8A150014', P + 'NO_APPLICATIONS_FOUND', `winget's catalog has no app by that name. It may have been renamed or withdrawn. Check the internet connection, or ${MAKER}.`),
  w('0x8A150015', P + 'NO_SOURCES_DEFINED', `winget has no app catalogs set up on this computer. ${WG_RESET}`),
  w('0x8A150016', P + 'MULTIPLE_APPLICATIONS_FOUND', `winget found more than one app matching that name and could not choose. ${MAKER_CAP} instead.`),
  w('0x8A150017', P + 'NO_MANIFEST_FOUND', `winget's catalog has no entry for that version of the app. Try again in a day or two, or ${MAKER}.`),
  w('0x8A150018', P + 'EXTENSION_PUBLIC_FAILED', WG_CATALOG),
  w('0x8A150019', P + 'COMMAND_REQUIRES_ADMIN', `This needs administrator rights. ${ADMIN}`, { level: 'attention' }),
  w('0x8A15001A', P + 'SOURCE_NOT_SECURE', 'winget refused an app catalog whose address is not secure (it must start with https). Remove or correct that catalog in winget.'),
  w('0x8A15001B', P + 'MSSTORE_BLOCKED_BY_POLICY', 'A policy on this computer (school or work management) blocks the Microsoft Store. Whoever manages the computer has to allow it.', { level: 'attention' }),
  w('0x8A15001C', P + 'MSSTORE_APP_BLOCKED_BY_POLICY', 'A policy on this computer (school or work management) blocks this Microsoft Store app. Whoever manages the computer has to allow it.', { level: 'attention' }),
  w('0x8A15001D', P + 'EXPERIMENTAL_FEATURE_DISABLED', `This version of winget does not have that feature turned on yet. ${WG_UPDATE}`),
  w('0x8A15001E', P + 'MSSTORE_INSTALL_FAILED', WG_STORE),
  w('0x8A15001F', P + 'COMPLETE_INPUT_BAD', WG_INTERNAL, { vague: true }),
  w('0x8A150020', P + 'YAML_INIT_FAILED', WG_ENTRY),
  w('0x8A150021', P + 'YAML_INVALID_MAPPING_KEY', WG_ENTRY),
  w('0x8A150022', P + 'YAML_DUPLICATE_MAPPING_KEY', WG_ENTRY),
  w('0x8A150023', P + 'YAML_INVALID_OPERATION', WG_ENTRY),
  w('0x8A150024', P + 'YAML_DOC_BUILD_FAILED', WG_ENTRY),
  w('0x8A150025', P + 'YAML_INVALID_EMITTER_STATE', WG_ENTRY),
  w('0x8A150026', P + 'YAML_INVALID_DATA', WG_ENTRY),
  w('0x8A150027', P + 'LIBYAML_ERROR', WG_ENTRY),
  w('0x8A150028', P + 'MANIFEST_VALIDATION_WARNING', WG_ENTRY),
  w('0x8A150029', P + 'MANIFEST_VALIDATION_FAILURE', WG_ENTRY),
  w('0x8A15002A', P + 'INVALID_MANIFEST', WG_ENTRY),
  w('0x8A15002B', P + 'UPDATE_NOT_APPLICABLE', 'winget has no update that fits this computer. Update it from inside the app (usually Help or Settings, Check for updates).', { level: 'attention' }),
  w('0x8A15002C', P + 'UPDATE_ALL_HAS_FAILURE', 'Some apps were updated and some were not. Open Updates in MendKit to update the remaining apps one at a time; each one then says why it failed.', { vague: true }),
  w('0x8A15002D', P + 'INSTALLER_SECURITY_CHECK_FAILED', `Windows security checked the download and did not accept it, so it was not run. Do not force it. Try again in a day or two, or get it from the maker's website.`),
  w('0x8A15002E', P + 'DOWNLOAD_SIZE_MISMATCH', 'The download arrived incomplete. Check the internet connection and try again.'),
  w('0x8A15002F', P + 'NO_UNINSTALL_INFO_FOUND', 'Windows has no record of how to remove this app, so winget could not remove it. Use Settings, Apps, Installed apps, or the remover on the maker\'s website.'),
  w('0x8A150030', P + 'EXEC_UNINSTALL_COMMAND_FAILED', "The app's own remover did not finish. Close the app, restart the computer and try again.", { vague: true }),
  w('0x8A150031', P + 'ICU_BREAK_ITERATOR_ERROR', WG_INTERNAL, { vague: true }),
  w('0x8A150032', P + 'ICU_CASEMAP_ERROR', WG_INTERNAL, { vague: true }),
  w('0x8A150033', P + 'ICU_REGEX_ERROR', WG_INTERNAL, { vague: true }),
  w('0x8A150034', P + 'IMPORT_INSTALL_FAILED', 'Some of the apps on the list could not be installed. The log names them; install those one at a time to see why each one failed.', { vague: true }),
  w('0x8A150035', P + 'NOT_ALL_PACKAGES_FOUND', "Some of the apps on the list are not in winget's catalog. The log names them; install those from their makers' websites."),
  w('0x8A150036', P + 'JSON_INVALID_FILE', 'The app list file could not be read; it is damaged or not a winget list. Make the list again on the other computer.'),
  w('0x8A150037', P + 'SOURCE_NOT_REMOTE', WG_SOURCE_SETUP),
  w('0x8A150038', P + 'UNSUPPORTED_RESTSOURCE', `An app catalog set up on this computer needs a newer winget. ${WG_UPDATE}`),
  w('0x8A150039', P + 'RESTSOURCE_INVALID_DATA', WG_SERVER),
  w('0x8A15003A', P + 'BLOCKED_BY_POLICY', 'A policy on this computer (school or work management) blocks winget from doing this. Whoever manages the computer has to allow it.', { level: 'attention' }),
  w('0x8A15003B', P + 'RESTAPI_INTERNAL_ERROR', WG_SERVER),
  w('0x8A15003C', P + 'RESTSOURCE_INVALID_URL', WG_SOURCE_SETUP),
  w('0x8A15003D', P + 'RESTAPI_UNSUPPORTED_MIME_TYPE', WG_SERVER),
  w('0x8A15003E', P + 'RESTSOURCE_INVALID_VERSION', `An app catalog set up on this computer needs a newer winget. ${WG_UPDATE}`),
  w('0x8A15003F', P + 'SOURCE_DATA_INTEGRITY_FAILURE', `winget's app catalog failed its safety check, so winget did not use it. ${WG_RESET} If it repeats on this network, try another internet connection.`),
  w('0x8A150040', P + 'STREAM_READ_FAILURE', 'winget could not read the download. Check the internet connection and try again.'),
  w('0x8A150041', P + 'PACKAGE_AGREEMENTS_NOT_ACCEPTED', "The app's licence terms were not accepted, so it was not installed. Run it again and accept them.", { level: 'attention' }),
  w('0x8A150042', P + 'PROMPT_INPUT_ERROR', `The installer asked a question that MendKit could not answer for you. ${MAKER_CAP}, where you can answer its questions.`),
  w('0x8A150043', P + 'UNSUPPORTED_SOURCE_REQUEST', `One of winget's app catalogs could not handle the search. ${WG_UPDATE}`),
  w('0x8A150044', P + 'RESTAPI_ENDPOINT_NOT_FOUND', WG_SERVER),
  w('0x8A150045', P + 'SOURCE_OPEN_FAILED', `winget could not open its app catalog. Check the internet connection and try again. If it repeats, ${lower(WG_RESET)}`),
  w('0x8A150046', P + 'SOURCE_AGREEMENTS_NOT_ACCEPTED', "The app catalog's terms were not accepted, so winget did not use it. Run it again and accept them.", { level: 'attention' }),
  w('0x8A150047', P + 'CUSTOMHEADER_EXCEEDS_MAXLENGTH', WG_SOURCE_SETUP),
  w('0x8A150048', P + 'MISSING_RESOURCE_FILE', `winget itself is damaged or half-updated. ${WG_UPDATE}`),
  w('0x8A150049', P + 'MSI_INSTALL_FAILED', `The app's own installer started but did not finish. Close the app if it is open, restart the computer and try again. If it still fails, ${MAKER}.`, { vague: true }),
  w('0x8A15004A', P + 'INVALID_MSIEXEC_ARGUMENT', WG_ENTRY),
  w('0x8A15004B', P + 'FAILED_TO_OPEN_ALL_SOURCES', `winget could not reach one of its app catalogs. Check the internet connection and try again. If it repeats, ${lower(WG_RESET)}`),
  w('0x8A15004C', P + 'DEPENDENCIES_VALIDATION_FAILED', WG_ENTRY),
  w('0x8A15004D', P + 'MISSING_PACKAGE', "An app on the list is not in winget's catalog. The log names it; install it from the maker's website."),
  w('0x8A15004E', P + 'INVALID_TABLE_COLUMN', WG_INTERNAL, { vague: true }),
  w('0x8A15004F', P + 'UPGRADE_VERSION_NOT_NEWER', 'The version winget offers is not newer than the one installed, so there is nothing to update.', { level: 'attention' }),
  w('0x8A150050', P + 'UPGRADE_VERSION_UNKNOWN', 'winget cannot tell which version of this app is installed, so it will not update it by itself. Update it from inside the app (usually Help or Settings, Check for updates).', { level: 'attention' }),
  w('0x8A150051', P + 'ICU_CONVERSION_ERROR', WG_INTERNAL, { vague: true }),
  w('0x8A150052', P + 'PORTABLE_INSTALL_FAILED', WG_PORTABLE),
  w('0x8A150053', P + 'PORTABLE_REPARSE_POINT_NOT_SUPPORTED', `The drive this app would go on cannot hold the shortcut winget makes for "portable" apps. ${MAKER_CAP} instead.`),
  w('0x8A150054', P + 'PORTABLE_PACKAGE_ALREADY_EXISTS', 'A copy of this app from another source is already on this computer, so winget left it alone. Update it from inside the app.', { level: 'attention' }),
  w('0x8A150055', P + 'PORTABLE_SYMLINK_PATH_IS_DIRECTORY', WG_PORTABLE),
  w('0x8A150056', P + 'INSTALLER_PROHIBITS_ELEVATION', 'This app installs for one person only and refuses to install while MendKit is running as administrator. Close MendKit, open it normally (not as administrator), and install the app again.', { level: 'attention' }),
  w('0x8A150057', P + 'PORTABLE_UNINSTALL_FAILED', 'The app could not be removed cleanly. Close it, restart the computer and try again.'),
  w('0x8A150058', P + 'ARP_VERSION_VALIDATION_FAILED', WG_ENTRY),
  w('0x8A150059', P + 'UNSUPPORTED_ARGUMENT', `This version of winget does not understand part of the command MendKit gave it. ${WG_UPDATE}`),
  w('0x8A15005A', P + 'BIND_WITH_EMBEDDED_NULL', WG_INTERNAL, { vague: true }),
  w('0x8A15005B', P + 'NESTEDINSTALLER_NOT_FOUND', WG_ARCHIVE),
  w('0x8A15005C', P + 'EXTRACT_ARCHIVE_FAILED', WG_ARCHIVE),
  w('0x8A15005D', P + 'NESTEDINSTALLER_INVALID_PATH', WG_ENTRY),
  w('0x8A15005E', P + 'PINNED_CERTIFICATE_MISMATCH', "winget could not confirm it was talking to Microsoft's real catalog server, so it stopped. Security software or a network that inspects secure traffic does this. Try another internet connection, and check the date and time are right."),
  w('0x8A15005F', P + 'INSTALL_LOCATION_REQUIRED', `This app has to be told where to install, which MendKit does not do. ${MAKER_CAP}, where you can choose the folder.`),
  w('0x8A150060', P + 'ARCHIVE_SCAN_FAILED', 'The antivirus check of the download did not pass, so it was not unpacked. Do not force it. Try again in a day or two, or get it from the maker\'s website.'),
  w('0x8A150061', P + 'PACKAGE_ALREADY_INSTALLED', 'The app is already installed, so nothing needed doing.', { level: 'good' }),
  w('0x8A150062', P + 'PIN_ALREADY_EXISTS', 'This app is already pinned to its version in winget, so nothing changed.', { level: 'attention' }),
  w('0x8A150063', P + 'PIN_DOES_NOT_EXIST', 'This app is not pinned in winget, so there was nothing to change.', { level: 'attention' }),
  w('0x8A150064', P + 'CANNOT_OPEN_PINNING_INDEX', WG_INTERNAL),
  w('0x8A150065', P + 'MULTIPLE_INSTALL_FAILED', 'Some of the apps could not be installed. The log names them; install those one at a time to see why each one failed.', { vague: true }),
  w('0x8A150066', P + 'MULTIPLE_UNINSTALL_FAILED', 'Some of the apps could not be removed. The log names them; remove those one at a time to see why each one failed.', { vague: true }),
  w('0x8A150067', P + 'NOT_ALL_QUERIES_FOUND_SINGLE', "Some of the apps on the list could not be matched to exactly one app in winget's catalog. The log names them; install those from their makers' websites."),
  w('0x8A150068', P + 'PACKAGE_IS_PINNED', 'This app is pinned to its current version in winget, so it is skipped. To allow updates: winget pin remove --id <id>.', { level: 'attention' }),
  w('0x8A150069', P + 'PACKAGE_IS_STUB', 'Only a placeholder for this Microsoft Store app is installed. Open the Microsoft Store and update the app there to get the full version.', { level: 'attention' }),
  w('0x8A15006A', P + 'APPTERMINATION_RECEIVED', 'Windows was shutting down or signing out, so it stopped. Run it again after the restart.', { level: 'attention' }),
  w('0x8A15006B', P + 'DOWNLOAD_DEPENDENCIES', 'Another program that this app needs could not be downloaded. Check the internet connection and try again.'),
  w('0x8A15006C', P + 'DOWNLOAD_COMMAND_PROHIBITED', `The maker does not allow this app's installer to be downloaded for later. Install it directly instead, or ${MAKER}.`, { level: 'attention' }),
  w('0x8A15006D', P + 'SERVICE_UNAVAILABLE', 'A service winget needs is busy or not answering. Wait a few minutes and try again.', { level: 'attention' }),
  w('0x8A15006E', P + 'RESUME_ID_NOT_FOUND', WG_RESUME),
  w('0x8A15006F', P + 'CLIENT_VERSION_MISMATCH', WG_RESUME),
  w('0x8A150070', P + 'INVALID_RESUME_STATE', WG_RESUME),
  w('0x8A150071', P + 'CANNOT_OPEN_CHECKPOINT_INDEX', WG_RESUME),
  w('0x8A150072', P + 'RESUME_LIMIT_EXCEEDED', WG_RESUME),
  w('0x8A150073', P + 'INVALID_AUTHENTICATION_INFO', WG_LOGIN),
  w('0x8A150074', P + 'AUTHENTICATION_TYPE_NOT_SUPPORTED', WG_LOGIN),
  w('0x8A150075', P + 'AUTHENTICATION_FAILED', WG_LOGIN),
  w('0x8A150076', P + 'AUTHENTICATION_INTERACTIVE_REQUIRED', WG_LOGIN),
  w('0x8A150077', P + 'AUTHENTICATION_CANCELLED_BY_USER', 'The sign-in was cancelled, so it stopped. Run it again and complete the sign-in.', { level: 'attention' }),
  w('0x8A150078', P + 'AUTHENTICATION_INCORRECT_ACCOUNT', 'The account that signed in is not the one this app catalog expects. Sign in with the right work or school account, then try again.', { level: 'attention' }),
  w('0x8A150079', P + 'NO_REPAIR_INFO_FOUND', "This app does not offer a repair through winget. Run the app's installer again from the maker's website and choose Repair."),
  w('0x8A15007A', P + 'REPAIR_NOT_APPLICABLE', "This app does not offer a repair through winget. Run the app's installer again from the maker's website and choose Repair."),
  w('0x8A15007B', P + 'EXEC_REPAIR_FAILED', "The app's repair did not finish. Close the app, restart the computer and try again."),
  w('0x8A15007C', P + 'REPAIR_NOT_SUPPORTED', "This kind of app cannot be repaired through winget. Run the app's installer again from the maker's website; it normally repairs in place."),
  w('0x8A15007D', P + 'ADMIN_CONTEXT_ACTION_PROHIBITED', 'This app was installed for one person only, and winget will not change it while MendKit is running as administrator. Close MendKit, open it normally (not as administrator), and try again.', { level: 'attention' }),
  w('0x8A15007E', P + 'SQLITE_CONNECTION_TERMINATED', 'winget was interrupted while reading its catalog. Try again.', { vague: true }),
  w('0x8A15007F', P + 'DISPLAYCATALOG_API_FAILED', WG_STORE),
  w('0x8A150080', P + 'NO_APPLICABLE_DISPLAYCATALOG_PACKAGE', 'The Microsoft Store has no version of this app for this computer (its processor type, Windows version or region).'),
  w('0x8A150081', P + 'SFSCLIENT_API_FAILED', WG_STORE),
  w('0x8A150082', P + 'NO_APPLICABLE_SFSCLIENT_PACKAGE', 'The Microsoft Store has no download of this app for this computer (its processor type, Windows version or region).'),
  w('0x8A150083', P + 'LICENSING_API_FAILED', WG_STORE),
  w('0x8A150084', P + 'SFSCLIENT_PACKAGE_NOT_SUPPORTED', 'This Microsoft Store app cannot be downloaded for later. Install it from the Microsoft Store instead.', { level: 'attention' }),
  w('0x8A150085', P + 'LICENSING_API_FAILED_FORBIDDEN', 'The work or school account signed in does not have permission to get this Microsoft Store app. Whoever manages the account has to allow it.', { level: 'attention' }),
  w('0x8A150086', P + 'INSTALLER_ZERO_BYTE_FILE', 'The download arrived empty. Check the internet connection and try again.'),
  w('0x8A150087', P + 'FONT_INSTALL_FAILED', WG_FONT),
  w('0x8A150088', P + 'FONT_FILE_NOT_SUPPORTED', 'Windows cannot use this kind of font file. Get the font as a TrueType or OpenType file (.ttf or .otf) from its maker.'),
  w('0x8A150089', P + 'FONT_ALREADY_INSTALLED', 'The font is already installed, so nothing needed doing.', { level: 'good' }),
  w('0x8A15008A', P + 'FONT_FILE_NOT_FOUND', WG_ARCHIVE),
  w('0x8A15008B', P + 'FONT_UNINSTALL_FAILED', WG_FONT),
  w('0x8A15008C', P + 'FONT_VALIDATION_FAILED', WG_FONT),
  w('0x8A15008D', P + 'FONT_ROLLBACK_FAILED', WG_FONT),
  w('0x8A15008E', P + 'UPDATE_INSTALL_TECHNOLOGY_MISMATCH', "A newer version exists, but it uses a different kind of installer from the one on this computer, so winget will not update it in place. Download the new installer from the maker's website and run it over the top; your settings are normally kept.", { level: 'attention' }),

  // Install errors
  w('0x8A150101', P + 'INSTALL_PACKAGE_IN_USE', 'The app is open, so it cannot be changed. Close it, including its icon by the clock (right-click, Exit or Quit), then try again.', { level: 'attention' }),
  w('0x8A150102', P + 'INSTALL_INSTALL_IN_PROGRESS', 'Another installation is running (often Windows Update). Wait for it to finish, or restart the computer, then try again.', { level: 'attention' }),
  w('0x8A150103', P + 'INSTALL_FILE_IN_USE', 'A file it needs to replace is in use. Close the app and any open programs (or restart the computer), then try again.', { level: 'attention' }),
  w('0x8A150104', P + 'INSTALL_MISSING_DEPENDENCY', "This app needs another program that is not on this computer. The log names it; install that first (the maker's website lists what the app needs), then try again."),
  w('0x8A150105', P + 'INSTALL_DISK_FULL', 'The drive is full. Free some space (Tools, Free up space), then try again.'),
  w('0x8A150106', P + 'INSTALL_INSUFFICIENT_MEMORY', 'The computer ran out of memory during the installation. Close other programs or restart, then try again.'),
  w('0x8A150107', P + 'INSTALL_NO_NETWORK', 'This installer needs the internet while it runs. Connect to a network, then try again.'),
  w('0x8A150108', P + 'INSTALL_CONTACT_SUPPORT', `The app's own installer reported a fault it could not explain. Restart the computer and try again. If it repeats, ${MAKER} or ask the maker's support.`),
  w('0x8A150109', P + 'INSTALL_REBOOT_REQUIRED_TO_FINISH', 'It was installed, but Windows needs a restart to finish. Restart the computer.', { level: 'attention' }),
  w('0x8A15010A', P + 'INSTALL_REBOOT_REQUIRED_FOR_INSTALL', 'Windows needs a restart before this can be installed. Restart the computer, then try again.', { level: 'attention' }),
  w('0x8A15010B', P + 'INSTALL_REBOOT_INITIATED', 'It was installed and the computer is restarting to finish. Save any open work.', { level: 'attention' }),
  w('0x8A15010C', P + 'INSTALL_CANCELLED_BY_USER', 'It was cancelled, usually by clicking No on the Windows permission box. Run it again and choose Yes.', { level: 'attention' }),
  w('0x8A15010D', P + 'INSTALL_ALREADY_INSTALLED', 'Another version of this app is already installed and the installer will not replace it. Update it from inside the app (usually Help or Settings, Check for updates).', { level: 'attention' }),
  w('0x8A15010E', P + 'INSTALL_DOWNGRADE', 'A newer version of this app is already installed, so there is nothing to do.', { level: 'attention' }),
  w('0x8A15010F', P + 'INSTALL_BLOCKED_BY_POLICY', 'A policy on this computer (school or work management) blocks installing this app. Whoever manages the computer has to allow it.', { level: 'attention' }),
  w('0x8A150110', P + 'INSTALL_DEPENDENCIES', 'Another program that this app needs could not be installed. The log names it; install that one first, then try again.'),
  w('0x8A150111', P + 'INSTALL_PACKAGE_IN_USE_BY_APPLICATION', 'Another program is using this app. Close open programs (or restart the computer), then try again.', { level: 'attention' }),
  w('0x8A150112', P + 'INSTALL_INVALID_PARAMETER', `The app's installer did not accept the way winget started it. ${MAKER_CAP} instead.`),
  w('0x8A150113', P + 'INSTALL_SYSTEM_NOT_SUPPORTED', "This app does not support this computer (its Windows version or processor type). Check the maker's website for what it needs."),
  w('0x8A150114', P + 'INSTALL_UPGRADE_NOT_SUPPORTED', "This app's installer cannot update a copy that is already installed. Update it from inside the app (usually Help or Settings, Check for updates)."),
  w('0x8A150115', P + 'INSTALL_CUSTOM_ERROR', `The app's own installer stopped with an error of its own. Restart the computer and try again. If it repeats, ${MAKER}.`, { vague: true }),

  // Check for package installed status
  w('0x8A150201', S + 'ARP_ENTRY_NOT_FOUND', WG_CHECK),
  w('0x0A150202', S + 'INSTALL_LOCATION_NOT_APPLICABLE', 'winget did not need to check where this app is installed. Nothing is wrong.', { level: 'good' }),
  w('0x8A150203', S + 'INSTALL_LOCATION_NOT_FOUND', WG_CHECK),
  w('0x8A150204', S + 'FILE_HASH_MISMATCH', WG_CHECK),
  w('0x8A150205', S + 'FILE_NOT_FOUND', WG_CHECK),
  w('0x0A150206', S + 'FILE_FOUND_WITHOUT_HASH_CHECK', "The app's files are there; winget did not check their contents. Nothing is wrong.", { level: 'good' }),
  w('0x8A150207', S + 'FILE_ACCESS_ERROR', `winget was refused access to the app's files while checking them. ${ADMIN}`),

  // Configuration errors
  w('0x8A15C001', C + 'INVALID_CONFIGURATION_FILE', WG_CONFIG_FILE),
  w('0x8A15C002', C + 'INVALID_YAML', WG_CONFIG_FILE),
  w('0x8A15C003', C + 'INVALID_FIELD_TYPE', WG_CONFIG_FILE),
  w('0x8A15C004', C + 'UNKNOWN_CONFIGURATION_FILE_VERSION', `The winget configuration file was written for a newer winget. ${WG_UPDATE}`),
  w('0x8A15C005', C + 'SET_APPLY_FAILED', WG_CONFIG_RUN),
  w('0x8A15C006', C + 'DUPLICATE_IDENTIFIER', WG_CONFIG_FILE),
  w('0x8A15C007', C + 'MISSING_DEPENDENCY', WG_CONFIG_FILE),
  w('0x8A15C008', C + 'DEPENDENCY_UNSATISFIED', WG_CONFIG_RUN),
  w('0x8A15C009', C + 'ASSERTION_FAILED', 'This computer does not meet a requirement written in the winget configuration file. The log names which one.'),
  w('0x8A15C00A', C + 'MANUALLY_SKIPPED', 'A step in the winget configuration was skipped on request. Nothing is wrong.', { level: 'attention' }),
  w('0x8A15C00B', C + 'WARNING_NOT_ACCEPTED', 'The winget configuration was not confirmed, so nothing was changed. Run it again and accept the warning to go ahead.', { level: 'attention' }),
  w('0x8A15C00C', C + 'SET_DEPENDENCY_CYCLE', WG_CONFIG_FILE),
  w('0x8A15C00D', C + 'INVALID_FIELD_VALUE', WG_CONFIG_FILE),
  w('0x8A15C00E', C + 'MISSING_FIELD', WG_CONFIG_FILE),
  w('0x8A15C00F', C + 'TEST_FAILED', WG_CONFIG_RUN),
  w('0x8A15C010', C + 'TEST_NOT_RUN', 'The winget configuration was not checked against this computer. Run it again.', { level: 'attention' }),
  w('0x8A15C011', C + 'GET_FAILED', WG_CONFIG_RUN),
  w('0x8A15C012', C + 'HISTORY_ITEM_NOT_FOUND', 'winget has no record of that configuration on this computer. Run the configuration file again from the start.'),
  w('0x8A15C013', C + 'PARAMETER_INTEGRITY_BOUNDARY', `Part of the winget configuration needs administrator rights. ${ADMIN}`),

  // Configuration processor errors
  w('0x8A15C101', C + 'UNIT_NOT_INSTALLED', WG_CONFIG_RUN),
  w('0x8A15C102', C + 'UNIT_NOT_FOUND_REPOSITORY', 'A part that the winget configuration needs could not be found to download. Check the internet connection and the names in the file.'),
  w('0x8A15C103', C + 'UNIT_MULTIPLE_MATCHES', WG_CONFIG_FILE),
  w('0x8A15C104', C + 'UNIT_INVOKE_GET', WG_CONFIG_RUN),
  w('0x8A15C105', C + 'UNIT_INVOKE_TEST', WG_CONFIG_RUN),
  w('0x8A15C106', C + 'UNIT_INVOKE_SET', WG_CONFIG_RUN),
  w('0x8A15C107', C + 'UNIT_MODULE_CONFLICT', WG_CONFIG_RUN),
  w('0x8A15C108', C + 'UNIT_IMPORT_MODULE', WG_CONFIG_RUN),
  w('0x8A15C109', C + 'UNIT_INVOKE_INVALID_RESULT', WG_CONFIG_RUN),
  w('0x8A15C110', C + 'UNIT_SETTING_CONFIG_ROOT', WG_CONFIG_FILE),
  w('0x8A15C111', C + 'UNIT_IMPORT_MODULE_ADMIN', `Part of the winget configuration needs administrator rights. ${ADMIN}`),
  w('0x8A15C112', C + 'NOT_SUPPORTED_BY_PROCESSOR', `This version of winget cannot do what the configuration file asks. ${WG_UPDATE}`),
  w('0x8A15C113', C + 'PROCESSOR_HASH_MISMATCH', 'A program the winget configuration relies on failed its safety check, so it was not run. Run the configuration again; if it repeats, do not force it.'),
  w('0x8A15C114', C + 'PROCESSOR_PATH_CHANGED', 'A program the winget configuration relies on changed while it was being checked, so it was not run. Run the configuration again; if it repeats, do not force it.'),
];

// ---------------------------------------------------------------------------------------------------------
// Windows error numbers. These appear as installer exit codes (the MSI ones), as "Error: 87" from DISM, as
// "System error 5" from net.exe, and inside error codes of the form 0x8007nnnn.
// ---------------------------------------------------------------------------------------------------------

const W_ADMIN = `Windows refused access. ${ADMIN} If it is still refused, security software may be blocking it.`;
const W_IN_USE = 'A file it needs is in use by another program. Close open programs (or restart the computer), then try again.';
const W_FULL = 'The drive is full. Free some space (Tools, Free up space), then try again.';
const W_MEMORY = 'The computer ran out of memory. Close other programs or restart, then try again.';
const W_DRIVE = 'Windows could not read from or write to the drive, which points to a failing drive or a bad connection to it. Back up important files first, then run the drive health check.';
const W_RESTART_FIRST = 'Windows has a restart waiting, and this cannot run until it is done. Restart the computer, then try again.';
const W_SERVICE = 'A Windows service that this needs is not answering. Restart the computer, then try again.';
const W_NETPATH = 'The network place it needs could not be reached. Check the network connection and that the other computer or drive is switched on, then try again.';
const W_TIMEOUT = 'Windows gave up waiting for an answer. Try again; if it repeats, restart the computer first.';
const W_CANCELLED = 'It was cancelled, usually by clicking No on the Windows permission box or Cancel in the installer. Run it again and let it finish.';
const W_MISSING = 'A file or folder it needs could not be found. Try again; if it repeats, the log names what is missing.';
const W_POLICY = 'A policy on this computer (school or work management) does not allow this. Whoever manages the computer has to allow it.';
const W_BAD_PACKAGE = `The installer file is damaged or incomplete, which usually means the download was cut short. Try again; if it repeats, ${MAKER}.`;

export const WIN32_CODES: Record<number, Entry> = {
  2: { message: W_MISSING },
  3: { message: W_MISSING },
  5: { message: W_ADMIN },
  8: { message: W_MEMORY },
  14: { message: W_MEMORY },
  19: { message: 'The drive is write-protected. Slide the lock switch on the card or drive (if it has one), or use another drive.' },
  21: { message: 'The drive is not ready. Check it is plugged in and has finished starting, then try again.' },
  23: { message: W_DRIVE },
  31: { message: 'A device attached to the computer is not working. Unplug it and plug it back in (or restart the computer), then try again.' },
  32: { message: W_IN_USE, level: 'attention' },
  33: { message: W_IN_USE, level: 'attention' },
  39: { message: W_FULL },
  50: { message: 'This version of Windows does not support this step, so there is nothing to fix here.', level: 'attention' },
  53: { message: W_NETPATH },
  67: { message: W_NETPATH },
  87: { message: 'Windows did not accept one of the options, which usually means this version of Windows is too old for this step. Install the waiting Windows updates, then try again.' },
  112: { message: W_FULL },
  121: { message: W_TIMEOUT },
  123: { message: 'A file or folder name has characters Windows does not allow. Rename it (the log shows which), then try again.' },
  206: { message: 'A file name or folder path is too long for Windows. Move it to a shorter path, such as a folder directly on the drive, then try again.' },
  740: { message: `This needs administrator rights. ${ADMIN}`, level: 'attention' },
  1058: { message: 'A Windows service that this needs is turned off. Restart the computer and try again; if it repeats, run "Updates will not install" or ask a technician to turn the service back on.' },
  1115: { message: 'Windows is shutting down or restarting. Run this again once the computer is back up.', level: 'attention' },
  1117: { message: W_DRIVE },
  1168: { message: 'Windows could not find something it expects to have, often after an update that did not finish. Restart the computer; if it repeats, run Standard service to repair Windows files.' },
  1223: { message: W_CANCELLED, level: 'attention' },
  1231: { message: W_NETPATH },
  1314: { message: `This needs administrator rights. ${ADMIN}`, level: 'attention' },
  1326: { message: 'The user name or password was not accepted. Check them and try again.', level: 'attention' },
  1392: { message: W_DRIVE },
  1450: { message: W_MEMORY },
  1455: { message: W_MEMORY },
  1460: { message: W_TIMEOUT },
  1601: { message: 'The Windows Installer service could not be reached. Restart the computer, then try again.' },
  1602: { message: W_CANCELLED, level: 'attention' },
  1603: { message: `The app's installer hit a fault and undid its changes. The usual causes are the app being open, a restart waiting, or too little free space. Close the app, restart the computer and try again. If it still fails, ${MAKER}.` },
  1604: { message: 'The installation was paused before it finished. Run it again to complete it.', level: 'attention' },
  1605: { message: 'Windows has no record of this app being installed, so there was nothing to change. If it should be installed, install it afresh.', level: 'attention' },
  1606: { message: 'The installer could not reach a folder it needs (often a network or moved Documents folder). Sign in with the network connected, or check the folder exists, then try again.' },
  1612: { message: "Windows needs the app's original installer file to change it and cannot find it. Download the same installer again from the maker's website and run it." },
  1613: { message: 'This installer needs a newer Windows Installer. Install the waiting Windows updates, then try again.' },
  1618: { message: 'Another installation is running (often Windows Update). Wait for it to finish, or restart the computer, then try again.', level: 'attention' },
  1619: { message: W_BAD_PACKAGE },
  1620: { message: W_BAD_PACKAGE },
  1622: { message: 'The installer could not write its log file. Check the drive is not full, then try again.' },
  1623: { message: "This installer does not support this computer's language. Download the version for your language from the maker's website." },
  1624: { message: W_BAD_PACKAGE },
  1625: { message: W_POLICY, level: 'attention' },
  1632: { message: 'The temporary folder is full or cannot be used. Free some space (Tools, Free up space), then try again.' },
  1633: { message: "This installer is for a different kind of processor (for example 64-bit or Arm). Download the version that matches this computer from the maker's website." },
  1635: { message: W_BAD_PACKAGE },
  1636: { message: W_BAD_PACKAGE },
  1638: { message: 'Another version of this app is already installed, and the installer will not replace it. Update it from inside the app (usually Help or Settings, Check for updates).', level: 'attention' },
  1639: { message: `The installer did not accept the way it was started. ${MAKER_CAP} instead.` },
  1640: { message: 'Windows only lets an administrator install this during a remote desktop session. Sign in as an administrator, or install it while sitting at the computer.', level: 'attention' },
  1641: { message: 'It was installed and the computer is restarting to finish. Save any open work.', level: 'attention' },
  1642: { message: 'This update does not apply: the app it updates is missing or is a different version. Update the app from inside the app instead.', level: 'attention' },
  1643: { message: W_POLICY, level: 'attention' },
  1644: { message: W_POLICY, level: 'attention' },
  1645: { message: 'Windows does not allow an installation to carry on after a restart in a remote desktop session. Install it while sitting at the computer.', level: 'attention' },
  1654: { message: "This app does not support this version of Windows. Check the maker's website for what it needs." },
  1722: { message: W_SERVICE },
  1726: { message: 'The Windows service doing this work stopped part-way. Run it again; it usually works the second time. If not, restart the computer first.' },
  3010: { message: 'It was installed, but Windows needs a restart to finish. Restart the computer.', level: 'attention' },
  3011: { message: 'It was installed, but Windows needs a restart to finish. Restart the computer.', level: 'attention' },
  3017: { message: W_RESTART_FIRST, level: 'attention' },
  5023: { message: 'Windows was not in a state to do this, often because an update is half-installed. Restart the computer, then try again.' },
  14098: { message: 'The Windows update store is damaged. Run Standard service (it repairs Windows files), restart, then try again.' },
};

/**
 * Exit codes used by the two most common non-MSI installer makers, NSIS and Inno Setup. The low numbers
 * overlap, so each message covers what both mean by it.
 */
export const INSTALLER_CODES: Record<number, Entry> = {
  1: { message: `The app's installer stopped before it began or was cancelled. Run it again; if it repeats, restart the computer first, or ${MAKER}.` },
  2: { message: `The app's installer was cancelled or stopped itself, usually because a window asked a question nobody could answer. ${MAKER_CAP}, where you can answer its questions.`, level: 'attention' },
  3: { message: "The app's installer could not get ready to install. Restart the computer and try again." },
  4: { message: `The app's installer hit a fault part-way through. Close the app if it is open, restart the computer and try again. If it repeats, ${MAKER}.` },
  5: { message: `The app's installer was cancelled part-way, or Windows refused it access. ${ADMIN}`, level: 'attention' },
  6: { message: "The app's installer was stopped by another program. Restart the computer and try again." },
  7: { message: "The app's installer decided it could not go ahead, usually because the app or one of its files is open. Close the app (and its icon by the clock), then try again.", level: 'attention' },
  8: { message: 'The app needs the computer restarted before it can be installed. Restart the computer, then try again.', level: 'attention' },
};

// ---------------------------------------------------------------------------------------------------------
// Windows error codes of the form 0x........ (other than 0x8007nnnn, which are Windows error numbers).
// ---------------------------------------------------------------------------------------------------------

const NET = 'Check the internet connection and try again.';
const N_DNS = `The internet address of the server could not be looked up. ${NET} If websites open normally, run Network fix.`;
const N_CONNECT = `The server could not be reached. ${NET} A firewall, VPN or security program can also block it.`;
const N_DROPPED = `The connection was cut off part-way. ${NET} If it repeats, the server is busy: try later.`;
const N_TLS = "A secure connection could not be made. The usual cause is the computer's date and time being wrong: correct them (Settings, Time & language) and try again. Security software that inspects web traffic can also cause this.";
const N_GONE = `The file is no longer on the server (the maker has moved or replaced it). Try again in a day or two, or ${MAKER}.`;
const N_REFUSED = `The server refused the download. Some servers block certain networks or VPNs. Try another connection, or ${MAKER}.`;
const N_SERVER = 'The server is having trouble or is too busy. Wait a few minutes and try again.';
const WU_STORE = 'The Windows update store is damaged. Run Standard service (it repairs Windows files), restart, then try again.';
const WU_RESET = 'Windows Update is stuck. Run "Updates will not install" in MendKit, restart, then check for updates again.';
const CERT = "Windows did not trust the file's or server's security certificate. Check the computer's date and time are right, install the waiting Windows updates, then try again.";
const APPX = 'The Microsoft Store app could not be installed or updated. Restart the computer, open the Microsoft Store and update it from there.';

export const HRESULTS: Record<string, Entry> = {
  '0x80004004': { message: N_DROPPED },
  '0x80004005': { message: 'Windows reported a fault without saying what it was. Restart the computer and try again; the log may have more detail.', vague: true },
  '0x8000FFFF': { message: 'Windows reported an unexpected fault. Restart the computer and try again.', vague: true },
  '0x80072EE2': { message: `The server took too long to answer. ${NET}` },
  '0x80072EE7': { message: N_DNS },
  '0x80072EFD': { message: N_CONNECT },
  '0x80072EFE': { message: N_DROPPED },
  '0x80072F05': { message: N_TLS },
  '0x80072F06': { message: N_TLS },
  '0x80072F0D': { message: N_TLS },
  '0x80072F7D': { message: N_TLS },
  '0x80072F8F': { message: N_TLS },
  '0x80190190': { message: N_SERVER },
  '0x80190191': { message: N_REFUSED },
  '0x80190193': { message: N_REFUSED },
  '0x80190194': { message: N_GONE },
  '0x801901AD': { message: 'The server is limiting how often it can be asked. Wait a few minutes and try again.', level: 'attention' },
  '0x801901F4': { message: N_SERVER },
  '0x801901F6': { message: N_SERVER },
  '0x801901F7': { message: N_SERVER },
  '0x801901F8': { message: N_SERVER },
  '0x800106BA': { message: 'Microsoft Defender is turned off, usually because another antivirus is installed and doing the job. If that antivirus is up to date, nothing needs fixing.', level: 'attention' },
  '0x80D02002': { message: `The download made no progress and was stopped. ${NET}` },
  // Windows servicing (DISM, updates, optional features)
  '0x800F081F': { message: 'Windows could not find the files it needs to make the repair. Connect to the internet (the files come from Windows Update), run "Updates will not install", then repair again.' },
  '0x800F0906': { message: `Windows could not download the files it needs to make the repair. ${NET} On a managed computer, the update server may not offer them.` },
  '0x800F0907': { message: W_POLICY, level: 'attention' },
  '0x800F0831': { message: WU_STORE },
  '0x800F0922': { message: 'Windows could not finish installing the update. The usual causes are a VPN being connected or too little free space on the hidden startup partition. Disconnect any VPN, restart, and try again.' },
  '0x800F0954': { message: "This computer gets updates from an organisation's own update server, which does not offer this item. Whoever manages the computer has to allow it.", level: 'attention' },
  '0x800F0982': { message: WU_STORE },
  '0x800F0984': { message: WU_STORE },
  '0x800F0986': { message: WU_STORE },
  '0x80240017': { message: 'This update does not apply to this computer, so there is nothing to install.', level: 'attention' },
  '0x8024001E': { message: 'Windows Update was stopping or restarting at that moment. Restart the computer, then try again.', level: 'attention' },
  '0x80240034': { message: `The update could not be downloaded. ${NET} If it repeats, run "Updates will not install".` },
  '0x8024402C': { message: `Windows Update could not look up its server. ${NET} If websites open normally, run Network fix.` },
  '0x80244022': { message: "Microsoft's update server is busy. Wait a while and try again." },
  '0x80246007': { message: WU_RESET },
  '0x80248007': { message: WU_RESET },
  '0x8024A105': { message: WU_RESET },
  '0xC1900101': { message: 'The Windows upgrade was undone because a driver failed during it. Unplug devices that are not needed, update the drivers (graphics, storage and network first), then try again.' },
  '0xC1900200': { message: 'This computer does not meet the requirements for that version of Windows. The Windows 11 upgrade tool in MendKit shows which requirement is not met.', level: 'attention' },
  '0xC1900202': { message: 'This computer does not meet the requirements for that version of Windows. The Windows 11 upgrade tool in MendKit shows which requirement is not met.', level: 'attention' },
  '0xC1900208': { message: 'An installed program is not compatible with the Windows upgrade and is blocking it. Windows Setup names the program; update that program first, then try again.', level: 'attention' },
  '0xC190020E': { message: 'There is not enough free space for the Windows upgrade. Free some space (Tools, Free up space), then try again.' },
  // Certificates and signatures
  '0x800B0100': { message: 'The file is not signed by its maker, so Windows would not trust it. Do not force it; get the file from the maker\'s website.' },
  '0x800B0101': { message: CERT },
  '0x800B0109': { message: CERT },
  '0x800B010A': { message: CERT },
  '0x80096004': { message: 'The file failed its signature check, so it was not run. It is damaged or was altered. Download it again from the maker\'s website.' },
  '0x80096010': { message: 'The file failed its signature check, so it was not run. It is damaged or was altered. Download it again from the maker\'s website.' },
  // Microsoft Store apps
  '0x80073CF0': { message: APPX },
  '0x80073CF3': { message: 'The Microsoft Store app needs another component that could not be updated. Open the Microsoft Store, Downloads, and click Get updates, then try again.' },
  '0x80073CF6': { message: APPX },
  '0x80073CF9': { message: APPX },
  '0x80073D02': { message: 'The app is open, so it cannot be updated. Close it (and anything that uses it), then try again.', level: 'attention' },
  // System Restore and shadow copies
  '0x80042302': { message: 'The Windows service that takes restore points and backups hit a fault. Restart the computer, then try again.' },
  '0x80042306': { message: 'A backup or security program interfered with the restore point. Restart the computer and try again.' },
  '0x81000203': { message: 'System Restore could not work because a Windows service it needs is not running. Restart the computer, then try again.' },
  '0x81000202': { message: 'System Restore is turned off, possibly by a policy on this computer. Turn it on under System Protection, then try again.' },
};

// ---------------------------------------------------------------------------------------------------------
// Exit codes that mean something only for one program.
// ---------------------------------------------------------------------------------------------------------

const LX_LOCK = 'Another program is installing or updating software right now (often the automatic updater). Wait a few minutes for it to finish, then try again.';

export const PROGRAM_EXIT_CODES: Record<string, Record<number, Entry>> = {
  zypper: {
    5: { message: 'This needs administrator rights. Run it again and enter the password when asked.', level: 'attention' },
    6: { message: 'No software sources are set up on this computer, so there is nowhere to install from. Add the distribution\'s sources in YaST, Software Repositories.' },
    7: { message: LX_LOCK, level: 'attention' },
    8: { message: 'A package failed while being installed. Run Standard service (it repairs packages), then try again.' },
    102: { message: 'It finished, but the computer needs a restart to use the new software. Restart the computer.', level: 'attention' },
    103: { message: 'The package manager updated itself and has to run once more to finish. Run the update again.', level: 'attention' },
    104: { message: 'That package is not in the software sources this computer uses. It may have a different name on this distribution.' },
    106: { message: 'Some software sources could not be reached and were skipped. Check the internet connection and try again.', level: 'attention' },
    107: { message: 'The packages were installed, but one reported a fault while setting itself up. Restart the computer; if something does not work, run the update again.', level: 'attention' },
  },
  dnf: {
    200: { message: LX_LOCK, level: 'attention' },
  },
  chkdsk: {
    1: { message: 'The disk check found errors and fixed them.', level: 'attention' },
    2: { message: 'The disk check found things to tidy up but was not asked to fix them. To fix them, run chkdsk C: /f in an administrator terminal and restart.', level: 'attention' },
    3: { message: 'The disk check found errors it could not fix, or could not check the drive. Back up important files first, then repair the drive: in an administrator terminal run chkdsk C: /f and restart.' },
  },
  pkexec: {
    126: { message: 'The password box was closed, so nothing was changed. Run it again and enter the password.', level: 'attention' },
    127: { message: 'The password was not accepted, or this account is not allowed to make changes. Check the password, or sign in with an administrator account.', level: 'attention' },
  },
};

/** Exit codes that every Unix shell uses. Not looked up on Windows, where small numbers mean other things. */
export const SHELL_EXIT_CODES: Record<number, Entry> = {
  124: { message: 'It took too long and was stopped. Try again; if it repeats, restart the computer first.' },
  126: { message: 'The program is there but is not allowed to run. Its permissions are wrong or the system blocks it; installing it again normally fixes that.' },
  130: { message: 'It was stopped before it finished. Run it again when you are ready.', level: 'attention' },
  137: { message: 'The system stopped it, usually because the computer ran out of memory. Close other programs or restart, then try again.' },
  143: { message: 'It was stopped before it finished, usually because the computer was shutting down. Run it again.', level: 'attention' },
};

// ---------------------------------------------------------------------------------------------------------
// Phrases. The first pattern that matches wins, so the specific ones come first and the catch-alls last.
// ---------------------------------------------------------------------------------------------------------

export interface Phrase extends Entry {
  key: string;
  pattern: RegExp;
  /** Only looked for on these platforms. */
  on?: NodeJS.Platform[];
}

const BREW_FIX_OWNER = 'Homebrew cannot write to its own folders. Open Terminal and run: sudo chown -R $(whoami) $(brew --prefix)/* then try again.';
const LX_BROKEN = 'Some installed packages are half-installed or disagree with each other. Run Standard service (it repairs packages), then try again.';
const LX_KEY = "The signing key for a software source is missing or has expired, so its packages cannot be trusted. Run Standard service to refresh the keys; if a source you added yourself is named in the log, get its new key from that source's website.";
const LX_NET = 'The software servers could not be reached. Check the internet connection and try again.';
const LX_FULL = 'The drive is full. Free some space (Tools, Free up space), then try again.';
const LX_ROOT = 'This needs administrator rights. Run it again and enter the password when asked.';
const LX_NOT_FOUND = 'That package is not in the software sources this computer uses. It may have a different name on this distribution, or its source may not be turned on.';
const CLOCK = "The computer's date and time are wrong, so secure connections fail. Correct the date and time, then try again.";

const p = (key: string, pattern: RegExp, message: string, more: Partial<Phrase> = {}): Phrase => ({ key, pattern, message, ...more });

export const PHRASES: Phrase[] = [
  // --- MendKit's own markers ---
  p('timeout', /Stopped: no result after (\d+) minutes/i, 'It gave no result after $1 minutes and was stopped. It may have been waiting on a window that could not be shown. Restart the computer and try again.'),
  p('download-gone', /MK_GONE/, `The maker has removed the download that the app catalog lists, and the catalog has not caught up yet. Try again in a day or two, or ${MAKER}.`),
  p('direct-failed', /MK_DIRECT_FAILED: (.+)/, "It could not be installed through winget or from the maker's own download ($1). Check the internet connection and try again."),

  // --- winget wording ---
  p('winget-missing', /'?winget(\.exe)?'? is not recognized|The term 'winget(\.exe)?' is not recognized|winget\.exe ENOENT/i, 'winget (the Windows app installer) is missing on this computer. Install "App Installer" from the Microsoft Store, then try again.'),
  p('winget-no-package', /No package found matching input criteria/i, `winget's catalog has no app by that name. It may have been renamed or withdrawn. Check the internet connection, or ${MAKER}.`),
  p('winget-not-installed', /No installed package found matching input criteria/i, 'winget does not see this app as installed, so there was nothing to change.', { level: 'attention' }),
  p('winget-source', /Failed when searching source|Failed in attempting to update the source|Failed to update source|Failed to open the source/i, `winget could not reach its app catalog. Check the internet connection and try again. If it repeats, ${lower(WG_RESET)}`),
  p('winget-hash', /Installer hash does not match/i, `The download does not match what winget's catalog expects, so it was not run. The maker has usually just released a new version and the catalog has not caught up. Try again in a day or two, or ${MAKER}.`),
  p('winget-technology', /install technology is different/i, "A newer version exists, but it uses a different kind of installer from the one on this computer, so winget will not update it in place. Download the new installer from the maker's website and run it over the top; your settings are normally kept.", { level: 'attention' }),
  p('winget-admin-context', /cannot be run from an administrator context|not permitted from an administrator context/i, 'This app installs for one person only and refuses while MendKit is running as administrator. Close MendKit, open it normally (not as administrator), and try again.', { level: 'attention' }),
  p('winget-agreements', /agreements? (were|was) not (agreed|accepted)/i, "The licence terms were not accepted, so nothing was installed. Run it again and accept them.", { level: 'attention' }),

  // --- DISM, SFC, chkdsk ---
  p('dism-source', /The source files could not be found/i, 'Windows could not find the files it needs to make the repair. Connect to the internet (the files come from Windows Update), run "Updates will not install", then repair again.'),
  p('dism-not-repairable', /The component store cannot be repaired|component store is not repairable/i, 'The Windows system files are too damaged to repair in place. Back up important files; a technician can then reinstall Windows over itself, which keeps files and apps.'),
  p('dism-pending', /pending (operations|actions?)|reboot is required to complete|requires? a (reboot|restart) (to|before)|system repair pending which requires reboot/i, W_RESTART_FIRST, { level: 'attention' }),
  p('dism-elevation', /Elevated permissions are required to run DISM|You must be an administrator running a console session/i, `This needs administrator rights. ${ADMIN}`, { level: 'attention' }),
  p('dism-winpe', /DISM does not support servicing Windows PE with the \/Online option/i, 'This repair cannot run from the Windows recovery or setup screen. Start Windows normally and run it there.', { level: 'attention' }),
  p('sfc-blocked', /Windows Resource Protection could not perform the requested operation/i, 'The system file check was blocked part-way. Restart the computer and run it again; if it repeats, run the disk check, then try it in Safe Mode.'),
  p('sfc-service', /Windows Resource Protection could not start the repair service/i, 'The Windows service that repairs system files would not start. Restart the computer, then run the system file check again.'),
  p('sfc-unfixed', /found corrupt files but was unable to fix some of them/i, 'Some damaged system files could not be repaired. Run Standard service (its DISM step fetches clean copies), restart, then check again.'),
  p('chkdsk-raw', /The type of the file system is RAW/i, `Windows cannot read the layout of this drive. Do not format it. If its files matter, stop using the drive and use Recover deleted files in MendKit's Tools, or ask a technician.`),
  p('chkdsk-in-use', /Cannot lock current drive|Chkdsk cannot run because the volume is in use|Cannot open volume for direct access/i, 'The drive is in use, so it cannot be checked right now. Close programs using it, or schedule the check for the next restart.', { level: 'attention' }),
  p('chkdsk-protected', /because it is write protected/i, 'The drive is write-protected, so it cannot be repaired. Slide the lock switch on the card or drive (if it has one), then try again.', { level: 'attention' }),
  p('chkdsk-queued', /queued for offline repair|will be fixed (offline|at the next)|run "?chkdsk \/spotfix/i, 'The disk check found problems that can only be fixed while Windows is not running. Restart the computer; Windows repairs the drive as it starts.', { level: 'attention' }),
  p('chkdsk-found', /Windows has (found|scanned the file system and found) problems|found (problems|errors) (with|on|in) the file system|Errors found\.\s+CHKDSK cannot continue in read-only mode/i, 'The disk check found problems with the file system. Back up important files first, then repair the drive: in an administrator terminal run chkdsk C: /f and restart.'),
  p('restore-point-recent', /restore point cannot be created because one has already been created within the past/i, 'Windows had already saved a restore point in the last 24 hours, so it did not save another. The earlier one can be used.', { level: 'attention' }),
  p('restore-disabled', /System Restore is (disabled|turned off)|restore (is|was) disabled by (group )?policy|The service cannot be started, either because it is disabled/i, 'System Restore, or a Windows service this needs, is turned off on this computer. Turn it on (search for "Create a restore point", Configure), then try again.'),

  // --- PowerShell and Windows wording ---
  p('ps-policy', /running scripts is disabled on this system|is not digitally signed\. You cannot run this script/i, W_POLICY, { level: 'attention' }),
  p('ps-language', /ConstrainedLanguage|not supported in this language mode/i, 'Security rules on this computer (school or work management, or an application control policy) limit what scripts may do. Whoever manages the computer has to allow MendKit.', { level: 'attention' }),
  p('win-elevation', /requires elevation|must be run (as|from) an? (administrator|elevated)|administrator privileges? (is|are) required|Requested registry access is not allowed/i, `This needs administrator rights. ${ADMIN}`, { level: 'attention' }),
  p('win-rpc', /The RPC server is unavailable/i, W_SERVICE),
  p('win-in-use', /being used by another process|The process cannot access the file|The action can't be completed because the (file|folder) is open/i, W_IN_USE, { level: 'attention' }),
  p('win-disk-full', /There is not enough space on the disk|not enough (free )?disk space|insufficient disk space/i, W_FULL),
  p('win-bitlocker', /BitLocker.*(locked|recovery key)|drive is locked by BitLocker/i, 'The drive is locked by BitLocker. Unlock it with its password or recovery key (aka.ms/myrecoverykey), then try again.', { level: 'attention' }),
  p('win-defender-blocked', /Operation did not complete successfully because the file contains a virus|blocked by your (antivirus|administrator)|This app has been blocked/i, 'Windows security blocked this file. Do not force it. If you trust where it came from, check Windows Security, Protection history, to see why.'),
  p('win-tamper', /Tamper Protection|blocked by (group )?policy|managed by your organization/i, 'A protection setting or a policy on this computer blocks this change. Open Windows Security to change it by hand, or ask whoever manages the computer.', { level: 'attention' }),

  // --- Homebrew and macOS ---
  p('brew-lock', /Another active Homebrew .* process is already in progress|already locked.*Homebrew/i, 'Homebrew is already busy with another install or update. Wait for it to finish, then try again.', { level: 'attention' }),
  p('brew-clt', /xcrun: error: invalid active developer path|No developer tools installed|Xcode alone is not sufficient|Install the Command Line Tools|Your Command Line Tools are too outdated|xcode-select --install/i, "Apple's Command Line Tools are missing or out of date, and Homebrew needs them. Open Terminal, run: xcode-select --install, follow the window that appears, then try again."),
  p('brew-password', /sudo: a (password|terminal) is required|no tty present and no askpass|Need sudo access on macOS|sudo: no password was provided/i, "This app's installer needs the Mac's password, which MendKit cannot type for you. Open Terminal and run the same brew command there (the log shows it), entering the password when asked."),
  p('brew-not-writable', /The following directories are not writable by your user|is not writable\. You should change the|Permission denied @ (dir_s_mkdir|rb_sysopen|apply2files|rb_file_s_symlink)|Could not symlink/i, BREW_FIX_OWNER),
  p('brew-tap', /homebrew-(core|cask) is a shallow clone|Failed to tap|Tapping .* failed|Error: Invalid tap|not a valid tap|Error: Fetching .* failed|Error: .*homebrew.* not a git repository|Cannot tap .*: invalid syntax in tap/i, "Homebrew's own catalog on this Mac is damaged or half-updated. Open Terminal and run: brew update-reset, then try again."),
  p('brew-unavailable', /No available formula|No formulae or casks found|Cask '.+' is unavailable|No Cask with this name exists|No available formula with the name/i, "Homebrew's catalog has no app by that name; it may have been renamed or withdrawn. Check for updates in MendKit (it refreshes Homebrew) and try again, or get the app from its maker's website."),
  p('brew-app-exists', /It seems there is already an App at/i, 'A copy of this app is already in the Applications folder that Homebrew did not install, so Homebrew left it alone. Update that copy from inside the app (its menu, Check for Updates).', { level: 'attention' }),
  p('brew-checksum', /SHA256 mismatch|Checksum mismatch/i, `The download does not match what the catalog expects, so it was not installed. The maker has usually just released a new version. Try again in a day or two, or ${MAKER}.`),
  p('brew-macos-version', /requires macOS .* or (newer|later)|does not run on macOS versions older than|This cask does not run on macOS versions|This software does not run on macOS versions/i, "This app needs a newer macOS than this Mac has. Update macOS if the Mac supports it, or get an older version of the app from its maker's website.", { level: 'attention' }),
  p('brew-arch', /Cannot install (under Rosetta 2 )?in (the )?(ARM|Intel) default prefix|This cask requires (Intel|Apple Silicon|ARM)|requires Rosetta/i, 'This app is built for the other kind of Mac processor. On an Apple-silicon Mac, run "Install Rosetta" in MendKit first, then try again.', { level: 'attention' }),
  p('brew-download', /Failed to download resource|Download failed on Cask|curl: \((6|7|18|28|35|52|56)\)/i, `The download did not complete. Check the internet connection and try again. If other downloads work, the maker's server is busy: try later.`, { on: ['darwin'] }),
  p('brew-not-installed', /Cask '.+' is not installed|No such keg/i, 'Homebrew does not see this app as installed, so there was nothing to change.', { level: 'attention' }),
  p('mac-quarantine', /is damaged and can.?t be opened|cannot be opened because the developer cannot be verified|com\.apple\.quarantine|Apple (could not|cannot) (verify|check) (it|.+) (is free of|for) mal/i, `macOS blocked the app because it was downloaded from the internet and could not be checked. If you trust where it came from, use "Fix an app that will not open" in MendKit's Tools to clear the block.`, { level: 'attention' }),
  p('mac-update-server', /Can.?t connect to the Apple Software Update server|The network connection was lost|The Internet connection appears to be offline/i, "Apple's update server could not be reached. Check the internet connection and try again."),
  p('tmutil-destination', /No destinations configured|backup destination .*(not|could not be) (found|available|mounted)|Backup disk not available/i, 'Time Machine has no backup drive it can use. Connect the backup drive, or choose one in System Settings, General, Time Machine, then try again.', { level: 'attention' }),
  p('tmutil-running', /Backup session is already running|backup is already (running|in progress)/i, 'A Time Machine backup is already running. Wait for it to finish, then try again.', { level: 'attention' }),
  p('mac-snapshot', /Failed to create local snapshot/i, 'macOS could not save a snapshot, usually because the disk is nearly full. Free some space (Tools, Free up space), then try again.'),
  p('brew-net', /fatal: unable to access 'https:\/\/github\.com|Failed to connect to (github\.com|ghcr\.io|formulae\.brew\.sh)/i, 'Homebrew could not reach its servers. Check the internet connection, then try again.'),
  p('mac-fda', /(\/(Library|Users|Volumes|private|System)\/|\.Trash)[^\n]*: Operation not permitted/i, 'macOS did not allow it. Give MendKit Full Disk Access in System Settings, Privacy & Security, Full Disk Access, then quit and reopen MendKit and try again.', { on: ['darwin'], level: 'attention' }),
  p('mac-sip', /System Integrity Protection is (on|enabled)|protected by System Integrity Protection|SIP is enabled/i, "macOS protects this part of the system, so it cannot be changed from here. That is normal and safe; nothing needs fixing.", { on: ['darwin'], level: 'attention' }),
  p('mac-root', /must be run as root|requires root|you must be root|Must be run as root/i, 'This needs the administrator password. Run it again and enter the password when asked.', { on: ['darwin'], level: 'attention' }),

  // --- Linux tools ---
  p('timeshift-running', /Another instance of (this application|timeshift) is running/i, 'Timeshift is already open or busy. Close it, or wait for it to finish, then try again.', { level: 'attention' }),
  p('timeshift-setup', /Select backup device|backup device (is )?not (selected|specified|available)|Snapshot device (is )?not (selected|available)/i, 'Timeshift has not been set up yet. Open Timeshift once, choose the drive to keep snapshots on, then try again.', { level: 'attention' }),
  p('fwupd-power', /not on AC power|battery (level )?(is )?too low|AC power is required/i, 'Plug in the charger first. Firmware is only updated on mains power, so a flat battery cannot interrupt it.', { level: 'attention' }),
  p('no-package-manager', /NO_PACKAGE_MANAGER/, "MendKit does not know this distribution's package manager, so it could not install this. Install it with the distribution's own software app instead."),

  // --- Linux package managers ---
  p('apt-lock', /Could not get lock|Unable to acquire the dpkg frontend lock|Unable to lock the administration directory|is held by process \d+|Waiting for cache lock/i, LX_LOCK, { level: 'attention' }),
  p('apt-interrupted', /dpkg was interrupted, you must manually run/i, 'An earlier install was interrupted and has to be finished first. Run Standard service (it finishes interrupted installs), then try again.'),
  p('apt-broken', /Unmet dependencies|You have held broken packages|but it is not going to be installed|Try 'apt --fix-broken install'|dependency problems - leaving unconfigured/i, LX_BROKEN),
  p('apt-key', /NO_PUBKEY|EXPKEYSIG|KEYEXPIRED|The following signatures (couldn't be verified|were invalid)|is not signed|GPG error/i, LX_KEY),
  p('apt-clock', /Release file for .* is not valid yet|is not valid yet \(invalid for another/i, CLOCK),
  p('apt-source-gone', /does not have a Release file|404\s+Not Found \[IP|The repository .* (no longer has|does not have) a Release file/i, 'A software source this computer uses has gone or moved. Run "Turn off broken software sources" in MendKit, then try again.'),
  p('apt-hash', /Hash Sum mismatch|File has unexpected size/i, 'A download arrived damaged, usually because the server was updating at that moment. Wait a few minutes and try again.'),
  p('apt-no-package', /Unable to locate package|has no installation candidate|Couldn't find any package/i, LX_NOT_FOUND),
  p('apt-dpkg-error', /Sub-process \/usr\/bin\/dpkg returned an error code/i, 'A package failed while setting itself up. Run Standard service (it finishes and repairs installs), then try again. The log names the package.'),
  p('apt-net', /Temporary failure resolving|Could not resolve '|Failed to fetch|Could not connect to .*:\d+|Some index files failed to download/i, LX_NET),
  p('boot-full', /No space left on device.*\/boot|\/boot.* (is full|No space left)|not enough free space on \/boot|You don't have enough free space in \/boot/i, 'The small startup area (/boot) is full, usually with old kernels. Run Standard service to remove the old ones, then try again.'),
  p('apt-space', /You don't have enough free space in/i, LX_FULL),
  p('dnf-lock', /Waiting for process with pid \d+ to finish|Another app is currently holding the (yum|dnf) lock|Failed to obtain the transaction lock|\/var\/lib\/rpm\/\.rpm\.lock/i, LX_LOCK, { level: 'attention' }),
  p('dnf-key', /GPG check FAILED|Public key for .* is not (installed|trusted)|GPG Keys? .* (is|are) (not correct|already installed but)|signature .* NOKEY|Signature verification failed/i, LX_KEY),
  p('dnf-net', /Failed to download metadata for repo|Cannot download repomd\.xml|All mirrors were tried|Cannot prepare internal mirrorlist|Curl error \(\d+\)|Download \(curl\) error|Timeout exceeded when accessing/i, LX_NET),
  p('dnf-conflict', /nothing provides|conflicting requests|none of the providers can be installed|Transaction test error|file .* conflicts with file from package|package .* is filtered out by (modular|exclude) filtering/i, 'Packages on this computer disagree about which versions they need. Run all waiting updates first (Updates in MendKit), restart, then try again. The log lists the packages involved.'),
  p('dnf-no-package', /No match for argument|Unable to find a match|No package .* available|Package '.+' not found|No provider of '.+' found/i, LX_NOT_FOUND),
  p('dnf-space', /At least \d+\s?MB more space needed|Disk Requirements:|installing package .* needs \d+\s?[KMG]?B? (more space )?on the/i, LX_FULL),
  p('rpmdb', /rpmdb open failed|DB_RUNRECOVERY|rpmdb.*(corrupt|damaged)|cannot open Packages (index|database)/i, 'The record of installed packages is damaged. Restart the computer and try again; if it repeats, a technician needs to rebuild it (rpm --rebuilddb).'),
  p('pacman-lock', /unable to lock database|db\.lck/i, LX_LOCK, { level: 'attention' }),
  p('pacman-key', /signature from .* is (unknown trust|invalid|marginal trust)|invalid or corrupted package \(PGP signature\)|key .* could not be (looked up|imported)|keyring is not writable|unknown public key|required key missing from keyring/i, 'The package signing keys on this computer are out of date. Run "Fix package signing keys" in MendKit, then try again.'),
  p('pacman-net', /failed to synchronize (all|any) databases|failed retrieving file|failed to update (core|extra|community|multilib)|Cannot fetch updates|error: failed to init transaction.*download/i, LX_NET),
  p('pacman-conflict', /exists in filesystem|conflicting files|unable to satisfy dependency|could not satisfy dependencies|breaks dependency|are in conflict/i, 'Packages on this computer disagree with each other. Run a full system update first (Updates in MendKit), restart, then try again. The log lists the packages or files involved.'),
  p('pacman-no-package', /target not found/i, LX_NOT_FOUND),
  p('pacman-space', /Partition .* too full|not enough free disk space/i, LX_FULL),
  p('pacman-corrupt', /invalid or corrupted (package|database)|corrupted package/i, 'A download arrived damaged. Run the update again; the damaged file is fetched afresh.'),
  p('zypper-lock', /System management is locked by the application with pid|zypp is locked|is locked by the application/i, LX_LOCK, { level: 'attention' }),
  p('zypper-repo', /Valid metadata not found at specified URL|Repository '.+' is invalid|Problem retrieving files from/i, LX_NET),
  p('flatpak-remote', /Remote "?flathub"? not found|No remote refs found|Unable to load summary from remote|While fetching .*: |Can't load uri/i, 'The Flathub app store is not set up or could not be reached. Run "Turn on Flathub" in MendKit, check the internet connection, then try again.'),
  p('flatpak-no-app', /Nothing matches|No such ref|not found in remote|No matching refs/i, 'Flathub has no app by that name; it may have been renamed or withdrawn.'),
  p('flatpak-key', /GPG signatures found, but none are in trusted keyring|Can't check signature|GPG verification enabled, but no signatures found/i, 'The Flathub signing key on this computer is missing or out of date. Run "Turn on Flathub" in MendKit to set it up again, then try again.'),
  p('flatpak-space', /Not enough disk space|min-free-space-size|would be exceeded, at least/i, LX_FULL),
  p('flatpak-auth', /Flatpak system operation .* not allowed for user|not allowed for user/i, LX_ROOT, { level: 'attention' }),
  p('snap-busy', /has running apps|has "?.+"? change in progress|snap ".+" is busy/i, 'The app is open or still being updated. Close it, wait a minute, then try again.', { level: 'attention' }),
  p('snap-net', /cannot communicate with server|unable to contact snap store|cannot refresh.*(timeout|network)/i, 'The Snap store could not be reached. Check the internet connection and try again.'),
  p('linux-root', /are you root\?|you cannot perform this operation unless you are root|This command has to be run (with superuser privileges|under the root user)|Root privileges are required|must be (run as )?root|needs to be run as root|must be superuser/i, LX_ROOT, { on: ['linux'], level: 'attention' }),
  p('linux-secureboot', /Required key not available|Lockdown: .* is restricted|Key was rejected by service/i, 'Secure Boot refused a driver that is not signed for this computer. Either approve the driver at the next start (the blue MOK screen: Enroll MOK, Continue, enter the password), or turn Secure Boot off in the firmware settings.', { on: ['linux'], level: 'attention' }),

  // --- Asking for the password (macOS and Linux) ---
  p('auth-dismissed', /Request dismissed|Error executing command as another user: Request dismissed|User cancell?ed|user canceled/i, 'The password box was closed, so nothing was changed. Run it again and enter the password.', { level: 'attention' }),
  p('auth-failed', /Authentication fail(ed|ure)|incorrect password attempts?|Sorry, try again|Not authorized|is not in the sudoers file|AuthorizationExecuteWithPrivileges failed/i, 'The password was not accepted, or this account is not allowed to make changes. Check the password, or sign in with an administrator account.', { level: 'attention' }),

  // --- Anything, anywhere ---
  p('cert-clock', /certificate (has expired|is not yet valid)|SSL certificate problem|certificate verify failed|CERT_(HAS_EXPIRED|NOT_YET_VALID)|x509: certificate/i, "A secure connection could not be made because a security certificate was not accepted. The usual cause is the computer's date and time being wrong: correct them and try again."),
  p('disk-full', /No space left on device|ENOSPC|disk (is )?full|Disk quota exceeded/i, LX_FULL),
  p('read-only', /Read-only file system|EROFS|media is write[- ]protected/i, 'The drive can only be read, not written to. If it has a lock switch, slide it. If this is the main drive, it has switched to read-only to protect itself after an error: back up important files and run the drive health check.'),
  p('io-error', /Input\/output error|\bEIO\b|I\/O device error|cyclic redundancy check/i, 'The drive could not be read or written, which points to a failing drive or a bad cable. Back up important files first, then run the drive health check.'),
  p('out-of-memory', /Out of memory|Cannot allocate memory|\bENOMEM\b|not enough memory|insufficient memory|OutOfMemoryException/i, 'The computer ran out of memory. Close other programs or restart, then try again.'),
  p('busy', /Device or resource busy|\bEBUSY\b|Text file busy|Resource busy|target is busy/i, 'Something else is using it right now. Close programs that have it open (or restart the computer), then try again.', { level: 'attention' }),
  p('network', /Could not resolve host|Name or service not known|Temporary failure in name resolution|\bENOTFOUND\b|\bEAI_AGAIN\b|Network is unreachable|No route to host|Connection refused|Connection reset|\bECONNRESET\b|\bECONNREFUSED\b|\bENETUNREACH\b|The remote name could not be resolved|Unable to connect to the remote server|No such host is known|The network path was not found/i, 'The internet or network could not be reached. Check the connection (run Network check) and try again.'),
  p('timed-out', /timed out|\bETIMEDOUT\b|Timeout was reached|The operation has timed out|The semaphore timeout period has expired/i, 'It gave up waiting for an answer. Check the internet connection and try again; if it repeats, restart the computer first.'),
  p('access-denied-win', /Access is denied|Access to the (path|registry key) .* is denied|UnauthorizedAccess|PermissionDenied/i, W_ADMIN),
  p('permission', /Permission denied|\bEACCES\b|\bEPERM\b|Operation not permitted/i, 'It was not allowed to change a file or setting. Run it again and enter the administrator password when asked; if it repeats, the file belongs to another account or is protected by the system.'),
  p('not-admin', /MK_NOT_ADMIN/, `It may need administrator rights. ${ADMIN}`, { level: 'attention' }),
  p('not-found', /is not recognized as (an internal or external command|the name of a cmdlet)|command not found|No such file or directory|\bENOENT\b|cannot find the (file|path) specified|Cannot find path/i, 'A program or file that this step needs is missing on this computer. The log names it; install it or put it back, then try again.'),
];

// ---------------------------------------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------------------------------------

const norm = (hex: string) => '0x' + hex.replace(/^0x/i, '').toUpperCase().padStart(8, '0');
const WINGET_BY_HEX = new Map(WINGET_CODES.map((c) => [norm(c.hex), c]));
const HRESULT_BY_HEX = new Map(Object.entries(HRESULTS).map(([k, v]) => [norm(k), v]));

/** An exit code as Windows writes it: 2316632070 and -1978335226 are both 0x8A150006. */
export function toHex(code: number): string {
  return '0x' + (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

/** The same code as a signed 32-bit number, as PowerShell's $LASTEXITCODE shows it. */
export function toSigned(code: number): number {
  return code | 0;
}

/** "Exit code 2316632070 (0x8A150006)" for codes that are really Windows error codes; small ones are left as they are. */
export function exitCodeLabel(code: number | null): string {
  if (code === null) return 'Exit code unknown';
  return code > 0xffff || code < 0 ? `Exit code ${code} (${toHex(code)})` : `Exit code ${code}`;
}

function entry(e: Entry | undefined, key: string): (Explanation & { vague: boolean }) | null {
  return e ? { message: e.message, level: e.level ?? 'problem', key, vague: !!e.vague } : null;
}

/** Looks up a full 32-bit code: winget's own, a known Windows code, or a Windows error number wrapped as 0x8007nnnn. */
function lookupHex(hex: string): (Explanation & { vague: boolean }) | null {
  const h = norm(hex);
  const direct = entry(WINGET_BY_HEX.get(h) ?? HRESULT_BY_HEX.get(h), h);
  if (direct) return direct;
  if (/^0x8007/.test(h)) return entry(WIN32_CODES[parseInt(h.slice(6), 16)], h);
  return null;
}

/** Explains one code on its own: decimal (signed or unsigned), or hex. For "what does this code mean" lookups. */
export function explainCode(code: number | string): Explanation | null {
  const n = typeof code === 'number' ? code : /^0x/i.test(code.trim()) ? parseInt(code, 16) : Number(code);
  if (!Number.isFinite(n)) return null;
  const big = n > 0xffff || n < 0;
  const found = big ? lookupHex(toHex(n)) : entry(WIN32_CODES[n], `error ${n}`);
  return found ? { message: found.message, level: found.level, key: found.key } : null;
}

/** What an installer's own exit code means, as winget reports it in "Installer failed with exit code: N". */
export function explainInstallerCode(text: string): Explanation | null {
  const raw = text.trim();
  const n = /^0x/i.test(raw) ? parseInt(raw, 16) : Number(raw);
  if (!Number.isFinite(n)) return null;
  const key = `installer exit ${raw}`;
  if (n > 0xffff || n < 0) {
    const big = lookupHex(toHex(n));
    if (big) return { message: big.message, level: big.level, key };
  } else {
    const small = entry(INSTALLER_CODES[n] ?? WIN32_CODES[n], key);
    if (small) return { message: small.message, level: small.level, key };
  }
  return {
    key,
    level: 'problem',
    message: `The app's own installer stopped with its own error number (${raw}), which only its maker can explain. Close the app if it is open, restart the computer and try again. If it repeats, ${MAKER}.`,
  };
}

const HEX_IN_TEXT = /\b0x[0-9a-f]{8}\b/gi;
// MpCmdRun and a few others write the code without its 0x: "failed with hr=80070652".
const HR_IN_TEXT = /\bhr\s*=\s*(?:0x)?([0-9a-f]{8})\b/gi;
// A full error code written as a plain number: negative (-1978335226) or above two thousand million.
const DECIMAL_IN_TEXT = /(?<![\w.])(-(?:1|2)\d{9}|[2-4]\d{9})(?![\w.])/g;
const INSTALLER_EXIT = /(?:Installer|Uninstall(?:er)?) failed with exit code:?\s*(-?\d+|0x[0-9a-f]+)/gi;
const DISM_ERROR = /^\s*Error:\s*(0x[0-9a-f]{8}|\d{1,5})\s*$/gim;

function last(re: RegExp, text: string): RegExpExecArray | null {
  let found: RegExpExecArray | null = null;
  for (const m of text.matchAll(re)) found = m as RegExpExecArray;
  return found;
}

function program(exec: string | undefined, args: string[] | undefined): string {
  const names = [exec ?? '', ...(args ?? []).slice(0, 3)].map((a) => a.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase());
  return names.find((n) => n in PROGRAM_EXIT_CODES) ?? names[0] ?? '';
}

export interface FailureContext {
  /** The program that ran, and its arguments, so exit codes that mean something only for that program can be read. */
  exec?: string;
  args?: string[];
  platform?: NodeJS.Platform;
}

/**
 * Explains a failed step from what it printed and its exit code, or returns null when nothing is recognised.
 *
 * Order, most specific first: an installer's own exit code that winget passed on; a specific error code (the
 * exit code, then the last one printed); a known phrase; and only then the catch-all codes that say little
 * more than "it failed".
 */
export function explainFailure(output: string, exitCode: number | null = null, ctx: FailureContext = {}): Explanation | null {
  const text = output.slice(-20000);
  const platform = ctx.platform ?? process.platform;
  const strip = (e: Explanation & { vague?: boolean }): Explanation => ({ message: e.message, level: e.level, key: e.key });
  let vague: Explanation | null = null;
  const consider = (e: (Explanation & { vague: boolean }) | null): Explanation | null => {
    if (!e) return null;
    if (!e.vague) return strip(e);
    vague ??= strip(e);
    return null;
  };

  // 1. The installer's own exit code, passed on by winget.
  const inst = last(INSTALLER_EXIT, text);
  if (inst) {
    const e = explainInstallerCode(inst[1]);
    if (e) return e;
  }

  // 2. The exit code itself, when it is a full Windows error code.
  if (exitCode !== null && (exitCode > 0xffff || exitCode < 0)) {
    const e = consider(lookupHex(toHex(exitCode)));
    if (e) return e;
  }

  // 3. The last known error code printed, as hex or as a plain number.
  const codes: { index: number; hex: string }[] = [];
  for (const m of text.matchAll(HEX_IN_TEXT)) codes.push({ index: m.index ?? 0, hex: m[0] });
  for (const m of text.matchAll(HR_IN_TEXT)) codes.push({ index: m.index ?? 0, hex: `0x${m[1]}` });
  for (const m of text.matchAll(DECIMAL_IN_TEXT)) codes.push({ index: m.index ?? 0, hex: toHex(Number(m[1])) });
  codes.sort((a, b) => b.index - a.index);
  for (const c of codes) {
    const found = lookupHex(c.hex);
    if (!found) continue;
    const e = consider(found);
    if (e) return e;
  }

  // 4. "Error: 87" from DISM and "System error 5 has occurred" from net.exe are Windows error numbers.
  const dism = /Deployment Image Servicing|DISM/i.test(text) ? last(DISM_ERROR, text) : null;
  const sys = /System error (\d+) has occurred/i.exec(text);
  for (const raw of [dism?.[1], sys?.[1]]) {
    if (!raw) continue;
    const e = /^0x/i.test(raw) ? consider(lookupHex(raw)) : consider(entry(WIN32_CODES[Number(raw)], `error ${raw}`));
    if (e) return e;
  }

  // 5. Known phrases.
  for (const ph of PHRASES) {
    if ((ph.on && !ph.on.includes(platform))) continue;
    const m = ph.pattern.exec(text);
    if (m) return { key: ph.key, level: ph.level ?? 'problem', message: ph.message.replace(/\$(\d)/g, (_x, d) => (m[Number(d)] ?? '').trim()) };
  }

  // 6. Exit codes that mean something for this one program, then the ones every Unix shell uses.
  if (exitCode !== null) {
    const own = entry(PROGRAM_EXIT_CODES[program(ctx.exec, ctx.args)]?.[exitCode], `exit ${exitCode}`);
    if (own) return strip(own);
    const exe = (ctx.exec ?? '').replace(/^.*[\\/]/, '').toLowerCase();
    // DISM, msiexec, wusa and wbadmin exit with the Windows error number itself.
    if (/^(dism|msiexec|wusa|wbadmin)(\.exe)?$/.test(exe)) {
      const e = consider(entry(WIN32_CODES[exitCode], `exit ${exitCode}`));
      if (e) return e;
    }
    if (platform !== 'win32' && !/\.exe$/.test(exe)) {
      const e = entry(SHELL_EXIT_CODES[exitCode], `exit ${exitCode}`);
      if (e) return strip(e);
    }
  }

  // 7. A catch-all code is better than nothing.
  return vague;
}

/**
 * The line shown for a failed step: the step's own first sentence ("Firefox could not be installed."),
 * then why and what to do next.
 */
export function withReason(problem: string, why: Explanation): string {
  const lead = /^.*?[.!?](?=\s|$)/.exec(problem.trim())?.[0] ?? problem.trim();
  return why.message.startsWith(lead) ? why.message : `${lead} ${why.message}`;
}

/** How many codes and phrases are covered, for the tests and the release notes. */
export function coverage(): { winget: number; windowsErrors: number; installer: number; hresults: number; programExitCodes: number; shellExitCodes: number; phrases: number; total: number } {
  const c = {
    winget: WINGET_CODES.length,
    windowsErrors: Object.keys(WIN32_CODES).length,
    installer: Object.keys(INSTALLER_CODES).length,
    hresults: Object.keys(HRESULTS).length,
    programExitCodes: Object.values(PROGRAM_EXIT_CODES).reduce((n, t) => n + Object.keys(t).length, 0),
    shellExitCodes: Object.keys(SHELL_EXIT_CODES).length,
    phrases: PHRASES.length,
  };
  return { ...c, total: Object.values(c).reduce((a, b) => a + b, 0) };
}
