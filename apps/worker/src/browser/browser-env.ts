/**
 * Environment variables given to browser processes. By default Playwright passes the worker's whole
 * environment (API key, internal token) to the browser; the process opening foreign sites shouldn't see
 * them. Only what it needs to run is passed.
 */
const ALLOWED =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|TMP|TEMP|DISPLAY|WAYLAND_DISPLAY|LD_LIBRARY_PATH|XDG_[A-Z_]+|FONTCONFIG_[A-Z]+|DBUS_SESSION_BUS_ADDRESS|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|COMMONPROGRAMFILES(?:\(X86\))?|NUMBER_OF_PROCESSORS|PROCESSOR_[A-Z0-9_]+|OS|PLAYWRIGHT_BROWSERS_PATH|DETECTLINE_RUN_MARK)$/i;

export function browserEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && ALLOWED.test(name)) out[name] = value;
  }
  return out;
}
