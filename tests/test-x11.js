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
// GetProperty as mode says. Returns {mode, cookies, stop()}.
function fakeServer(n) {
    GLib.mkdir_with_parents(SOCKETS, 0o755);
    GLib.unlink(`${SOCKETS}/X${n}`);
    const server = {mode: 'icon', cookies: [], connections: []};
    const service = new Gio.SocketService();
    service.add_address(Gio.UnixSocketAddress.new(`${SOCKETS}/X${n}`), Gio.SocketType.STREAM,
        Gio.SocketProtocol.DEFAULT, null);
    service.connect('incoming', (_s, connection) => {
        server.connections.push(connection);
        serve(connection, server).catch(() => {});
        return true;
    });
    service.start();
    server.stop = () => {
        service.stop();
        service.close();
    };
    return server;
}

async function serve(connection, server) {
    const input = connection.get_input_stream();
    const output = connection.get_output_stream();
    const send = bytes => output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, null);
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
    await send(new Uint8Array([1, 0, 11, 0, 0, 0, 1, 0, 0, 0, 0, 0]));
    for (;;) {
        const request = await readN(input, 4);
        if (!request)
            return;
        const rest = await readN(input, new DataView(request.buffer).getUint16(2, true) * 4 - 4);
        if (server.mode === 'stall')
            continue;
        if (request[0] === 16) {
            const atom = new Uint8Array(32);
            atom[0] = 1;
            new DataView(atom.buffer).setUint32(8, server.mode === 'no-atom' ? 0 : ATOM, true);
            await send(atom);
        } else if (server.mode === 'error') {
            await send(new Uint8Array(32).fill(3, 1, 2));
        } else {
            const window = new DataView(rest.buffer).getUint32(0, true);
            const values = server.mode === 'icon' && window === 0x400007 ? ICON : new Uint32Array();
            const property = new Uint8Array(32);
            property[0] = 1;
            property[1] = server.mode === 'format8' ? 8 : 32;
            const pv = new DataView(property.buffer);
            pv.setUint32(8, server.mode === 'atom-type' ? 4 : 6, true);
            pv.setUint32(16, values.length, true);
            await send(reply(property, new Uint8Array(values.buffer)));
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
    eq([pixbuf.get_width(), pixbuf.get_height(), pixbuf.get_has_alpha()], [2, 1, true]);
});

test('x11: reading a window\'s icon from the server', async () => {
    const server = fakeServer(5);
    const socket = `${SOCKETS}/X5`;
    const cookie = {name: new TextEncoder().encode('MIT-MAGIC-COOKIE-1'), data: new TextEncoder().encode('secret')};
    try {
        eq([...await x11.readIconProperty(socket, cookie, 0x400007)], [...ICON]);
        eq(server.cookies.at(-1), 'secret');
        eq([...await x11.readIconProperty(socket, null, 0x123)], [], 'a window without one');
        for (const mode of ['no-atom', 'format8', 'atom-type']) {
            server.mode = mode;
            eq(await x11.readIconProperty(socket, null, 0x400007), null, mode);
        }
        for (const mode of ['error', 'refuse', 'hang-up']) {
            server.mode = mode;
            let failed = false;
            try {
                await x11.readIconProperty(socket, null, 0x400007);
            } catch {
                failed = true;
            }
            ok(failed, mode);
        }
    } finally {
        server.stop();
    }
});

test('x11: WindowIcons asks the Shell\'s display', () => {
    const icons = new x11.WindowIcons(() => {});
    eq([icons._env('HOME'), icons._sockets, icons._timeout], [HOME, '/tmp/.X11-unix', 2000]);
    icons.destroy();
});

test('x11: WindowIcons reads each window once', async () => {
    const server = fakeServer(6);
    GLib.file_set_contents(`${HOME}/xauth`, xauthEntry('6', 'MIT-MAGIC-COOKIE-1', 'six'));
    const vars = {DISPLAY: ':6', XAUTHORITY: `${HOME}/xauth`};
    const found = [];
    let done;
    const icons = new x11.WindowIcons(xid => {
        found.push(xid);
        done?.();
    }, {env: name => vars[name], sockets: SOCKETS, timeout: 100});
    try {
        const arrived = new Promise(resolve => {
            done = resolve;
        });
        eq(icons.get(0x400007), null, 'not read yet');
        eq(icons.get(null), null);
        await arrived;
        eq(found, [0x400007]);
        ok(icons.get(0x400007).endsWith('.png'));
        eq(server.cookies, ['six']);
        icons.forget(0x400007);

        // No icon, no X server, no display: nothing, quietly.
        const settle = () => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        icons.get(0x123);
        delete vars.XAUTHORITY;
        icons.get(0x400010);
        await settle();
        vars.XAUTHORITY = `${HOME}/missing`;
        vars.DISPLAY = ':9';
        icons.get(0x400007);
        vars.DISPLAY = 'elsewhere:0';
        icons.get(0x400008);
        await settle();
        eq(found, [0x400007]);
        eq([icons.get(0x123), icons.get(0x400007)], [null, null]);

        // The server knows no such property.
        vars.DISPLAY = ':6';
        server.mode = 'no-atom';
        icons.get(0x400007);
        await settle();
        eq(found, [0x400007]);

        // Given up after a while, and on destroy().
        vars.DISPLAY = ':6';
        server.mode = 'stall';
        icons.get(0x400009);
        await settle();
        icons.get(0x40000a);
        icons.destroy();
        await settle();
        eq(found, [0x400007]);
    } finally {
        server.stop();
    }
});
