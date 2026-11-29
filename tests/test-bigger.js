import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {HOME, eq, ok, test} from './harness.js';
import {findBigger, foldersOf, icnsImages, rgbaOf, unlike} from '../src/lib/bigger.js';

const DIR = `${HOME}/bigger`;

// A picture that looks the same at any size: quadrants of four colors.
function picture(width, height = width, colors = [0xff0000ff, 0x00ff00ff, 0x0000ffff, 0xffff0080]) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
    for (let q = 0; q < 4; q++) {
        const x = q % 2 ? Math.floor(width / 2) : 0;
        const y = q > 1 ? Math.floor(height / 2) : 0;
        pixbuf.new_subpixbuf(x, y, q % 2 ? width - x : Math.floor(width / 2), q > 1 ? height - y : Math.floor(height / 2))
            .fill(colors[q]);
    }
    return pixbuf;
}

const pngBytes = pixbuf => pixbuf.save_to_bufferv('png', [], [])[1];

function write(path, bytes) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, bytes);
}

// An .icns file of PNG entries (and one that isn't a PNG).
function icns(...pngs) {
    const entries = [...pngs.map(png => ['ic10', png]), ['is32', new Uint8Array([1, 2, 3])]];
    const length = 8 + entries.reduce((n, [, data]) => n + 8 + data.length, 0);
    const out = new Uint8Array(length);
    const view = new DataView(out.buffer);
    out.set(new TextEncoder().encode('icns'));
    view.setUint32(4, length);
    let at = 8;
    for (const [type, data] of entries) {
        out.set(new TextEncoder().encode(type), at);
        view.setUint32(at + 4, 8 + data.length);
        out.set(data, at + 8);
        at += 8 + data.length;
    }
    return out;
}

const small = () => ({width: 8, height: 8, rgba: rgbaOf(picture(8))});

test('bigger: a program\'s own folders', () => {
    const L = `${HOME}/.local/share/Launcher`;
    for (const d of [`${L}/libraries/lib`, `${L}/assets/objects`, `${L}/instances/i/minecraft`, `${HOME}/.local/jdk/jre/bin`,
        `${HOME}/.var/app/org.example.App/data/game`, `${HOME}/Games/Foo/bin`, `${HOME}/.cache/thing/x`])
        GLib.mkdir_with_parents(d, 0o755);
    write(`${L}/libraries/lib/x.jar`, new Uint8Array([1]));
    const fd = `${DIR}/proc/77/fd`;
    GLib.mkdir_with_parents(fd, 0o755);
    for (const [n, target] of [['3', `${L}/libraries/lib/x.jar`], ['4', '/dev/null'], ['5', `${HOME}/gone/file`],
        ['6', `${HOME}/.cache/thing/x/log`]]) {
        GLib.unlink(`${fd}/${n}`);
        Gio.File.new_for_path(`${fd}/${n}`).make_symbolic_link(target, null);
    }
    const proc = {pid: 77, cwd: `${L}/instances/i/minecraft`, argv: [`${HOME}/.local/jdk/jre/bin/java`,
        `-Djava.library.path=${L}/instances/i/natives`, '-cp', `/tmp/.mount_x/NewLaunch.jar:${L}/libraries/lib/x.jar`,
        'Main', `--dir=${HOME}/Games/Foo/bin`, `${HOME}/.var/app/org.example.App/data/game`, 'relative', HOME]};
    eq(foldersOf(proc, `${DIR}/proc`), [L, `${HOME}/.local/jdk`, `${HOME}/Games/Foo`,
        `${HOME}/.var/app/org.example.App`, `${HOME}/.cache/thing`]);
    eq(foldersOf({pid: 78, cwd: HOME, argv: []}, `${DIR}/proc`), [], 'nothing of its own');
    eq(foldersOf({pid: 999999999, cwd: null, argv: [`${L}/assets/objects`, L]}), [L], 'the outer one, wherever it is');
});

test('bigger: pictures compared', () => {
    const a = rgbaOf(picture(4));
    eq(unlike(a, a), 0);
    ok(unlike(a, rgbaOf(picture(4, 4, [0xffffffff, 0, 0, 0]))) > 0.2);
    eq(rgbaOf(GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 2, 1)).length, 8, 'no alpha: opaque');
    eq(icnsImages(icns(pngBytes(picture(16)))).map(i => [i.width, i.height]), [[16, 16]]);
    const cut = icns(pngBytes(picture(16)));
    eq(icnsImages(cut.slice(0, 30)), [], 'cut short');
    const bad = icns(pngBytes(picture(16)));
    new DataView(bad.buffer).setUint32(12, 4);
    eq(icnsImages(bad), [], 'an entry shorter than its header');
});

test('bigger: a bigger copy among the program\'s files', async () => {
    const root = `${DIR}/game`;
    // The same picture bigger: a PNG with no extension (assets under their
    // hash), an .icns holding a still bigger one, an SVG; and others.
    write(`${root}/objects/ab/ab12`, pngBytes(picture(64)));
    write(`${root}/icons/app.icns`, icns(pngBytes(picture(32)), pngBytes(picture(256))));
    write(`${root}/other.png`, pngBytes(picture(512, 512, [0xffffffff, 0xffffffff, 0, 0])));
    write(`${root}/wide.png`, pngBytes(picture(512, 256)));
    write(`${root}/tiny.png`, pngBytes(picture(8)));
    write(`${root}/broken.png`, pngBytes(picture(600)).slice(0, 60));
    write(`${root}/sound.ogg`, new TextEncoder().encode('OggS not a picture'));
    write(`${root}/empty`, new Uint8Array());
    write(`${HOME}/bigger/deep/a/b/c/d/far.png`, pngBytes(picture(1000)));
    write(`${root}/locked.png`, pngBytes(picture(700)));
    Gio.File.new_for_path(`${root}/locked.png`).set_attribute_uint32('unix::mode', 0, Gio.FileQueryInfoFlags.NONE, null);
    write(`${root}/icons/broken.icns`, icns(pngBytes(picture(300)).slice(0, 40)));
    write(`${root}/notes.xml`, new TextEncoder().encode('<?xml version="1.0"?><notes/>'));

    const path = `${HOME}/.cache/icon-fix/window-icons/found.png`;
    eq(await findBigger(small(), [root], path), 256, 'the .icns one, the biggest');
    let saved = GdkPixbuf.Pixbuf.new_from_file(path);
    eq([saved.get_width(), saved.get_height()], [256, 256]);
    ok(unlike(rgbaOf(saved.scale_simple(8, 8, GdkPixbuf.InterpType.HYPER)), small().rgba) < 0.04);
    eq(await findBigger(small(), [], path), 256, 'once found, kept');

    // An SVG one is kept at 512 px.
    write(`${root}/vector/icon.svg`, new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 2 2">' +
        '<rect width="1" height="1" fill="#f00"/><rect x="1" width="1" height="1" fill="#0f0"/>' +
        '<rect y="1" width="1" height="1" fill="#00f"/><rect x="1" y="1" width="1" height="1" fill="#ff0" fill-opacity="0.5"/></svg>'));
    write(`${root}/vector/xml.svg`, new TextEncoder().encode('<?xml version="1.0"?>\n<nope'));
    const svg = `${HOME}/.cache/icon-fix/window-icons/svg.png`;
    eq(await findBigger(small(), [`${root}/vector`], svg), 512);
    saved = GdkPixbuf.Pixbuf.new_from_file(svg);
    eq([saved.get_width(), saved.get_height()], [512, 512]);

    // Not when it is looked for elsewhere, or not far enough, or limited.
    const none = `${HOME}/.cache/icon-fix/window-icons/none.png`;
    eq(await findBigger(small(), [`${HOME}/bigger/deep`], none, {maxDepth: 3}), 0, 'too deep');
    eq(await findBigger(small(), [`${HOME}/bigger/deep`], none), 512, 'deep enough by default');
    GLib.unlink(none);
    eq(await findBigger(small(), [`${root}/objects/ab`, `${root}/icons`], none, {maxFiles: 1}), 64, 'the first file only');
    GLib.unlink(none);
    eq(await findBigger(small(), [`${root}/icons`], none, {maxBytes: 100}), 0, 'too big a file');
    eq(await findBigger(small(), [`${HOME}/nowhere`], none), 0);
    eq(await findBigger({width: 8, height: 4, rgba: rgbaOf(picture(8, 4))}, [root], none), 256, 'a wide one, the same shape');
    eq([GdkPixbuf.Pixbuf.get_file_info(none)[1], GdkPixbuf.Pixbuf.get_file_info(none)[2]], [512, 256]);
    GLib.unlink(none);

    // Given up.
    const cancellable = new Gio.Cancellable();
    cancellable.cancel();
    eq(await findBigger(small(), [root], none, {cancellable}), 0);
    const later = new Gio.Cancellable();
    const found = findBigger(small(), [root], none, {cancellable: later});
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        later.cancel();
        return GLib.SOURCE_REMOVE;
    });
    eq(await found, 0, 'while looking');

    // Where it can't be kept.
    eq(await findBigger(small(), [root], `${root}/tiny.png/below.png`), 0);
});
