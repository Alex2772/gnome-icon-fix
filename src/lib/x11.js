// The icon an X11 program gives its own windows (_NET_WM_ICON), as KDE
// and GNOME before 45 showed it: Tk (tkinter's iconphoto), Java, SDL,
// Wine and older games set it, often with no .desktop file to tell
// anything else. Mutter no longer reads it, so it is asked of the X
// server here, over a connection of our own.
//
// Asynchronous only: Xwayland is a client of the Shell too, and a request
// waiting on it from the Shell's thread could wait on the Shell itself.
// Only local displays (:N); the cookie comes from XAUTHORITY.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {cacheDir, exists} from './util.js';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');

const COOKIE = 'MIT-MAGIC-COOKIE-1';
const CARDINAL = 6;
const INTERN_ATOM = 16;
const GET_PROPERTY = 20;
// The most of the property read: 1 MiB of 32-bit values (a 512 px icon).
const MAX_VALUES = 1 << 18;
const TIMEOUT_MS = 2000;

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

// Writes an icon to ~/.cache/icon-fix/window-icons/<sha1>.png (named after
// its pixels, so the same icon is one file); its path.
export function saveIcon(icon) {
    const rgba = toRgba(icon);
    const dir = cacheDir('window-icons');
    const path = `${dir}/${GLib.compute_checksum_for_data(GLib.ChecksumType.SHA1, rgba)}.png`;
    if (!exists(path)) {
        GLib.mkdir_with_parents(dir, 0o755);
        GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(rgba), GdkPixbuf.Colorspace.RGB, true, 8,
            icon.width, icon.height, icon.width * 4).savev(path, 'png', [], []);
    }
    return path;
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

// A reply (32 bytes and what it says follows); an error throws.
async function reply(input, cancellable) {
    const head = await readExactly(input, 32, cancellable);
    if (head[0] !== 1)
        throw new Error(`X error ${head[1]}`);
    const more = new DataView(head.buffer).getUint32(4, true) * 4;
    const out = new Uint8Array(32 + more);
    out.set(head);
    out.set(await readExactly(input, more, cancellable), 32);
    return new DataView(out.buffer);
}

// The window's _NET_WM_ICON values (a Uint32Array), or null without one.
// socket: the display's socket path; cookie: from cookieFor().
export async function readIconProperty(socket, cookie, window, cancellable = null) {
    const connection = await new Gio.SocketClient().connect_async(Gio.UnixSocketAddress.new(socket), cancellable);
    try {
        const input = connection.get_input_stream();
        const output = connection.get_output_stream();
        await output.write_all_async(setupRequest(cookie), GLib.PRIORITY_DEFAULT, cancellable);
        const setup = await readExactly(input, 8, cancellable);
        await readExactly(input, new DataView(setup.buffer).getUint16(6, true) * 4, cancellable);
        if (setup[0] !== 1)
            throw new Error('the X server refused the connection');

        await output.write_all_async(internAtomRequest('_NET_WM_ICON'), GLib.PRIORITY_DEFAULT, cancellable);
        const atom = (await reply(input, cancellable)).getUint32(8, true);
        if (!atom)
            return null;
        await output.write_all_async(getPropertyRequest(window, atom), GLib.PRIORITY_DEFAULT, cancellable);
        const property = await reply(input, cancellable);
        if (property.getUint8(1) !== 32 || property.getUint32(8, true) !== CARDINAL)
            return null;
        const count = property.getUint32(16, true);
        return new Uint32Array(property.buffer.slice(32, 32 + count * 4));
    } finally {
        connection.close(null);
    }
}

// Window icons as they are found, one request per window; onFound(xid)
// is called once an icon was saved. env(name): the Shell's DISPLAY and
// XAUTHORITY, read for each window as Xwayland starts on demand;
// sockets: where displays listen; timeout: how long one may take (ms).
export class WindowIcons {
    constructor(onFound, options = {}) {
        this._onFound = onFound;
        this._env = options.env ?? (name => GLib.getenv(name));
        this._sockets = options.sockets ?? '/tmp/.X11-unix';
        this._timeout = options.timeout ?? TIMEOUT_MS;
        // xid -> icon path, or null (none, or failed)
        this._known = new Map();
        // the requests under way
        this._pending = new Set();
    }

    // The icon path of an X11 window, once read; null until then (and
    // for a window without one).
    get(xid) {
        if (!xid)
            return null;
        if (!this._known.has(xid)) {
            this._known.set(xid, null);
            this._read(xid);
        }
        return this._known.get(xid);
    }

    forget(xid) {
        this._known.delete(xid);
    }

    destroy() {
        for (const cancellable of this._pending)
            cancellable.cancel();
        this._known.clear();
    }

    async _read(xid) {
        const n = displayNumber(this._env('DISPLAY'));
        if (n === null)
            return;
        // Given up after a while, or with all the others on destroy().
        const cancellable = new Gio.Cancellable();
        this._pending.add(cancellable);
        let timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeout, () => {
            timeout = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        try {
            let cookie = null;
            try {
                cookie = cookieFor(GLib.file_get_contents(this._env('XAUTHORITY') ?? '')[1], n);
            } catch {}
            const icon = biggestIcon(await readIconProperty(`${this._sockets}/X${n}`, cookie, xid, cancellable) ?? []);
            if (icon && this._known.has(xid)) {
                this._known.set(xid, saveIcon(icon));
                this._onFound(xid);
            }
        } catch {
            // No icon then: a window gone, an X server that went away.
        } finally {
            if (timeout)
                GLib.source_remove(timeout);
            this._pending.delete(cancellable);
        }
    }
}

// An X11 window's id from its description ("0x4e00007 (title)"), or null
// for a Wayland window.
export function xidOf(description) {
    const m = description?.match(/^0x([0-9a-f]+)\b/i);
    return m ? parseInt(m[1], 16) : null;
}
