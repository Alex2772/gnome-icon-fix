import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {HOME, eq, ok, test} from './harness.js';
import * as x11 from '../src/lib/x11.js';

const SOCKETS = `${HOME}/x11`;
const ATOM = 301;
const pad4 = n => (n + 3) & ~3;

// Two icons: 2x1 (red, half-transparent green) and 1x1 (blue).
const ICON = new Uint32Array([2, 1, 0xffff0000, 0x8000ff00, 1, 1, 0xff0000ff]);

async function readN(stream, n) {
    const out = new Uint8Array(n);
    for (let got = 0; got < n;) {
        const bytes = (await stream.read_bytes_async(n - got, GLib.PRIORITY_DEFAULT, null)).toArray();
        if (!bytes.length)
            return null;
        out.set(bytes, got);
        got += bytes.length;
    }
    return out;
}

function reply(head, data = new Uint8Array()) {
    const out = new Uint8Array(32 + data.length);
    out.set(head);
    new DataView(out.buffer).setUint32(4, data.length / 4, true);
    out.set(data, 32);
    return out;
}

// A fake X server on display :n: answers the setup, InternAtom and
// GetProperty as mode says, and keeps who asked for which window's
// property changes. Returns {mode, icons, cookies, selected, notify(), stop()}.
function fakeServer(n) {
    GLib.mkdir_with_parents(SOCKETS, 0o755);
    GLib.unlink(`${SOCKETS}/X${n}`);
    const server = {mode: 'icon', icons: new Map([[0x400007, ICON]]), cookies: [], selected: [], clients: []};
    const service = new Gio.SocketService();
    service.add_address(Gio.UnixSocketAddress.new(`${SOCKETS}/X${n}`), Gio.SocketType.STREAM,
        Gio.SocketProtocol.DEFAULT, null);
    service.connect('incoming', (_s, connection) => {
        serve(connection, server).catch(() => {});
        return true;
    });
    service.start();
    // A PropertyNotify (sent: as a SendEvent) to every client.
    server.notify = (window, atom = ATOM, code = 28) => {
        const event = new Uint8Array(32);
        event[0] = code;
        new DataView(event.buffer).setUint32(4, window, true);
        new DataView(event.buffer).setUint32(8, atom, true);
        for (const send of server.clients)
            send(event);
    };
    server.stop = () => {
        service.stop();
        service.close();
    };
    return server;
}

async function serve(connection, server) {
    const input = connection.get_input_stream();
    const output = connection.get_output_stream();
    let writing = Promise.resolve();
    const send = bytes => {
        writing = writing.then(() => output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, null));
        return writing;
    };
    const head = await readN(input, 12);
    const view = new DataView(head.buffer);
    const [nameLength, dataLength] = [view.getUint16(6, true), view.getUint16(8, true)];
    const auth = await readN(input, pad4(nameLength) + pad4(dataLength));
    server.cookies.push(new TextDecoder().decode(auth.slice(pad4(nameLength), pad4(nameLength) + dataLength)));
    if (server.mode === 'refuse') {
        await send(new Uint8Array([0, 0, 11, 0, 0, 0, 1, 0, 0, 0, 0, 0]));
        return;
    }
    if (server.mode === 'hang-up') {
        connection.close(null);
        return;
    }
    if (server.mode === 'stall-setup')
        return;
    await send(new Uint8Array([1, 0, 11, 0, 0, 0, 1, 0, 0, 0, 0, 0]));
    server.clients.push(bytes => send(bytes).catch(() => {}));
    for (let sequence = 1; ; sequence++) {
        const request = await readN(input, 4);
        if (!request)
            return;
        const rest = await readN(input, new DataView(request.buffer).getUint16(2, true) * 4 - 4);
        const window = new DataView(rest.buffer).getUint32(0, true);
        const answer = new Uint8Array(32);
        const av = new DataView(answer.buffer);
        av.setUint16(2, sequence, true);
        if (request[0] === 2) {
            server.selected.push(window);
            // Only an error ever answers it: a window that is gone.
            if (!server.icons.has(window) && window === 0x666) {
                answer[0] = 0;
                answer[1] = 3;
                await send(answer);
            }
            continue;
        }
        if (server.mode === 'stall')
            continue;
        if (server.mode === 'slow')
            await settle(50);
        answer[0] = 1;
        if (request[0] === 16) {
            av.setUint32(8, server.mode === 'no-atom' ? 0 : ATOM, true);
            await send(answer);
        } else if (server.mode === 'error') {
            answer[0] = 0;
            answer[1] = 3;
            await send(answer);
        } else {
            const values = server.icons.get(window) ?? new Uint32Array();
            answer[1] = server.mode === 'format8' ? 8 : 32;
            av.setUint32(8, server.mode === 'atom-type' ? 4 : 6, true);
            av.setUint32(16, values.length, true);
            await send(reply(answer, new Uint8Array(values.buffer)));
        }
    }
}

// An X authority file's entry: family, address, number, name, data.
function xauthEntry(number, name, data) {
    const fields = ['host', number, name, data].map(f => new TextEncoder().encode(f));
    const out = new Uint8Array(2 + fields.reduce((n, f) => n + 2 + f.length, 0));
    const view = new DataView(out.buffer);
    view.setUint16(0, 256);
    let at = 2;
    for (const f of fields) {
        view.setUint16(at, f.length);
        out.set(f, at + 2);
        at += 2 + f.length;
    }
    return out;
}

const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
};

const text = bytes => new TextDecoder().decode(bytes);

test('x11: displays, cookies and ids', () => {
    eq([':0', 'unix:12.0', ':3.1', 'host:0', '', null].map(x11.displayNumber), [0, 12, 3, null, null, null]);
    const file = concat(xauthEntry('1', 'XDM-AUTHORIZATION-1', 'nope'), xauthEntry('', 'MIT-MAGIC-COOKIE-1', 'any'),
        xauthEntry('7', 'MIT-MAGIC-COOKIE-1', 'seven'));
    eq(text(x11.cookieFor(file, 7).data), 'seven');
    eq(text(x11.cookieFor(file, 7).name), 'MIT-MAGIC-COOKIE-1');
    eq(text(x11.cookieFor(file, 2).data), 'any', 'one for any display');
    eq(text(x11.cookieFor(concat(file, xauthEntry('', 'MIT-MAGIC-COOKIE-1', 'later')), 2).data), 'any', 'the first of them');
    eq(x11.cookieFor(xauthEntry('1', 'MIT-MAGIC-COOKIE-1', 'one'), 2), null);
    eq(x11.cookieFor(file.slice(0, 20), 7), null, 'cut short');
    eq(x11.cookieFor(new Uint8Array([0, 1, 0]), 0), null);
    eq(x11.xidOf('0x4e00007 (Tk)'), 0x4e00007);
    eq(x11.xidOf('0x1A'), 26);
    eq([x11.xidOf('W12'), x11.xidOf(null)], [null, null]);
});

test('x11: requests', () => {
    const setup = x11.setupRequest({name: new Uint8Array([1, 2, 3]), data: new Uint8Array([9])});
    eq([...setup], [0x6c, 0, 11, 0, 0, 0, 3, 0, 1, 0, 0, 0, 1, 2, 3, 0, 9, 0, 0, 0]);
    eq(x11.setupRequest(null).length, 12);
    eq([...x11.internAtomRequest('AB')], [16, 1, 3, 0, 2, 0, 0, 0, 65, 66, 0, 0]);
    const get = new DataView(x11.getPropertyRequest(0x10, 0x20).buffer);
    eq([get.getUint8(0), get.getUint16(2, true), get.getUint32(4, true), get.getUint32(8, true),
        get.getUint32(12, true), get.getUint32(20, true)], [20, 6, 0x10, 0x20, 6, 1 << 18]);
});

test('x11: the biggest icon, as a picture', () => {
    const icon = x11.biggestIcon(new Uint32Array([1, 1, 5, ...ICON]));
    eq([icon.width, icon.height, [...icon.pixels]], [2, 1, [0xffff0000, 0x8000ff00]]);
    eq(x11.biggestIcon(new Uint32Array([4, 4, 1, 2])), null, 'cut short');
    eq(x11.biggestIcon(new Uint32Array([0, 3])), null);
    eq(x11.biggestIcon(new Uint32Array([3, 0])), null);
    eq(x11.biggestIcon([]), null);
    eq([...x11.toRgba(icon)], [255, 0, 0, 255, 0, 255, 0, 128]);
    const path = x11.saveIcon(icon);
    ok(path.startsWith(`${HOME}/.cache/icon-fix/window-icons/`) && path.endsWith('.png'), path);
    eq(x11.saveIcon(icon), path, 'the same picture, the same file');
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
    eq([pixbuf.get_width(), pixbuf.get_height(), pixbuf.get_has_alpha()], [128, 64, true], 'scaled up, whole times, its bigger side to 128');
    const px = pixbuf.get_pixels();
    eq([...px.slice(0, 4)], [255, 0, 0, 255], 'each pixel a square');
    eq([...px.slice(63 * 4, 65 * 4)], [255, 0, 0, 255, 0, 255, 0, 128]);
    const big = x11.saveIcon({width: 128, height: 200, pixels: new Uint32Array(128 * 200).fill(0xff102030)});
    eq(GdkPixbuf.Pixbuf.get_file_info(big).slice(1), [128, 200], 'big enough as it is');
});

const settle = (ms = 200) => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

async function fails(promise) {
    try {
        await promise;
    } catch {
        return true;
    }
    return false;
}

test('x11: a connection of our own', async () => {
    const server = fakeServer(5);
    const socket = `${SOCKETS}/X5`;
    const cookie = {name: new TextEncoder().encode('MIT-MAGIC-COOKIE-1'), data: new TextEncoder().encode('secret')};
    const events = [];
    let closed = 0;
    const open = (timeout = 2000) => new x11.XConnection(e => events.push(e), () => closed++, timeout).open(socket, cookie);
    try {
        const c = await open();
        eq(server.cookies.at(-1), 'secret');
        const atom = (await c.send(x11.internAtomRequest('_NET_WM_ICON'))).getUint32(8, true);
        eq(atom, ATOM);
        eq([...await x11.readIconProperty(c, 0x400007, atom)], [...ICON]);
        eq([...await x11.readIconProperty(c, 0x123, atom)], [], 'a window without one');
        eq(await c.send(x11.selectPropertyChangesRequest(0x666), false), null);
        await settle();
        eq(server.selected, [0x666]);
        eq([...await x11.readIconProperty(c, 0x400007, atom)], [...ICON], 'its error is nobody\'s');
        server.notify(0x400007);
        await settle();
        eq(events.map(e => new DataView(e.buffer).getUint32(4, true)), [0x400007]);
        for (const mode of ['format8', 'atom-type']) {
            server.mode = mode;
            eq(await x11.readIconProperty(c, 0x400007, atom), null, mode);
        }
        server.mode = 'error';
        ok(await fails(c.send(x11.getPropertyRequest(0x400007, atom))), 'an X error');
        eq(closed, 0, 'and still open');
        c.close();
        c.close();
        eq(closed, 1, 'closed once');
        ok(await fails(c.send(x11.internAtomRequest('X'))), 'closed');

        // A reply that never comes.
        server.mode = 'stall';
        const slow = await open(100);
        ok(await fails(slow.send(x11.internAtomRequest('X'))));
        ok(slow.closed);

        for (const mode of ['refuse', 'hang-up', 'stall-setup']) {
            server.mode = mode;
            ok(await fails(open(100)), mode);
        }
        ok(await fails(new x11.XConnection(() => {}, () => {}).open(`${SOCKETS}/X404`, null)), 'no server');

        // Closed by whoever gets its event.
        server.mode = 'icon';
        const quits = await new x11.XConnection(() => quits.close(), () => {}).open(socket, null);
        server.notify(1);
        await settle();
        ok(quits.closed);
    } finally {
        server.stop();
    }
});

test('x11: WindowIcons asks the Shell\'s display', () => {
    const icons = new x11.WindowIcons(() => {});
    eq([icons._env('HOME'), icons._sockets, icons._timeout], [HOME, '/tmp/.X11-unix', 2000]);
    icons.destroy();
});

test('x11: WindowIcons watches the windows', async () => {
    const server = fakeServer(6);
    GLib.file_set_contents(`${HOME}/xauth`, xauthEntry('6', 'MIT-MAGIC-COOKIE-1', 'six'));
    const vars = {DISPLAY: ':6', XAUTHORITY: `${HOME}/xauth`};
    const found = [];
    const icons = new x11.WindowIcons(xid => found.push(xid), {env: name => vars[name], sockets: SOCKETS, timeout: 100});
    try {
        eq(icons.get(0x400007), null, 'not read yet');
        eq(icons.get(null), null);
        icons.get(0x400010);
        await settle();
        eq(found, [0x400007], 'the one with an icon');
        const first = icons.get(0x400007);
        ok(first.endsWith('.png'));
        eq([icons.sizeOf(0x400007), icons.sizeOf(0x400010)], [1, 0], 'its smaller side');
        eq(server.cookies, ['six'], 'one connection');
        eq(server.selected, [0x400007, 0x400010], 'watched');

        // The program gives its window an icon later (Minecraft), changes
        // it, sets it again the same; other properties, other windows.
        server.icons.set(0x400010, new Uint32Array([1, 1, 0xff00ff00]));
        server.notify(0x400010);
        await settle();
        eq(found, [0x400007, 0x400010]);
        server.icons.set(0x400010, new Uint32Array([1, 1, 0xff0000ff]));
        server.notify(0x400010, ATOM, 28 | 0x80);
        server.notify(0x400010);
        server.notify(0x400010);
        server.notify(0x400010, 99);
        server.notify(0x400010, ATOM, 22);
        server.notify(0x999);
        await settle();
        eq(found, [0x400007, 0x400010, 0x400010], 'once per change');
        ok(icons.get(0x400010) !== first);

        // Forgotten while being read, and read again.
        server.mode = 'slow';
        server.notify(0x400010);
        server.notify(0x400010);
        await settle(20);
        icons.forget(0x400010);
        await settle();
        eq(found.length, 3);
        server.mode = 'icon';
        icons.get(0x400010);
        await settle();
        eq(found.length, 4);

        // Forgotten windows aren't read; the last one closes the connection.
        icons.forget(0x400010);
        server.notify(0x400010);
        await settle();
        eq(found.length, 4);
        icons.forget(0x400007);
        await settle();
        icons.get(0x400007);
        icons.forget(0x400007);
        await settle();
        eq(server.cookies.length, 2, 'a connection each time, none kept');

        // A connection that fails is made anew for the next window.
        server.mode = 'stall';
        icons.get(0x400011);
        await settle();
        server.mode = 'icon';
        icons.get(0x400007);
        await settle();
        eq(found.length, 5);
        server.mode = 'error';
        server.notify(0x400007);
        await settle();
        eq(found.length, 5, 'a read that fails');
        server.mode = 'stall';
        server.notify(0x400007);
        await settle();
        server.mode = 'icon';
        const before = server.cookies.length;
        icons.get(0x400012);
        await settle();
        eq(server.cookies.length, before + 1, 'one that stopped answering');
        icons.destroy();

        // No X server, no cookie, no display, no such property: nothing.
        server.mode = 'no-atom';
        icons.get(0x400007);
        await settle();
        delete vars.XAUTHORITY;
        icons.get(0x400008);
        await settle();
        icons.destroy();
        vars.DISPLAY = ':9';
        icons.get(0x400007);
        await settle();
        vars.DISPLAY = 'elsewhere:0';
        icons.get(0x400008);
        await settle();
        eq(found.length, 5);
        // Given up before it failed.
        vars.DISPLAY = ':9';
        icons.get(0x400013);
        icons.destroy();
        await settle();
        icons.destroy();
    } finally {
        server.stop();
    }
});

test('x11: WindowIcons looks for a bigger copy of a small icon', async () => {
    const server = fakeServer(7);
    const vars = {DISPLAY: ':7'};
    const found = [];
    const asked = [];
    let answer = 256;
    let gate = Promise.resolve();
    const better = (xid, icon, path) => {
        asked.push([xid, icon.width, icon.height, icon.rgba.length, path.endsWith('-bigger.png')]);
        const size = answer;
        return gate.then(() => {
            if (size < 0)
                throw new Error('broken');
            return size;
        });
    };
    const icons = new x11.WindowIcons(xid => found.push(xid), {env: name => vars[name], sockets: SOCKETS, timeout: 100, better});
    try {
        server.icons.set(0x400020, ICON);
        server.icons.set(0x400021, ICON);
        icons.get(0x400020);
        await settle();
        icons.get(0x400021);
        await settle();
        eq(asked, [[0x400020, 2, 1, 8, true]], 'once per picture');
        eq(found, [0x400020, 0x400020, 0x400021, 0x400021], 'its own, then the bigger one');
        ok(icons.get(0x400021).endsWith('-bigger.png'));
        eq(icons.sizeOf(0x400021), 256);

        // The same icon set again: nothing changes, nothing is looked for.
        server.notify(0x400021);
        await settle();
        eq(found.length, 4);

        // None bigger, a search that fails, a window changed meanwhile;
        // a big icon isn't looked for.
        answer = 0;
        server.icons.set(0x400022, new Uint32Array([1, 2, 1, 2]));
        icons.get(0x400022);
        await settle();
        eq(icons.sizeOf(0x400022), 1);
        answer = -1;
        server.icons.set(0x400023, new Uint32Array([1, 1, 7]));
        icons.get(0x400023);
        await settle();
        eq(icons.sizeOf(0x400023), 1);
        answer = 256;
        let open;
        gate = new Promise(resolve => {
            open = resolve;
        });
        server.icons.set(0x400024, new Uint32Array([1, 1, 9]));
        icons.get(0x400024);
        await settle();
        icons.forget(0x400024);
        open();
        await settle();
        eq(icons.sizeOf(0x400024), 0);
        const big = new Uint32Array(2 + 64 * 64);
        big.set([64, 64]);
        server.icons.set(0x400025, big);
        const before = asked.length;
        icons.get(0x400025);
        await settle();
        icons.get(0x400026);
        await settle();
        eq([icons.sizeOf(0x400025), icons.sizeOf(0x400026), asked.length], [64, 0, before], 'nor none');
        server.mode = 'slow';
        server.icons.set(0x400027, new Uint32Array([1, 1, 11]));
        icons.get(0x400027);
        await settle(20);
        icons.forget(0x400027);
        await settle();
        eq(asked.length, before, 'nor for a window gone meanwhile');
    } finally {
        icons.destroy();
        server.stop();
    }
});
