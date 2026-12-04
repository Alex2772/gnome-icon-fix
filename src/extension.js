// When GNOME can't map a window to a .desktop file it creates a
// "window-backed" app with a generic icon. Instead of requiring
// StartupWMClass, we guess the right .desktop entry (KDE-style heuristics,
// see lib/matcher.js and sources/) and make those apps report its icon and
// name. A window GNOME gave to its Flatpak sandbox's app while it belongs
// to another entry (a game a Flatpak launcher started) moves there
// (split.js). Square icons Icon Fix shows get rounded corners
// (lib/shape.js).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Tracer, clearTrace} from './debug/trace.js';
import {AppIndex, parseExec, tryCall} from './lib/appindex.js';
import {findBigger, foldersOf} from './lib/bigger.js';
import * as log from './lib/log.js';
import {pick, shownTitle, titleName} from './lib/look.js';
import {forgetBundles} from './lib/bundle.js';
import {leavesSandbox, matchTitle, matchWindow} from './lib/matcher.js';
import {forgetRead} from './lib/peicon.js';
import {readProcess} from './lib/process.js';
import {forgetRounded, roundedIcon} from './lib/shape.js';
import {cacheDir, copyByContent, findPixmap, findSandboxedIcon} from './lib/util.js';
import {WindowIcons, xidOf} from './lib/x11.js';
import {MIRRORS} from './mirror/registry.js';
import {createSources, envKeys} from './sources/registry.js';
import {IDLE_PRIORITY, WindowSplitter} from './split.js';

// installed-changed comes in bursts (Steam installing a game rewrites its
// shortcut several times): rebuild once they settle.
const REINDEX_DELAY_MS = 300;

// The D-Bus service that runs extension preferences.
const PREFS_SERVICE = 'org.gnome.Shell.Extensions';

// Icons are looked up this big to be rounded (lib/shape.js).
const ROUND_LOOKUP_SIZE = 256;

// What _choose() picked: GNOME's own icon and name both (Icon Fix leaves
// the window as it is), or both the .desktop entry's.
const allGnome = look => look.iconKind === 'default' && look.nameKind === 'default';
const allDesktop = look => look.iconKind === 'desktop' && look.nameKind === 'desktop';

export default class IconFixExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        log.setDebug(this._settings.get_boolean('debug-logging'));
        this._settings.connectObject('changed::debug-logging',
            () => log.setDebug(this._settings.get_boolean('debug-logging')), this);

        this._appSystem = Shell.AppSystem.get_default();
        // App ids to draw anew after the next reindex (_readExclusions()).
        this._redraw = new Set();
        this._tracker = Shell.WindowTracker.get_default();
        this._iconTheme = new St.IconTheme();
        this._cache = new WeakMap();
        // Where icons and names come from, first choice first (lib/look.js),
        // and what an entry shows while a window moved to it (split.js)
        // shows something else than the entry's own.
        this._readOrders();
        this._settings.connectObject(
            'changed::icon-order', () => this._readOrders(true),
            'changed::name-order', () => this._readOrders(true),
            'changed::corner-radius', () => this._readOrders(true), this);
        // What the user excluded (preferences, Exclusions).
        this._readExclusions();
        this._settings.connectObject(
            'changed::blacklist', () => this._readExclusions(true),
            'changed::blacklist-wm-classes', () => this._readExclusions(true), this);
        // Icons picked by hand in the Debug tab (_chosenIcon()).
        this._readChosen();
        this._settings.connectObject('changed::chosen-icons', () => this._readChosen(true), this);
        this._looks = new WeakMap();
        // Entries Icon Fix found for windows: their icons are its to round
        // too (_entryIcon()).
        this._placed = new WeakSet();
        // pid -> what /proc says about it. Unlike _cache it survives index
        // rebuilds (installed-changed fires in bursts while Steam installs),
        // and is dropped when the process's last window goes away.
        this._procs = new Map();
        // window -> {key, host, app}: what _sandboxedApp() found for it,
        // dropped with _cache (index rebuilt) and when its icon comes in.
        this._sandboxed = new WeakMap();
        this._sources = createSources();
        this._envKeys = envKeys(this._sources);
        this._windows = new Set();
        this._pendingNotify = new Set();
        this._notifyId = 0;
        this._reindexId = 0;

        this._buildIndex();
        this._appSystem.connectObject('installed-changed', () => this._queueReindex(), this);

        // The icons X11 windows give themselves (lib/x11.js), read as they
        // are needed; once one is in, what it may show is looked at again.
        this._windowIcons = new WindowIcons(xid => this._windowIconFound(xid), {
            better: (xid, icon, path) => this._biggerIcon(xid, icon, path),
        });

        global.display.connectObject('window-created',
            (_display, win) => this._watchWindow(win), this);
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);

        // Optional shortcut mirrors, each behind its own setting.
        this._mirrors = new Map();
        for (const mirror of MIRRORS) {
            this._settings.connectObject(`changed::${mirror.key}`, () => this._syncMirror(mirror, true), this);
            this._syncMirror(mirror, false);
        }

        this._patch();
        // Windows GNOME made up an app for go to the entry the sources
        // found (not one only the title matched: titles change).
        this._splitter = new WindowSplitter((win, splitter, host) => host.is_window_backed()
            ? this._backedEntry(host)
            : this._sandboxedApp(win, splitter, host),
        // An entry that got or lost moved windows: its icon may come from
        // them (_entryIcon()), and whatever shows it has to know.
        apps => {
            for (const app of apps) {
                if (!app.is_window_backed())
                    this._cache?.delete(app);
            }
            this._refreshIcons(new Set(apps));
        });
        this._refreshRunning();

        // The trace behind the Debug tab, while the preferences are open;
        // set up last so it sees what Icon Fix shows.
        this._settings.connectObject('changed::debug-watching', () => this._syncTracer(), this);
        this._syncTracer();
    }

    _syncTracer() {
        const enabled = this._settings.get_boolean('debug-watching');
        if (enabled && !this._tracer) {
            try {
                this._tracer = new Tracer((win, app, moved) => this._explain(win, app, moved));
            } catch (e) {
                log.error('debug trace', e);
                return;
            }
            // Preferences that crash or get killed never say they closed:
            // stop when the service running them goes away.
            this._prefsWatch = Gio.bus_watch_name(Gio.BusType.SESSION, PREFS_SERVICE,
                Gio.BusNameWatcherFlags.NONE, null,
                () => this._settings?.set_boolean('debug-watching', false));
        } else if (!enabled && this._tracer) {
            this._stopTracer(true);
        }
    }

    // clear: also remove what it wrote (the preferences closed).
    _stopTracer(clear) {
        Gio.bus_unwatch_name(this._prefsWatch);
        this._prefsWatch = 0;
        this._tracer.destroy();
        this._tracer = null;
        if (clear)
            clearTrace();
    }

    disable() {
        // Keep the trace: disable() also runs on screen lock.
        if (this._tracer)
            this._stopTracer(false);
        this._splitter.destroy();
        this._splitter = null;
        this._unpatch();
        forgetRead();
        forgetBundles();
        forgetRounded();
        this._windowIcons.destroy();
        this._windowIcons = null;

        // Keep the generated shortcuts: disable() also runs on screen lock.
        for (const mirror of this._mirrors.values())
            mirror.destroy();
        this._mirrors = null;
        this._settings.disconnectObject(this);
        this._settings = null;

        global.display.disconnectObject(this);
        this._appSystem.disconnectObject(this);
        for (const win of this._windows)
            win.disconnectObject(this);
        this._windows.clear();

        if (this._notifyId) {
            GLib.source_remove(this._notifyId);
            this._notifyId = 0;
        }
        if (this._reindexId) {
            GLib.source_remove(this._reindexId);
            this._reindexId = 0;
        }
        this._pendingNotify.clear();

        // Let docks and switchers go back to the stock icons.
        this._refreshRunning();

        this._appSystem = null;
        this._tracker = null;
        this._iconTheme = null;
        this._cache = null;
        this._looks = null;
        this._placed = null;
        this._chosen = null;
        this._chosenIcons = null;
        this._procs = null;
        this._sandboxed = null;
        this._sources = null;
        this._envKeys = null;
        this._index = null;
    }

    // A mirror that fails must not take the rest of the extension down.
    // toggled: switched off now, so its files go too.
    _syncMirror({key, start, removeAll}, toggled) {
        const enabled = this._settings.get_boolean(key);
        try {
            if (enabled && !this._mirrors.has(key)) {
                this._mirrors.set(key, start());
            } else if (!enabled) {
                this._mirrors.get(key)?.destroy();
                this._mirrors.delete(key);
                if (toggled)
                    removeAll();
            }
        } catch (e) {
            log.error(`${key}`, e);
        }
    }

    // The apps (by .desktop id, with or without ".desktop") and the
    // windows (by WM_CLASS, its class or instance, in any case) Icon Fix
    // leaves as GNOME has them. again: they changed; every window is looked
    // at again, and whatever showed an app that was excluded or let go is
    // drawn anew.
    _readExclusions(again = false) {
        const before = [...this._excludedApps ?? []];
        this._excludedApps = new Set(this._settings.get_strv('blacklist').map(id => id.trim())
            .filter(Boolean).map(id => id.endsWith('.desktop') ? id : `${id}.desktop`));
        this._excludedClasses = new Set(this._settings.get_strv('blacklist-wm-classes')
            .map(c => c.trim().toLowerCase()).filter(Boolean));
        if (again) {
            // A window excluded by its class may show an entry's icon.
            for (const id of [...before, ...this._excludedApps, ...this._appSystem.get_running().map(app => app.get_id())])
                this._redraw.add(id);
            this._queueReindex();
        }
    }

    // window class (lowercased) -> icon string, from the Debug tab. again:
    // they changed, every running app is drawn anew.
    _readChosen(again = false) {
        this._chosen = new Map(Object.entries(this._settings.get_value('chosen-icons').deepUnpack()));
        this._chosenIcons = new Map();
        if (again)
            this._refreshIcons(new Set(this._appSystem.get_running()));
    }

    // The icon picked by hand for one of the app's windows (by its class),
    // or null. It wins over everything else, exclusions too: the user
    // picked it for that window.
    _chosenIcon(app) {
        if (!this._chosen?.size)
            return null;
        for (const win of app.get_windows()) {
            const icon = this._chosen.get(win.get_wm_class()?.toLowerCase() ?? '');
            if (!icon)
                continue;
            if (!this._chosenIcons.has(icon)) {
                let gicon = null;
                try {
                    gicon = Gio.Icon.new_for_string(icon);
                } catch (e) {
                    log.warn(`chosen icon ${icon}: ${e}`);
                }
                this._chosenIcons.set(icon, gicon);
            }
            return this._chosenIcons.get(icon);
        }
        return null;
    }

    _isBlacklisted(appOrId) {
        const id = typeof appOrId === 'string' ? appOrId : appOrId?.get_id?.();
        return !!id && this._excludedApps.has(id);
    }

    _isExcludedWindow(win) {
        return this._excludedClasses.size > 0 &&
            [win.get_wm_class(), win.get_wm_class_instance()].some(c => c && this._excludedClasses.has(c.toLowerCase()));
    }

    // again: the order changed, every window is looked at again.
    _readOrders(again = false) {
        this._iconOrder = this._settings.get_strv('icon-order');
        this._nameOrder = this._settings.get_strv('name-order');
        this._radius = this._settings.get_int('corner-radius');
        // Without .desktop first, the .exe's icon or name may be shown
        // though an entry was found: look for it then too.
        this._allFallbacks = this._iconOrder[0] !== 'desktop' || this._nameOrder[0] !== 'desktop';
        if (again)
            this._queueReindex();
    }

    _queueReindex() {
        if (this._reindexId)
            GLib.source_remove(this._reindexId);
        this._reindexId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REINDEX_DELAY_MS, () => {
            this._reindexId = 0;
            this._iconTheme = new St.IconTheme();
            this._buildIndex();
            this._cache = new WeakMap();
            this._looks = new WeakMap();
            this._sandboxed = new WeakMap();
            this._splitter.recheckAll();
            this._refreshRunning([...this._redraw].map(id => this._appSystem.lookup_app(id)));
            this._redraw.clear();
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildIndex() {
        const entries = [];
        for (const info of this._appSystem.get_installed()) {
            // Gio.DesktopAppInfo moved to GioUnix in newer GLib; duck-type it.
            if (typeof info.get_string !== 'function' || !info.get_id())
                continue;
            entries.push({
                id: info.get_id(),
                name: info.get_name(),
                wmClass: info.get_startup_wm_class(),
                exec: info.get_string('Exec'),
                icon: info.get_string('Icon'),
                path: info.get_string('Path'),
                noDisplay: info.get_nodisplay(),
                mimeType: info.get_string('MimeType'),
            });
        }
        this._index = log.timed(`indexed ${entries.length} apps`, () => new AppIndex(entries, this._sources));
    }

    _patch() {
        const proto = Shell.App.prototype;
        const ext = this;
        this._injections = new InjectionManager();

        // A matched entry goes through these patched methods too: its own
        // icon may need replacing (see _entryIcon()).
        this._injections.overrideMethod(proto, 'create_icon_texture', original => function (size) {
            const chosen = ext._chosenIcon(this);
            if (chosen)
                return new St.Icon({gicon: chosen, icon_size: size, style_class: 'icon-dropshadow'});
            const found = ext._resolve(this);
            if (found?.app)
                return found.app.create_icon_texture(size);
            if (found?.gicon) {
                return new St.Icon({
                    gicon: found.gicon,
                    icon_size: size,
                    style_class: 'icon-dropshadow',
                });
            }
            return original.call(this, size);
        });

        this._injections.overrideMethod(proto, 'get_icon', original => {
            // GNOME's own, for "default" (lib/look.js)
            ext._gnomeIcon = app => original.call(app);
            return function () {
                const chosen = ext._chosenIcon(this);
                if (chosen)
                    return chosen;
                const found = ext._resolve(this);
                if (found?.app)
                    return found.app.get_icon();
                return found?.gicon ?? original.call(this);
            };
        });
        this._injections.overrideMethod(proto, 'get_name', original => {
            ext._gnomeName = app => original.call(app);
            return function () {
                const found = ext._resolve(this);
                if (found?.app)
                    return original.call(found.app);
                return found?.name ?? original.call(this);
            };
        });

        this._settings.connectObject('changed::rename-titles', () => this._syncTitles(true), this);
        this._syncTitles(false);
    }

    // Window titles are patched only while "rename-titles" is on, and then
    // for every part of the Shell (and other extensions) showing them next
    // to the app's name: the window switcher, the overview, window lists.
    // Icon Fix itself reads the real one (_rawTitle()).
    _syncTitles(notify) {
        const on = this._settings.get_boolean('rename-titles');
        if (on === !!this._titleInjections)
            return;
        if (on)
            this._patchTitles();
        else
            this._unpatchTitles();
        if (notify) {
            for (const actor of global.get_window_actors())
                actor.meta_window.notify('title');
        }
    }

    _patchTitles() {
        const ext = this;
        const winProto = Meta.Window.prototype;
        this._titleInjections = new InjectionManager();
        this._titleInjections.overrideMethod(winProto, 'get_title', original => {
            ext._ownGetTitle = original;
            return function () {
                return ext._shownTitle(this, original.call(this));
            };
        });
        // The title property too, which GJS defines again on each kind of
        // window (Wayland, X11), found as windows of each kind come.
        this._titleProperties = new Map();
        this._patchTitle(winProto);
        for (const actor of global.get_window_actors())
            this._patchTitle(actor.meta_window);
    }

    // The title property on a window's prototype and those it inherits
    // from: prototype -> its own, to put back in _unpatch().
    _patchTitle(object) {
        if (!this._titleProperties)
            return;
        const ext = this;
        for (let proto = object; proto && proto !== GObject.Object.prototype; proto = Object.getPrototypeOf(proto)) {
            const own = Object.getOwnPropertyDescriptor(proto, 'title');
            if (!own?.get || !own.configurable || this._titleProperties.has(proto))
                continue;
            this._titleProperties.set(proto, own);
            Object.defineProperty(proto, 'title', {
                ...own,
                get() {
                    return ext._shownTitle(this, own.get.call(this));
                },
            });
        }
    }

    // What a window's title shows (lib/look.js shownTitle()): for a game
    // Icon Fix placed, one that agrees with its app's name; any other's as
    // it is (a browser's tab title is what the window is about).
    _shownTitle(win, title) {
        if (!this._index || this._inTitle)
            return title;
        this._inTitle = true;
        try {
            const app = this._tracker.get_window_app(win);
            // Only a name Icon Fix gives (an entry's, or one it found): an
            // icon alone leaves the title as it is. And only for a window a
            // launcher started: a game's title is noise, an ordinary
            // program's is the point.
            const cached = app?.is_window_backed() ? this._cache.get(app) : null;
            const result = cached?.result;
            const placed = app && (app.is_window_backed()
                ? !!result && !!cached.launcher && (!!result.app || result.nameKind !== 'default')
                : this._splitter?.moved(win));
            return placed ? shownTitle(title, app.get_name()) : title;
        } finally {
            this._inTitle = false;
        }
    }

    // Tells whatever shows these apps' windows that their titles changed;
    // they can only have while titles are patched (_syncTitles()).
    _notifyTitles(apps) {
        if (!this._titleInjections)
            return;
        for (const app of apps) {
            for (const win of Shell.App.prototype.get_windows.call(app))
                win.notify('title');
            for (const win of this._splitter?.windowsOf(app) ?? [])
                win.notify('title');
        }
    }

    _unpatchTitles() {
        this._titleInjections?.clear();
        this._titleInjections = null;
        for (const [proto, own] of this._titleProperties ?? [])
            Object.defineProperty(proto, 'title', own);
        this._titleProperties = null;
        this._ownGetTitle = null;
    }

    // A window's own title, also while titles are patched.
    _rawTitle(win) {
        return this._ownGetTitle ? this._ownGetTitle.call(win) : win.get_title();
    }

    _unpatch() {
        this._unpatchTitles();
        this._injections?.clear();
        this._injections = null;
    }

    // Returns {app: Shell.App} or {gicon: Gio.Icon | null, name} for a
    // window-backed app we could identify, {gicon} for an entry whose icon
    // we found elsewhere, null otherwise.
    _resolve(app) {
        if (!this._index || !app || this._isBlacklisted(app))
            return null;
        if (app.is_window_backed())
            return this._resolveBacked(app);
        if (Shell.App.prototype.get_windows.call(app).some(w => this._isExcludedWindow(w)))
            return null;
        return this._movedLook(app) ?? this._entryIcon(app);
    }

    // An app GNOME made up for a window it couldn't place: what it shows
    // instead, cached in _cache as {key, title, primary, fallbacks,
    // launcher, result, moveTo} (moveTo: the entry the window goes to,
    // split.js).
    _resolveBacked(app) {
        const cached = this._cache.get(app);
        // Keeps what was found, and has whatever shows the app draw it
        // anew when that changed.
        const store = record => {
            this._cache.set(app, record);
            if (cached && cached.result?.tag !== record.result?.tag)
                this._queueNotify(app);
            return record.result;
        };

        // Its own window, also once moved to the game's entry (split.js).
        const win = Shell.App.prototype.get_windows.call(app)[0];
        if (!win)
            return cached?.result ?? null;
        if (this._isExcludedWindow(win))
            return store({result: null, moveTo: null});

        const pid = win.get_pid();
        const key = `${win.get_wm_class()}\n${pid}`;
        const title = this._rawTitle(win);
        if (cached?.key === key && cached.title === title)
            return cached.result;

        // Everything but the title is looked up once per class and process
        // (and again after the index changes). Titles can change at frame
        // rate (FPS counters), so a title change only redoes that lookup.
        let found = cached?.key === key ? cached : null;
        if (!found) {
            const {primary, fallbacks, launcher} = this._match(win, false, this._allFallbacks);
            found = {primary: this._realize(primary), fallbacks, launcher};
            log.debug(`window "${title}" (${win.get_wm_class()}, pid ${pid}): ` +
                `${found.primary ? `entry ${found.primary.tag}` : `fallbacks ${JSON.stringify(fallbacks)}`}`);
        }
        const record = {key, title, primary: found.primary, fallbacks: found.fallbacks, launcher: found.launcher};

        // Its entry (by the sources, else by the title); _realize() gives
        // {app, tag}.
        const entry = found.primary ?? this._realize(matchTitle(this._index, title, found.launcher));
        if (this._isBlacklisted(entry?.app))
            return store({...record, result: null, moveTo: null});
        this._place(entry?.app);

        // The entry itself when its icon and name are both to come from
        // .desktop, nothing with GNOME's own both first; else what the
        // order says.
        const look = this._choose(entry?.app ?? null, found.fallbacks, app, title);
        let result = look;
        if (allGnome(look))
            result = null;
        else if (entry && allDesktop(look) && !look.titled)
            result = entry;
        // The window goes to its entry (split.js), which shows the same.
        const moveTo = result && found.primary ? found.primary.app : null;
        if (moveTo)
            this._setLook(moveTo, result === entry ? null : look.whole);
        return store({...record, result, moveTo});
    }

    // A desktop entry whose icon can't be shown gets a real one instead of a
    // blank one: an icon its launcher kept inside its Flatpak sandbox
    // (Lutris' "Create application menu shortcut", Steam's shortcuts), else
    // the icon of the game it launches (its .exe's) when there's none at all.
    // In the icon order: the .desktop's own (where its launcher put it), the
    // .exe's, or none (GNOME's blank one).
    // The icons of Icon Fix's entries (a launcher's game shortcuts, entries
    // it found for windows) are rounded when square (_shownIcon()).
    _entryIcon(app) {
        if (!app || this._isBlacklisted(app))
            return null;
        const cached = this._cache.get(app);
        if (cached)
            return cached.result;
        let path = null;
        const info = app.get_app_info();
        const icon = info?.get_icon() ?? null;
        if (info && !this._iconShown(icon)) {
            const runs = this._index.flavor.get(app.get_id());
            const own = icon instanceof Gio.ThemedIcon
                ? icon.get_names().map(name => findSandboxedIcon(name, runs ? [runs] : []) ?? findPixmap(name))
                    .find(Boolean) ?? null
                : null;
            path = pick(this._iconOrder, {
                desktop: own ?? this._programIcon(info, s => (s.kind ?? 'desktop') === 'desktop'),
                // What the program carries: its .exe's icon, else the one
                // its running window has.
                exe: this._programIcon(info, s => s.kind === 'exe') ?? this._appWindowIcon(app),
            }).value;
        }
        const shown = path ? new Gio.FileIcon({file: Gio.File.new_for_path(path)}) : icon;
        const ours = path || this._index.owner.has(app.get_id()) || this._index.windows.has(app.get_id()) || this._placed.has(app);
        const gicon = shown && ours ? this._shownIcon(shown) : shown;
        const result = gicon && gicon !== icon ? {gicon} : null;
        if (result)
            log.debug(`${app.get_id()}: its icon ${icon?.to_string() ?? '(none)'} shown as ${gicon.to_string()}`);
        this._cache.set(app, {result});
        return result;
    }

    // An entry Icon Fix found for a window: from now on its icon is
    // rounded like the ones Icon Fix finds itself.
    _place(app) {
        if (!app || this._isBlacklisted(app) || this._placed.has(app))
            return;
        this._placed.add(app);
        if (this._radius > 0) {
            this._cache.delete(app);
            this._queueNotify(app);
        }
    }

    // An icon as Icon Fix shows it: rounded if it is a square (lib/shape.js),
    // and an icon file by a name made from its content (lib/util.js
    // copyByContent()): the Shell keeps the picture of a file by its path,
    // so a new picture saved over a game's icon would never show.
    _shownIcon(gicon) {
        const isFile = gicon instanceof Gio.FileIcon;
        let path = isFile ? gicon.get_file().get_path() : null;
        if (!path && this._radius > 0 && gicon instanceof Gio.ThemedIcon)
            path = this._iconTheme.lookup_by_gicon(gicon, ROUND_LOOKUP_SIZE, 0)?.get_filename() ?? null;
        if (!path)
            return gicon;
        const fileIcon = file => new Gio.FileIcon({file: Gio.File.new_for_path(file)});
        // A rounded copy is named after its picture already.
        const rounded = this._radius > 0 ? roundedIcon(path, this._radius) : path;
        if (rounded !== path)
            return fileIcon(rounded);
        // A theme's icon the theme keeps up to date; Icon Fix's own icons
        // are named after their picture.
        if (!isFile || path.startsWith(`${cacheDir()}/`))
            return gicon;
        const copy = copyByContent(path, 'icons');
        return copy ? fileIcon(copy) : gicon;
    }

    _iconShown(icon) {
        if (icon instanceof Gio.ThemedIcon)
            return icon.get_names().some(name => this._iconTheme.has_icon(name));
        if (icon instanceof Gio.FileIcon)
            return icon.get_file().query_exists(null);
        return !!icon;
    }

    // The icon a running app's X11 window gives itself (lib/x11.js), or
    // null; also a window moved to it (split.js), which only the app's own
    // get_windows() has.
    _appWindowIcon(app) {
        return app.get_windows().map(win => this._windowIcon(win)).find(Boolean) ?? null;
    }

    // A bigger copy of a window's small icon among its program's own files
    // (lib/bigger.js); a promise of its size, or 0.
    _biggerIcon(xid, icon, path) {
        const win = [...this._windows].find(w => xidOf(w.get_description()) === xid);
        return win ? findBigger(icon, foldersOf(this._procInfo(win.get_pid())), path) : Promise.resolve(0);
    }

    _windowIcon(win) {
        return this._windowIcons?.get(xidOf(win.get_description())) ?? null;
    }

    // An X11 window's icon came in: what its windows show is worked out
    // again (the app GNOME gave each, and the one it may be moved to).
    _windowIconFound(xid) {
        const apps = new Set();
        for (const win of this._windows) {
            if (xidOf(win.get_description()) !== xid)
                continue;
            this._sandboxed.delete(win);
            for (const app of [this._splitter?.gnomeApp(win), this._tracker.get_window_app(win)].filter(Boolean)) {
                this._cache.delete(app);
                apps.add(app);
            }
        }
        if (!apps.size)
            return;
        // Icons come in bursts (a launcher opening its windows, a bigger
        // copy found): one recheck for all of them.
        this._splitter?.queueRecheckAll();
        for (const app of apps)
            this._queueNotify(app);
    }

    // Asks the sources that which() accepts for the icon of what an entry
    // launches (their entryIcon()): the first file that exists, or null.
    _programIcon(info, which) {
        // Gio.DesktopAppInfo moved to GioUnix in newer GLib; duck-type it.
        const exec = typeof info.get_string === 'function' ? info.get_string('Exec') : null;
        if (!exec)
            return null;
        const entry = {id: info.get_id() ?? '', exec, icon: info.get_string('Icon')};
        const argv = parseExec(exec);
        for (const source of this._sources.filter(which)) {
            const path = tryCall(source, 'entryIcon', entry, argv);
            if (path && GLib.file_test(path, GLib.FileTest.EXISTS))
                return path;
        }
        return null;
    }

    // Turns a match into what the patched methods return, or null when it
    // can't be shown (the entry or icon has gone away).
    _realize(found) {
        if (!found)
            return null;
        if (found.id) {
            const app = this._appSystem.lookup_app(found.id);
            return app ? {app, tag: found.id} : null;
        }
        let gicon = null;
        let tag = null;
        // iconName: a name, or names to try in turn (sources/theme.js)
        const names = [found.iconName ?? []].flat();
        const iconName = names.find(name => this._iconTheme.has_icon(name));
        const pixmap = iconName ? null : names.map(findPixmap).find(Boolean);
        if (iconName) {
            gicon = new Gio.ThemedIcon({name: iconName});
            tag = iconName;
        } else if (pixmap) {
            gicon = new Gio.FileIcon({file: Gio.File.new_for_path(pixmap)});
            tag = pixmap;
        } else if (found.icon && GLib.file_test(found.icon, GLib.FileTest.EXISTS)) {
            gicon = new Gio.FileIcon({file: Gio.File.new_for_path(found.icon)});
            tag = found.icon;
        }
        if (!gicon && !found.name && !found.fileName)
            return null;
        gicon = this._shownIcon(gicon);
        // fileName: a program's file name, its name when nothing else names
        // it (sources/exe.js, _choose()).
        return {gicon, name: found.name ?? null, fileName: found.fileName ?? null,
            tag: `${tag}\n${found.name}\n${gicon?.to_string()}`};
    }

    // What a window is shown with, in the user's order (lib/look.js):
    // .desktop is its entry's icon and name, or without one what its
    // launcher knows (the sources' fallbacks); .exe what its program
    // holds; default GNOME's own, for host (the app GNOME gave it).
    // A name the window's own title gives instead (lib/look.js
    // titleName()) wins over it, so that the dock follows the game when it
    // changes it. {gicon, name, tag, iconKind, nameKind, titled}: null for
    // GNOME's own; whole: the same with GNOME's own filled in.
    _choose(entryApp, fallbacks, host, title = null) {
        const shown = fallbacks.map(f => ({exe: f.kind === 'exe', look: this._realize(f)})).filter(f => f.look);
        const first = (exe, key) => shown.filter(f => f.exe === exe).map(f => f.look[key]).find(Boolean) ?? null;
        const icon = pick(this._iconOrder, {
            desktop: entryApp ? this._entryIcon(entryApp)?.gicon ?? this._gnomeIcon(entryApp) : first(false, 'gicon'),
            exe: first(true, 'gicon'),
        });
        // The program's file name only when nothing else names it.
        const desktopName = entryApp ? this._gnomeName(entryApp) : first(false, 'name');
        const name = pick(this._nameOrder, {
            desktop: desktopName,
            exe: first(true, 'name') ?? (desktopName ? null : first(true, 'fileName')),
        });
        const titled = titleName(title, name.value);
        if (titled)
            name.value = titled;
        const tag = `${icon.kind}:${icon.value?.to_string()}\n${name.kind}:${name.value}`;
        return {
            gicon: icon.value, name: name.value, tag, iconKind: icon.kind, nameKind: name.kind, titled: !!titled,
            whole: {gicon: icon.value ?? this._gnomeIcon(host), name: name.value ?? this._gnomeName(host), tag},
        };
    }

    // What an entry a window was moved to shows while it has it, when
    // that isn't the entry's own (_choose()); null otherwise.
    _movedLook(app) {
        const look = this._looks.get(app);
        return look && this._splitter?.hosts(app) ? look : null;
    }

    _setLook(app, look) {
        if (this._looks.get(app)?.tag === look?.tag)
            return;
        if (look)
            this._looks.set(app, look);
        else
            this._looks.delete(app);
        this._queueNotify(app);
    }

    // For the Debug tab: every name and icon Icon Fix considered for a
    // window, with where it came from and whether it is the one shown:
    // [{source, kind, id?, name, icon, usesName, usesIcon, missing}].
    _explain(win, app, moved) {
        if (!this._index || !app || this._isBlacklisted(app) || this._isExcludedWindow(win))
            return [];
        const toString = gicon => gicon?.to_string() ?? null;
        // A desktop entry: only its icon can be replaced (_entryIcon()).
        if (!moved && !app.is_window_backed()) {
            const found = this._entryIcon(app);
            return found ? [{source: 'entry icon', kind: 'icon', name: null, icon: toString(found.gicon),
                usesName: false, usesIcon: true, missing: false}] : [];
        }
        // A window GNOME gave to its sandbox's app is matched as
        // _sandboxedApp() matches it.
        const sandbox = win.get_sandboxed_app_id();
        const inSandbox = !!sandbox && !this._splitter?.gnomeApp(win)?.is_window_backed();
        const matched = this._match(win, inSandbox, true);
        const {fallbacks, launcher} = matched;
        const primary = !inSandbox || leavesSandbox(this._index, matched.primary, launcher, sandbox)
            ? matched.primary : null;
        // What is shown: an entry (found by a source or a guess, or by the
        // title) and the sources' fallbacks, taken in the user's order as
        // _choose() takes them; the rest is listed as what could have been
        // used. A window in a sandbox isn't matched by its title
        // (_sandboxedApp()): that could be another launcher's shortcut.
        const title = primary || inSandbox ? null : matchTitle(this._index, this._rawTitle(win), launcher);
        const headId = primary?.id ?? title?.id ?? null;
        const entryApp = headId ? this._appSystem.lookup_app(headId) : null;
        if (this._isBlacklisted(headId))
            return [];
        const look = this._choose(entryApp, fallbacks, app, inSandbox ? null : this._rawTitle(win));
        // Nothing is used with GNOME's own icon and name both first, nor for
        // a sandboxed window without an entry unless a launcher started it
        // and it has an icon and a name (it gets an entry of its own only
        // then).
        const shown = !allGnome(look) && !(inSandbox && !headId &&
            (!launcher || look.iconKind === 'default' || look.nameKind === 'default'));
        const head = headId ? [{source: primary?.by ?? 'window title', kind: 'entry', id: headId,
            name: entryApp ? this._gnomeName(entryApp) : null,
            icon: entryApp ? toString(this._entryIcon(entryApp)?.gicon ?? this._gnomeIcon(entryApp)) : null,
            usesName: shown && !look.titled && look.nameKind === 'desktop', usesIcon: shown && look.iconKind === 'desktop',
            missing: !entryApp}] : [];
        // The game's own title, when it names it otherwise.
        const retitled = look.titled ? [{source: 'window title', kind: 'title', name: look.name, icon: null,
            usesName: shown, usesIcon: false, missing: false}] : [];
        // Only the first icon and name of each kind can be the one shown.
        const taken = {desktop: {icon: !!headId, name: !!headId}, exe: {icon: false, name: false}};
        const listed = [...retitled, ...head, ...fallbacks.map(f => {
            const kind = f.kind;
            const icon = toString(this._realize(f)?.gicon);
            // The program's file name, when it is the name shown.
            const name = f.name ?? (f.fileName && f.fileName === look.name ? f.fileName : null);
            const out = {source: f.source, kind: 'fallback', name,
                icon: icon ?? f.icon ?? ([f.iconName ?? []].flat().join(' ') || null),
                usesName: shown && !look.titled && !!name && !taken[kind].name && look.nameKind === kind,
                usesIcon: shown && !!icon && !taken[kind].icon && look.iconKind === kind,
                missing: !icon && !!(f.icon || f.iconName)};
            taken[kind].name ||= !!name;
            taken[kind].icon ||= !!icon;
            return out;
        })];
        return listed;
    }

    _backedEntry(app) {
        this._resolve(app);
        return this._cache.get(app)?.moveTo ?? null;
    }

    // What the matcher finds for a window. sandboxed: match one from a
    // Flatpak sandbox as if it weren't, for the program running in it
    // rather than the sandbox's app (lib/matcher.js windowContext()).
    _match(win, sandboxed, all) {
        const sandbox = win.get_sandboxed_app_id();
        return matchWindow(this._index, this._sources, {
            wmClass: win.get_wm_class(),
            wmInstance: win.get_wm_class_instance(),
            gtkId: win.get_gtk_application_id(),
            ...sandboxed ? {launcherSandbox: sandbox} : {sandboxId: sandbox},
            proc: this._procInfo(win.get_pid()),
            windowIcon: this._windowIcon(win),
            windowIconSize: this._windowIcons?.sizeOf(xidOf(win.get_description())) ?? 0,
        }, all);
    }

    // For a window GNOME gave to its Flatpak sandbox's app (host): the app
    // it really belongs to, as KDE would place it, or null to leave it.
    // Matched as if it weren't sandboxed; it moves only when that's sure
    // (leavesSandbox()): a game a Flatpak launcher started, another entry
    // of the same Flatpak. The launcher's own windows (no game id in their
    // environment) stay with the launcher.
    // split.js asks again for every moved window whenever GNOME retracks
    // windows, which a game starting through Proton does over and over:
    // matched once per class, process and icon (and again after the
    // index changes), like _resolveBacked().
    _sandboxedApp(win, splitter, host) {
        const key = `${win.get_wm_class()}\n${win.get_pid()}\n${win.get_sandboxed_app_id()}\n${this._windowIcon(win)}`;
        const cached = this._sandboxed.get(win);
        if (cached?.key === key && cached.host === host)
            return cached.app;
        const app = this._findSandboxedApp(win, splitter, host);
        this._sandboxed.set(win, {key, host, app});
        return app;
    }

    _findSandboxedApp(win, splitter, host) {
        if (!this._index || this._isBlacklisted(host) || this._isExcludedWindow(win))
            return null;
        const sandbox = win.get_sandboxed_app_id();
        const {primary, fallbacks, launcher} = this._match(win, true, this._allFallbacks);
        if (this._isBlacklisted(primary?.id))
            return null;
        const accepted = leavesSandbox(this._index, primary, launcher, sandbox) ? primary : null;
        const entryApp = accepted ? this._appSystem.lookup_app(accepted.id) : null;
        if (entryApp === host || (!entryApp && !launcher))
            return null;
        log.debug(`sandboxed window "${this._rawTitle(win)}" (${win.get_wm_class()}, ${sandbox}): ` +
            `${entryApp ? `entry ${accepted.id} (${accepted.by})` : `no entry, fallbacks ${JSON.stringify(fallbacks)}`}`);
        this._place(entryApp);
        const look = this._choose(entryApp, fallbacks, host);
        // GNOME's own icon and name both first: as GNOME has it.
        if (allGnome(look))
            return null;
        if (entryApp) {
            this._setLook(entryApp, allDesktop(look) ? null : look.whole);
            return entryApp;
        }

        // A launcher's game with no .desktop (Flatpak Bottles can't create
        // one, Heroic doesn't for sideloaded games): still give it its own
        // entry if the order gives it an icon and a name other than the
        // launcher's.
        return look.iconKind !== 'default' && look.nameKind !== 'default'
            ? splitter.virtualApp(look.name, look.gicon, look.tag) : null;
    }

    _procInfo(pid) {
        let info = this._procs.get(pid);
        if (!info) {
            info = readProcess(pid, this._envKeys);
            this._procs.set(pid, info);
        }
        return info;
    }

    _watchWindow(win) {
        if (this._windows.has(win))
            return;
        this._windows.add(win);
        this._patchTitle(win);
        const recheck = () => {
            const app = this._tracker.get_window_app(win);
            if (app?.is_window_backed())
                this._resolve(app);
        };
        win.connectObject(
            'notify::wm-class', recheck,
            'notify::title', recheck,
            'unmanaged', () => {
                win.disconnectObject(this);
                this._windows.delete(win);
                this._windowIcons?.forget(xidOf(win.get_description()));
                const pid = win.get_pid();
                if (![...this._windows].some(w => w.get_pid() === pid))
                    this._procs.delete(pid);
            }, this);
    }

    // also: other apps to draw anew (GNOME's own look given back).
    _refreshRunning(also = []) {
        this._refreshIcons(new Set([
            ...this._appSystem.get_running().filter(app => app.is_window_backed() || this._resolve(app)),
            ...also.filter(Boolean)]));
    }

    // notify::icon alone is not enough: dash-to-dock only listens to it for
    // its location icons, so also rebuild every BaseIcon showing these apps.
    // Names are only read when an icon is made (the dock's tooltip, the
    // label under an icon): set them again too. A game that starts through
    // a launcher of its own (THE FINALS: Discovery.exe, "Embark Game
    // Launcher", then Discovery-d.exe) changes name once its own window is
    // up, after the dock made its icon.
    _refreshIcons(apps) {
        if (!apps.size)
            return;
        for (const app of apps)
            app.notify('icon');

        this._notifyTitles(apps);
        // The Debug tab shows what is shown now, not what was when the
        // window came (its own icon comes later, a bigger copy later still).
        if (this._tracer) {
            for (const app of apps) {
                for (const win of new Set([...app.get_windows(), ...Shell.App.prototype.get_windows.call(app)]))
                    this._tracer.retrace(win);
            }
        }
        const walk = actor => {
            if (apps.has(actor.app)) {
                if (typeof actor.icon?.update === 'function')
                    actor.icon.update();
                actor.icon?.label?.set_text?.(actor.app.get_name());
            }
            // A window's preview in the overview made before its icon was
            // known (an X11 window's own icon comes in later).
            if (actor.metaWindow && actor._icon instanceof St.Icon) {
                const app = this._tracker.get_window_app(actor.metaWindow);
                if (apps.has(app))
                    actor._icon.gicon = app.get_icon();
            }
            // The dash's item around an app icon carries the tooltip.
            if (apps.has(actor.child?.app) && typeof actor.setLabelText === 'function')
                actor.setLabelText(actor.child.app.get_name());
            for (const child of actor.get_children())
                walk(child);
        };
        walk(Main.layoutManager.uiGroup);
    }

    // Icons get recreated on notify::icon; do it outside of whatever
    // (possibly paint-time) code path called us, and below redraws
    // (split.js IDLE_PRIORITY).
    _queueNotify(app) {
        this._pendingNotify.add(app);
        if (this._notifyId)
            return;
        this._notifyId = GLib.idle_add(IDLE_PRIORITY, () => {
            this._refreshIcons(this._pendingNotify);
            this._pendingNotify.clear();
            this._notifyId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }
}
