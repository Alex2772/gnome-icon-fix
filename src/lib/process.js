// What /proc tells us about the process behind a window, and how to turn
// the Windows paths a Wine process shows into host paths.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {basename, canonical, exists, home} from './util.js';

const decoder = new TextDecoder();

// Programs that only run others: launchers name theirs (launchers.js,
// binaries) when nothing on their command line tells (`steam steam://...`).
// Every other runner is told by what follows it (isRunner()).
export const GENERIC_BINARIES = new Set();

const WINE_LOADER = /^wine(?:64)?(?:-preloader)?$/;

// Whether a command line argument names a program another one runs: a
// Windows program (for Wine), a file that can be run (its executable bit,
// or a script, a Windows program, an AppImage: anything the shared MIME
// database counts as executable) or a command on PATH. A document, a
// setting's value, a URL is not one.
export function isProgramArg(arg) {
    if (!arg || arg.startsWith('-') || arg.includes('://') || /^\d+$/.test(arg))
        return false;
    if (/^[A-Za-z]:[\\/]/.test(arg) || /\.(exe|lnk|bat|msi)$/i.test(arg))
        return true;
    const path = arg.includes('/') ? arg : GLib.find_program_in_path(arg);
    if (!path)
        return false;
    let info;
    try {
        info = Gio.File.new_for_path(path).query_info(
            'standard::type,standard::fast-content-type,access::can-execute', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return false;
    }
    return info.get_file_type() === Gio.FileType.REGULAR &&
        (info.get_attribute_boolean('access::can-execute') ||
         Gio.content_type_is_a(info.get_attribute_string('standard::fast-content-type'), 'application/x-executable'));
}

// The positions of argv's words that may be a program: not options, URLs,
// variables (VAR=value) or numbers.
function words(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg && !arg.startsWith('-') && !arg.includes('://') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg) && !/^\d+$/.test(arg))
            out.push(i);
    }
    return out;
}

// The program an argv runs, past whatever runs it: interpreters (`python3
// app.py`), wrappers (`gamemoderun`, `gamescope -w 1920 -- game`), Wine's
// `start` and `flatpak run`. A word is the program unless another program
// or a URL follows it (isProgramArg()), or it is a launcher's own
// (GENERIC_BINARIES).
// {path} (for Wine, the .exe; ran: whether something ran it), {flatpak:
// appId}, or null.
export function programFromArgv(argv) {
    const at = words(argv);
    for (let n = 0; n < at.length; n++) {
        const i = at[n];
        const arg = argv[i];
        const base = basename(arg).toLowerCase();
        if (base === 'flatpak' && argv[i + 1] === 'run') {
            const appId = argv.slice(i + 2).find(a => !a.startsWith('-'));
            return appId ? {flatpak: appId.toLowerCase()} : null;
        }
        const afterWine = i > 0 && isWineBinary(argv[i - 1]);
        // `wine start [/unix|/wait|...] <file>`: its switches are words too.
        if (base === 'start.exe' || (base === 'start' && afterWine)) {
            while (n + 1 < at.length && /^\/[a-z]+$/i.test(argv[at[n + 1]]))
                n++;
            continue;
        }
        // Followed by a program, or by a URL it opens (`steam steam://...`).
        const runs = at.slice(n + 1).some(j => isProgramArg(argv[j])) || argv.slice(i + 1).some(a => a.includes('://'));
        if (GENERIC_BINARIES.has(base) || isWineBinary(arg) || runs)
            continue;
        return {path: arg, ran: n > 0};
    }
    return null;
}

export function isWineBinary(path) {
    return WINE_LOADER.test(basename(path).toLowerCase());
}

export function isWineProcess(proc) {
    return isWineBinary(proc.exe ?? '') ||
        /\.exe$/i.test(proc.argv[0] ?? '');
}

// Wine shows programs as "C:\...\game.exe" or "Z:\home\...\game.exe". Z: is
// the host root; other drives are links in the prefix's dosdevices.
export function wineToHost(path, prefix) {
    const m = path.match(/^([A-Za-z]):[\\/](.*)$/);
    if (!m)
        return canonical(path);
    const rest = m[2].replace(/\\/g, '/');
    const drive = m[1].toLowerCase();
    if (drive === 'z')
        return canonical(`/${rest}`);
    if (!prefix)
        return null;
    const link = `${prefix}/dosdevices/${drive}:`;
    let target;
    try {
        target = GLib.file_read_link(link);
    } catch {
        return null;
    }
    return canonical(target.startsWith('/') ? `${target}/${rest}` : `${prefix}/dosdevices/${target}/${rest}`);
}

// The host path of the Windows program a Wine process runs, as the kernel
// sees it: Wine maps the .exe into memory, so /proc/<pid>/maps has its real
// path whatever drive letter argv shows (umu gives the game folder a letter
// of its own). Found by the program's file name; null if it isn't mapped.
export function mappedProgram(pid, program) {
    if (!(pid > 0) || !program)
        return null;
    let maps;
    try {
        maps = decoder.decode(GLib.file_get_contents(`/proc/${pid}/maps`)[1]);
    } catch {
        return null;
    }
    // One search over the whole file for the lines that end in its name
    // (address perms offset dev inode path, which may contain spaces): a
    // game maps thousands of files.
    const name = basename(program).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const line = new RegExp(`^\\S+ \\S+ \\S+ \\S+ \\S+\\s+(/.*/${name})$`, 'gim');
    let m;
    while ((m = line.exec(maps))) {
        // A sandboxed process has its own mount namespace, but Flatpak and
        // Steam's runtime keep the home folder at the same place.
        if (exists(m[1]))
            return canonical(m[1]);
    }
    return null;
}

// The shared libraries a process has loaded (/proc/<pid>/maps), each
// once; [] if they can't be read.
export function mappedLibraries(pid, procDir = '/proc') {
    if (!(pid > 0))
        return [];
    let maps;
    try {
        maps = decoder.decode(GLib.file_get_contents(`${procDir}/${pid}/maps`)[1]);
    } catch {
        return [];
    }
    return [...new Set(maps.match(/\/\S*\/lib[^/\s]+\.so(?:\.[\d.]+)?$/gm) ?? [])];
}

// Chromium and Electron programs rewrite their process title: the whole
// command line becomes one string ("/opt/App/app --no-sandbox"), and the
// environment after it reads empty. Split such a title back into argv at
// the longest beginning that is a file, as paths may hold spaces too.
export function splitTitle(argv) {
    if (argv.length !== 1 || !argv[0].startsWith('/') || !argv[0].includes(' ') || exists(argv[0]))
        return argv;
    const title = argv[0];
    for (let end = title.lastIndexOf(' '); end > 0; end = title.lastIndexOf(' ', end - 1)) {
        if (exists(title.slice(0, end)))
            return [title.slice(0, end), ...title.slice(end + 1).split(' ').filter(Boolean)];
    }
    return argv;
}

// envKeys: the environment variables to keep (all of a Proton game's
// environment is tens of kilobytes; the sources need a handful).
export function readProcess(pid, envKeys) {
    const info = {pid, argv: [], exe: null, cwd: null, env: {}};
    if (!pid || pid <= 0)
        return info;

    try {
        info.argv = splitTitle(decoder.decode(GLib.file_get_contents(`/proc/${pid}/cmdline`)[1]).split('\0').filter(Boolean));
    } catch {}

    for (const link of ['exe', 'cwd']) {
        try {
            info[link] = GLib.file_read_link(`/proc/${pid}/${link}`).replace(/ \(deleted\)$/, '');
        } catch {}
    }

    try {
        for (const kv of decoder.decode(GLib.file_get_contents(`/proc/${pid}/environ`)[1]).split('\0')) {
            const eq = kv.indexOf('=');
            if (eq > 0 && envKeys.has(kv.slice(0, eq)))
                info.env[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
    } catch {}

    return info;
}

// The Wine prefix an Exec= line runs in (`env WINEPREFIX=... wine ...`),
// or Wine's default.
export function execPrefix(argv) {
    return canonical(argv.map(arg => arg.match(/^WINEPREFIX=(.+)$/)?.[1]).find(Boolean)) ?? home('.wine');
}

// The variables a Wine or Proton process names its prefix in: Proton and
// umu keep it in <compat data>/pfx and say where the compat data is.
export const PREFIX_VARIABLES = ['WINEPREFIX', 'STEAM_COMPAT_DATA_PATH'];

// The Wine prefix a process runs in: WINEPREFIX, or Wine's default.
export function winePrefixOf(proc, wine) {
    return canonical(proc.env.WINEPREFIX) ?? (wine ? home('.wine') : null);
}
