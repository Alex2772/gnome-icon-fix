// Finds the .desktop entry for a window GNOME could not match by itself,
// KDE-style: first the sources' exact signals (Steam app ids, Wine prefixes,
// launcher configs...), then window class, program and install folder, then
// the window title. When nothing matches, a source may still know an icon.
//
// The title is matched separately (matchTitle) because it can change at
// frame rate (FPS counters) while everything else stays the same.

import {tryCall, wineKey} from './appindex.js';
import {GENERIC_BINARIES, isWineBinary, isWineProcess, mappedProgram, programFromArgv, winePrefixOf, wineToHost} from './process.js';
import {basename, canonical, exeStem, exists, normalize, pathKey} from './util.js';

const NO_PROCESS = {pid: 0, argv: [], exe: null, cwd: null, env: {}};

// What the sources get to see about a window, worked out once:
//   wmClass, wmInstance, gtkId, sandboxId: from the window
//   launcherSandbox: the Flatpak sandbox it runs in, also when sandboxId
//          is left out to match it as if it weren't sandboxed
//   launcher: name of the source whose launcher started it, or null
//   proc, env: from readProcess()
//   wine: whether it's a Wine process; prefix: its Wine prefix
//   stems: lowercased program names without extension ("game" for
//          C:\Games\Game.exe, and the window class for Wine)
//   paths: host paths of the program (for Wine, first the .exe it has
//          mapped, see mappedProgram()); cwd: its working folder
//   windowIcon: the icon file the window gives itself (lib/x11.js), or null;
//          windowIconSize: how big it is (px)
// Sources may add their own fields to share work between their calls.
export function windowContext(hints) {
    const proc = hints.proc ?? NO_PROCESS;
    const wine = isWineProcess(proc);
    const prefix = winePrefixOf(proc, wine);
    const stems = new Set();
    const paths = new Set();

    const addProgram = path => {
        stems.add(exeStem(path));
        const host = wine ? wineToHost(path, prefix) : canonical(path);
        if (host)
            paths.add(host);
    };
    const program = programFromArgv(proc.argv);
    // The .exe a Wine process really runs, when the drive letter in its argv
    // points nowhere this side can see (umu gives the game folder a letter
    // of its own, inside the sandbox). Reading what it has mapped costs
    // more than everything else here, so only then.
    const mapped = wine && program?.path && !exists(wineToHost(program.path, prefix))
        ? mappedProgram(proc.pid, program.path) : null;
    if (mapped)
        paths.add(mapped);
    if (program?.flatpak)
        stems.add(program.flatpak);
    else if (program?.path)
        addProgram(program.path);
    // The process's own file, unless it is what runs the program (an
    // interpreter, Wine, a launcher's).
    if (proc.exe && !program?.ran && !isWineBinary(proc.exe) && !GENERIC_BINARIES.has(basename(proc.exe).toLowerCase()))
        addProgram(proc.exe);
    // Wine names its windows after the .exe.
    if (wine) {
        for (const cls of [hints.wmClass, hints.wmInstance].filter(Boolean))
            stems.add(exeStem(cls));
    }
    stems.delete('');

    return {
        wmClass: hints.wmClass ?? null,
        wmInstance: hints.wmInstance ?? null,
        gtkId: hints.gtkId ?? null,
        sandboxId: hints.sandboxId ?? null,
        launcherSandbox: hints.launcherSandbox ?? hints.sandboxId ?? null,
        launcher: null,
        proc,
        env: proc.env,
        wine,
        prefix,
        stems: [...stems],
        paths: [...paths],
        cwd: canonical(proc.cwd),
        windowIcon: hints.windowIcon ?? null,
        windowIconSize: hints.windowIconSize ?? 0,
    };
}

// Where the program runs from (pathKey'd), for a source to guess its game
// by folder; nothing when another launcher started it, as one game folder
// may be added to several launchers.
export function guessPaths(ctx, source) {
    if (ctx.launcher && ctx.launcher !== source.name)
        return [];
    return [...ctx.paths, ctx.cwd].filter(Boolean).map(pathKey);
}

function identify(index, sources, ctx) {
    // A menu entry for exactly this program in exactly this prefix beats
    // the launchers' guesses by folder.
    const wine = ctx.wine && ctx.prefix ? ctx.stems.map(stem => index.wine.get(wineKey(ctx.prefix, stem))).find(Boolean) : null;
    if (wine)
        return {id: wine, by: 'Wine program', exact: true};

    for (const source of sources) {
        const found = tryCall(source, 'identify', ctx, index);
        if (found)
            return {...found, by: source.name, exact: true};
    }

    // A guess must not hand a game one launcher started to another
    // launcher's shortcut for the same game (same name, same folder), nor a
    // native program to an entry that runs a Windows one with the same
    // program name.
    const fits = id => {
        const owner = index.owner.get(id);
        return !!id && (ctx.wine || !index.windows.has(id)) && (!ctx.launcher || (owner ?? ctx.launcher) === ctx.launcher);
    };

    const keys = {'sandbox id': ctx.sandboxId, 'GTK app id': ctx.gtkId,
        'window class': ctx.wmClass, 'window instance': ctx.wmInstance};
    for (const by in keys) {
        const id = index.lookup(keys[by]);
        if (fits(id))
            return {id, by};
    }

    const exact = index.exactPath(ctx.paths);
    if (fits(exact))
        return {id: exact, by: 'program path'};

    for (const stem of ctx.stems) {
        const id = index.lookup(stem);
        if (fits(id))
            return {id, by: 'program name'};
    }

    const near = index.nearestDir(ctx.cwd ? [...ctx.paths, ctx.cwd] : ctx.paths);
    return fits(near) ? {id: near, by: 'install folder'} : null;
}

// hints: {wmClass, wmInstance, gtkId, sandboxId, launcherSandbox, proc, windowIcon, windowIconSize}
// Returns {primary, fallbacks, launcher}: primary is {id} of a desktop entry or null;
// fallbacks (only looked for without a primary) are what the sources would
// show instead, best first: [{iconName?, icon?, name?, source, kind}]. primary.by
// says what found it (a source's name, or the kind of guess), primary.exact
// whether a source did.
// all: also look for fallbacks when there is a primary (the Debug tab
// shows what else could have been used). launcher: the name of the source
// whose launcher started the window, or null (for matchTitle()).
export function matchWindow(index, sources, hints, all = false) {
    const ctx = windowContext(hints);
    ctx.launcher = sources.find(s =>
        (s.sandbox && s.sandbox === ctx.launcherSandbox) || tryCall(s, 'launched', ctx))?.name ?? null;
    const primary = identify(index, sources, ctx);
    if (primary && !all)
        return {primary, fallbacks: [], launcher: ctx.launcher};
    return {
        primary,
        fallbacks: sources.flatMap(s => {
            const found = tryCall(s, 'fallback', ctx, index);
            return found ? [{...found, source: s.name, kind: s.kind ?? 'desktop'}] : [];
        }),
        launcher: ctx.launcher,
    };
}

// Whether a window from a Flatpak sandbox (sandbox: its app id), which
// GNOME gives to that sandbox's own app whatever it is, may go to the entry
// found for it (primary, launcher: as matchWindow() returns them):
//   - a launcher started it (Steam, Heroic... from Flathub run their games
//     inside their own sandbox), or
//   - a source knows it for sure (a Steam app id, an AppImage's file), or
//   - the entry runs through the same sandbox: another entry of that app
//     (LibreOffice's Writer and Calc, a launcher's own game shortcuts).
// A guess by name or class alone could hand a Flatpak app's window to a
// native package of the same app, so it doesn't count.
export function leavesSandbox(index, primary, launcher, sandbox) {
    if (!primary?.id || !sandbox)
        return false;
    return !!launcher || !!primary.exact || index.flavor.get(primary.id) === sandbox.toLowerCase();
}

// launcher: as matchWindow() returns it. A game one launcher started
// doesn't get another launcher's shortcut for it by its title either.
export function matchTitle(index, title, launcher = null) {
    const id = index.name.get(normalize(title));
    const owner = id && index.owner.get(id);
    return id && (!launcher || !owner || owner === launcher) ? {id} : null;
}
