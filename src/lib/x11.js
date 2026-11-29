// The icon an X11 program gives its own windows (_NET_WM_ICON), as KDE
// and GNOME before 45 showed it: Tk (tkinter's iconphoto), Java, SDL,
// Wine and older games set it, often with no .desktop file to tell
// anything else. Mutter no longer reads it, so it is asked of the X
// server here, over a connection of our own.
//
// Asynchronous only: Xwayland is a client of the Shell too, and a request
// waiting on it from the Shell's thread could wait on the Shell itself.
// Only local displays (:N); the cookie comes from XAUTHORITY. Programs
// may set or change the icon after their window is shown, so the windows'
// property changes are watched, as KDE does.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {cacheDir, exists} from './util.js';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');

const COOKIE = 'MIT-MAGIC-COOKIE-1';
const CARDINAL = 6;
const CHANGE_WINDOW_ATTRIBUTES = 2;
const INTERN_ATOM = 16;
const GET_PROPERTY = 20;
const PROPERTY_NOTIFY = 28;
const CW_EVENT_MASK = 1 << 11;
const PROPERTY_CHANGE_MASK = 1 << 22;
// The most of the property read: 1 MiB of 32-bit values (a 512 px icon).
const MAX_VALUES = 1 << 18;
const TIMEOUT_MS = 2000;
// An icon smaller than this is saved scaled up (saveIcon()).
const SHARP_SIZE = 128;
// The smallest window icon that looks right in the dock and the overview;
// for a smaller one a bigger copy is looked for (WindowIcons, better).
export const GOOD_SIZE = 64;

const encoder = new TextEncoder();
const pad4 = n => (n + 3) & ~3;

// ":0", "unix:0.0" -> 0; null for a display on another host.
export function displayNumber(display) {
    const m = display?.match(/^(?:unix)?:(\d+)(?:\.\d+)?$/);
    return m ? Number(m[1]) : null;
}

// The X authority file's MIT-MAGIC-COOKIE-1 for display number n (or one
// for any display): {name, data} as bytes, or null. Entries: family, then
// address, display number, name and data, each a big-endian 16-bit length
// and that many bytes.
export function cookieFor(bytes, n) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder();
    let at = 0;
    const field = () => {
        if (at + 2 > bytes.length)
            return null;
        const length = view.getUint16(at);
        const out = bytes.slice(at + 2, at + 2 + length);
        at += 2 + length;
        return out.length === length ? out : null;
    };
    let any = null;
    while (at + 2 <= bytes.length) {
        at += 2;
        field(); // the address
        const number = field();
        const name = field();
        const data = field();
        if (!data)
            break;
        if (decoder.decode(name) !== COOKIE)
            continue;
        const forN = decoder.decode(number);
        if (forN === String(n))
            return {name, data};
        if (!forN)
            any ??= {name, data};
    }
    return any;
}

// Requests, in the byte order the setup announces ('l': little-endian).
export function setupRequest(cookie) {
    const name = cookie?.name ?? new Uint8Array();
    const data = cookie?.data ?? new Uint8Array();
    const out = new Uint8Array(12 + pad4(name.length) + pad4(data.length));
    const view = new DataView(out.buffer);
    out[0] = 0x6c;
    view.setUint16(2, 11, true);
    view.setUint16(6, name.length, true);
    view.setUint16(8, data.length, true);
    out.set(name, 12);
    out.set(data, 12 + pad4(name.length));
    return out;
}

export function internAtomRequest(atom) {
    const name = encoder.encode(atom);
    const out = new Uint8Array(8 + pad4(name.length));
    const view = new DataView(out.buffer);
    out[0] = INTERN_ATOM;
    out[1] = 1; // only if it exists
    view.setUint16(2, out.length / 4, true);
    view.setUint16(4, name.length, true);
    out.set(name, 8);
    return out;
}

export function getPropertyRequest(window, atom) {
    const out = new Uint8Array(24);
    const view = new DataView(out.buffer);
    out[0] = GET_PROPERTY;
    view.setUint16(2, 6, true);
    view.setUint32(4, window, true);
    view.setUint32(8, atom, true);
    view.setUint32(12, CARDINAL, true);
    view.setUint32(20, MAX_VALUES, true);
    return out;
}

// _NET_WM_ICON's value: width, height, then width × height ARGB pixels,
// for each size the program gave. The biggest one: {width, height,
// pixels} (pixels: its ARGB values), or null.
export function biggestIcon(values) {
    let best = null;
    for (let at = 0; at + 2 <= values.length;) {
        const width = values[at];
        const height = values[at + 1];
        const size = width * height;
        if (!width || !height || at + 2 + size > values.length)
            break;
        if (!best || size > best.width * best.height)
            best = {width, height, pixels: values.subarray(at + 2, at + 2 + size)};
        at += 2 + size;
    }
    return best;
}

// An icon as non-premultiplied RGBA bytes, row after row.
export function toRgba(icon) {
    const out = new Uint8Array(icon.pixels.length * 4);
    icon.pixels.forEach((argb, i) => {
        out[i * 4] = (argb >>> 16) & 0xff;
        out[i * 4 + 1] = (argb >>> 8) & 0xff;
        out[i * 4 + 2] = argb & 0xff;
        out[i * 4 + 3] = argb >>> 24;
    });
    return out;
}

// Writes an icon to ~/.cache/icon-fix/window-icons/<sha1>-<size>.png (named
// after its pixels, so the same icon is one file); its path. A small one (Wine's
// and older games' are 32 px: Minecraft 1.12) is saved scaled up a whole
// number of times, each pixel a square of them: GNOME then scales it down
// to the dock's size, sharp, where it would blur 32 px stretched up.
export function saveIcon(icon) {
    const rgba = toRgba(icon);
    const times = Math.ceil(SHARP_SIZE / Math.min(icon.width, icon.height));
    const path = iconFile(rgba, `${icon.width * times}x${icon.height * times}`);
    if (!exists(path)) {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        let pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(rgba), GdkPixbuf.Colorspace.RGB, true, 8,
            icon.width, icon.height, icon.width * 4);
        if (times > 1)
            pixbuf = pixbuf.scale_simple(icon.width * times, icon.height * times, GdkPixbuf.InterpType.NEAREST);
        pixbuf.savev(path, 'png', [], []);
    }
    return path;
}

// ~/.cache/icon-fix/window-icons/<sha1 of the icon's pixels>-<what>.png
export function iconFile(rgba, what) {
    return `${cacheDir('window-icons')}/${GLib.compute_checksum_for_data(GLib.ChecksumType.SHA1, rgba)}-${what}.png`;
}

// Exactly n bytes from a stream.
async function readExactly(stream, n, cancellable) {
    const out = new Uint8Array(n);
    for (let got = 0; got < n;) {
        const bytes = (await stream.read_bytes_async(n - got, GLib.PRIORITY_DEFAULT, cancellable)).toArray();
        if (!bytes.length)
            throw new Error('the X server closed the connection');
        out.set(bytes, got);
        got += bytes.length;
    }
    return out;
}

// A connection of our own to the X server: requests in turn, each reply
// to the one that asked for it (by sequence number), events to onEvent
// (their 32 bytes). Any failure, or a reply that takes longer than
// timeout ms, closes it: everything waiting fails, and onClosed() is told.
export class XConnection {
    constructor(onEvent, onClosed, timeout = TIMEOUT_MS) {
        this._onEvent = onEvent;
        this._onClosed = onClosed;
        this._timeout = timeout;
        this._cancellable = new Gio.Cancellable();
        // sequence number -> {resolve, reject, timeout}
        this._waiting = new Map();
        this._sequence = 0;
        this._writing = Promise.resolve();
        this.closed = false;
    }

    // Connects to socket (a display's) with cookie (from cookieFor()); the
    // connection once it is set up.
    async open(socket, cookie) {
        const until = this._deadline(() => this.close());
        try {
            this._connection = await new Gio.SocketClient().connect_async(Gio.UnixSocketAddress.new(socket), this._cancellable);
            this._input = this._connection.get_input_stream();
            this._output = this._connection.get_output_stream();
            await this._output.write_all_async(setupRequest(cookie), GLib.PRIORITY_DEFAULT, this._cancellable);
            const setup = await readExactly(this._input, 8, this._cancellable);
            await readExactly(this._input, new DataView(setup.buffer).getUint16(6, true) * 4, this._cancellable);
            if (setup[0] !== 1)
                throw new Error('the X server refused the connection');
        } catch (e) {
            this.close();
            throw e;
        } finally {
            until.cancel();
        }
        this._read().catch(() => this.close());
        return this;
    }

    // Calls expired() unless cancel()ed within timeout ms.
    _deadline(expired) {
        let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeout, () => {
            id = 0;
            expired();
            return GLib.SOURCE_REMOVE;
        });
        return {cancel: () => id && GLib.source_remove(id)};
    }

    // Sends a request; with reply, its reply (a DataView of all of it),
    // else nothing. An X error fails it.
    send(bytes, reply = true) {
        if (this.closed)
            return Promise.reject(new Error('closed'));
        const sequence = this._sequence = (this._sequence + 1) & 0xffff;
        const answer = reply
            ? new Promise((resolve, reject) => this._waiting.set(sequence,
                {resolve, reject, timeout: this._deadline(() => this.close())}))
            : Promise.resolve(null);
        this._writing = this._writing
            .then(() => this._output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, this._cancellable))
            .catch(() => this.close());
        return answer;
    }

    async _read() {
        while (!this.closed) {
            const head = await readExactly(this._input, 32, this._cancellable);
            const sequence = new DataView(head.buffer).getUint16(2, true);
            if (head[0] > 1) {
                this._onEvent(head);
                continue;
            }
            let answer = head;
            if (head[0] === 1) {
                const more = new DataView(head.buffer).getUint32(4, true) * 4;
                answer = new Uint8Array(32 + more);
                answer.set(head);
                answer.set(await readExactly(this._input, more, this._cancellable), 32);
            }
            const waiting = this._waiting.get(sequence);
            if (!waiting)
                continue; // an error for a request without a reply
            this._waiting.delete(sequence);
            waiting.timeout.cancel();
            if (head[0] === 1)
                waiting.resolve(new DataView(answer.buffer));
            else
                waiting.reject(new Error(`X error ${head[1]}`));
        }
    }

    close() {
        if (this.closed)
            return;
        this.closed = true;
        this._cancellable.cancel();
        for (const waiting of this._waiting.values()) {
            waiting.timeout.cancel();
            waiting.reject(new Error('closed'));
        }
        this._waiting.clear();
        this._connection?.close(null);
        this._onClosed();
    }
}

// Asks for a window's PropertyNotify events.
export function selectPropertyChangesRequest(window) {
    const out = new Uint8Array(16);
    const view = new DataView(out.buffer);
    out[0] = CHANGE_WINDOW_ATTRIBUTES;
    view.setUint16(2, 4, true);
    view.setUint32(4, window, true);
    view.setUint32(8, CW_EVENT_MASK, true);
    view.setUint32(12, PROPERTY_CHANGE_MASK, true);
    return out;
}

// The window's _NET_WM_ICON values (a Uint32Array), or null without one.
// atom: _NET_WM_ICON's.
export async function readIconProperty(connection, window, atom) {
    const property = await connection.send(getPropertyRequest(window, atom));
    if (property.getUint8(1) !== 32 || property.getUint32(8, true) !== CARDINAL)
        return null;
    const count = property.getUint32(16, true);
    return new Uint32Array(property.buffer.slice(32, 32 + count * 4));
}

// Window icons as they are found and as programs change them (Minecraft
// gives its window its icon only once it is shown), over one connection
// kept while there are windows to watch; onFound(xid) is called whenever
// a window's icon changed. env(name): the Shell's DISPLAY and XAUTHORITY,
// read when connecting as Xwayland starts on demand; sockets: where
// displays listen; timeout: how long a reply may take (ms); better(xid,
// icon, path): for a window whose icon is smaller than GOOD_SIZE, a
// promise of the size of a bigger copy of it ({width, height, rgba}) it
// saved as path, or 0 (lib/bigger.js); asked once per picture.
export class WindowIcons {
    constructor(onFound, options = {}) {
        this._onFound = onFound;
        this._env = options.env ?? (name => GLib.getenv(name));
        this._sockets = options.sockets ?? '/tmp/.X11-unix';
        this._timeout = options.timeout ?? TIMEOUT_MS;
        this._better = options.better ?? null;
        // the better copies looked for: path -> a promise of its size
        this._betters = new Map();
        // xid -> {path, size, from} of its icon (from: the window's own,
        // path: a bigger copy of it, else the same), or null (none, failed)
        this._known = new Map();
        // the windows being read, and those to read again after that
        this._reading = new Set();
        this._again = new Set();
        // {connection, atom} once connected, a promise of it on the way
        this._x = null;
    }

    // The icon path of an X11 window, once read; null until then (and
    // for a window without one).
    get(xid) {
        if (!xid)
            return null;
        if (!this._known.has(xid)) {
            this._known.set(xid, null);
            this._watch(xid);
        }
        return this._known.get(xid)?.path ?? null;
    }

    // How big the window's icon is (its smaller side, px); 0 without one.
    sizeOf(xid) {
        return this._known.get(xid)?.size ?? 0;
    }

    forget(xid) {
        this._known.delete(xid);
        // Nothing left to watch: let Xwayland go when it wants to.
        if (!this._known.size)
            this._disconnect();
    }

    destroy() {
        this._known.clear();
        this._disconnect();
    }

    _disconnect() {
        const x = this._x;
        this._x = null;
        Promise.resolve(x).then(it => it?.connection.close(), () => {});
    }

    // The connection and _NET_WM_ICON's atom (null if the server has none).
    _connect() {
        this._x ??= (async () => {
            const n = displayNumber(this._env('DISPLAY'));
            if (n === null)
                throw new Error('no local X display');
            let cookie = null;
            try {
                cookie = cookieFor(GLib.file_get_contents(this._env('XAUTHORITY') ?? '')[1], n);
            } catch {}
            const x = {atom: 0};
            x.connection = new XConnection(event => this._event(event, x.atom), () => this._closed(x.connection), this._timeout);
            await x.connection.open(`${this._sockets}/X${n}`, cookie);
            x.atom = (await x.connection.send(internAtomRequest('_NET_WM_ICON'))).getUint32(8, true);
            return x;
        })();
        const x = this._x;
        x.catch(() => {
            if (this._x === x)
                this._x = null;
        });
        return x;
    }

    _closed(connection) {
        Promise.resolve(this._x).then(it => {
            if (it?.connection === connection)
                this._x = null;
        }, () => {});
    }

    async _watch(xid) {
        try {
            const {connection, atom} = await this._connect();
            // Forgotten meanwhile (and the connection closed with the last).
            if (!atom || !this._known.has(xid))
                return;
            // Watched before read: no change can slip in between.
            connection.send(selectPropertyChangesRequest(xid), false);
            await this._read(xid);
        } catch {
            // No icon then: no X server, one that went away.
        }
    }

    // An event on the connection; atom: _NET_WM_ICON's there.
    _event(event, atom) {
        const view = new DataView(event.buffer);
        const xid = view.getUint32(4, true);
        if ((event[0] & 0x7f) === PROPERTY_NOTIFY && view.getUint32(8, true) === atom && this._known.has(xid))
            this._read(xid);
    }

    // A bigger copy of a small icon (found) instead, once there is one.
    async _upgrade(xid, icon, found) {
        const rgba = toRgba(icon);
        const path = iconFile(rgba, 'bigger');
        if (!this._betters.has(path))
            this._betters.set(path, this._better(xid, {width: icon.width, height: icon.height, rgba}, path));
        const size = await this._betters.get(path);
        if (size && this._known.get(xid)?.from === found.path) {
            this._known.set(xid, {path, size, from: found.path});
            this._onFound(xid);
        }
    }

    // Reads a window's icon (again after a read under way, if asked to
    // meanwhile) and tells when it changed.
    async _read(xid) {
        if (!this._known.has(xid))
            return;
        if (this._reading.has(xid)) {
            this._again.add(xid);
            return;
        }
        this._reading.add(xid);
        try {
            const {connection, atom} = await this._connect();
            const icon = biggestIcon(await readIconProperty(connection, xid, atom) ?? []);
            const path = icon ? saveIcon(icon) : null;
            const found = icon ? {path, size: Math.min(icon.width, icon.height), from: path} : null;
            if (this._known.has(xid) && this._known.get(xid)?.from !== found?.path) {
                this._known.set(xid, found);
                this._onFound(xid);
            }
            // Looked for meanwhile: a search may take seconds.
            if (found && found.size < GOOD_SIZE && this._better && this._known.get(xid)?.path === found.path)
                this._upgrade(xid, icon, found).catch(() => {});
        } catch {
            // A window gone, an X server that went away.
        } finally {
            this._reading.delete(xid);
        }
        if (this._again.delete(xid))
            await this._read(xid);
    }
}

// An X11 window's id from its description ("0x4e00007 (title)"), or null
// for a Wayland window.
export function xidOf(description) {
    const m = description?.match(/^0x([0-9a-f]+)\b/i);
    return m ? parseInt(m[1], 16) : null;
}
