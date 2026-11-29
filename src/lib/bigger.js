// A bigger copy of a small window icon, found among the program's own
// files. Older programs give their window a 16 or 32 px icon only, which
// no scaling makes look right in the dock, while the same picture often
// ships with them much bigger: Minecraft 1.12 sets 32 px, and its assets
// (--assetsDir on its command line) hold minecraft.icns, up to 1024 px.
//
// Looked for in the program's own folders: the ones its files are in (its
// working folder, what its command line names, the files it has open),
// each taken up to the top folder that is still its own (Minecraft's open
// libraries/*.jar are in the launcher's folder, which holds assets/ too),
// among PNG and SVG files and
// the PNGs inside .icns files (found by their content: assets are often
// stored under hashes, with no extension); a picture counts when, scaled
// down to the window icon's size, it looks the same. Found copies are kept
// in ~/.cache/icon-fix/window-icons, named after the small icon, so each
// is looked for once.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {canonical, exists, home, isSpecificDir, isUnder} from './util.js';

Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');

// How much of a program's folders is looked through, at most.
const MAX_FILES = 20000;
const MAX_DEPTH = 8;
const MAX_BYTES = 16 << 20;
// How far a picture may be from the icon (0: the same, 1: opposite) and
// still be it: a copy drawn anew for its size differs by about 0.01, an
// unrelated picture by 0.1 or more.
const SAME = 0.04;
// The size a found copy is kept at, at most.
const KEEP = 512;

const PNG = [0x89, 0x50, 0x4e, 0x47];
const ICNS = [0x69, 0x63, 0x6e, 0x73];

const startsWith = (bytes, magic, at = 0) => magic.every((b, i) => bytes[at + i] === b);

// Folders that hold many programs' files: the XDG ones, home's hidden
// ones (~/.local), Flatpak's apps (~/.var/app).
function holdsMany(dir) {
    return [GLib.get_user_data_dir(), GLib.get_user_cache_dir(), GLib.get_user_config_dir(),
        GLib.get_user_state_dir(), home('.var', 'app')].includes(dir) ||
        (GLib.path_get_dirname(dir) === home() && GLib.path_get_basename(dir).startsWith('.'));
}

// The top folder above dir that is still the program's own: up while the
// one above is specific (isSpecificDir()) and doesn't hold many programs'.
function topOf(dir) {
    for (let parent = GLib.path_get_dirname(dir); isSpecificDir(parent) && !holdsMany(parent);
        parent = GLib.path_get_dirname(dir))
        dir = parent;
    return dir;
}

// A program's own folders (see above), outer ones only, each once. proc:
// {pid, argv, cwd} (lib/process.js readProcess()); procDir: where /proc is.
export function foldersOf(proc, procDir = '/proc') {
    // Its working folder, absolute paths on its command line (also as
    // --name=path, -Dname=path, and in a:b:c lists), its open files.
    const paths = [proc.cwd, ...proc.argv.flatMap(arg => (arg.match(/^(?:-[^=]*=)?(\/.*)$/)?.[1] ?? '').split(':'))];
    try {
        const fds = Gio.File.new_for_path(`${procDir}/${proc.pid}/fd`).enumerate_children('standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info; (info = fds.next_file(null));)
            paths.push(info.get_symlink_target());
        fds.close(null);
    } catch {}
    const dirs = [];
    for (const path of paths.map(canonical).filter(Boolean)) {
        const dir = GLib.file_test(path, GLib.FileTest.IS_DIR) ? path : GLib.path_get_dirname(path);
        // A program's own bin/ folder is in one of its own.
        if (exists(dir) && (isSpecificDir(dir) || isSpecificDir(GLib.path_get_dirname(dir))))
            dirs.push(topOf(dir));
    }
    const unique = [...new Set(dirs)];
    return unique.filter(dir => !unique.some(other => other !== dir && isUnder(dir, other)));
}

// How unlike two pictures of the same size are, from 0 to 1: their
// colors weighed by how opaque they are, and their opacity.
export function unlike(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i += 4) {
        for (let c = 0; c < 3; c++)
            sum += Math.abs(a[i + c] * a[i + 3] - b[i + c] * b[i + 3]) / 255;
        sum += Math.abs(a[i + 3] - b[i + 3]);
    }
    return sum / (a.length * 255);
}

// A pixbuf's pixels as RGBA bytes, row after row.
export function rgbaOf(pixbuf) {
    const pixbufA = pixbuf.get_has_alpha() ? pixbuf : pixbuf.add_alpha(false, 0, 0, 0);
    const width = pixbufA.get_width();
    const stride = pixbufA.get_rowstride();
    const pixels = pixbufA.get_pixels();
    const out = new Uint8Array(width * pixbufA.get_height() * 4);
    for (let y = 0; y < pixbufA.get_height(); y++)
        out.set(pixels.subarray(y * stride, y * stride + width * 4), y * width * 4);
    return out;
}

function fromBytes(bytes) {
    try {
        return GdkPixbuf.Pixbuf.new_from_stream(Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(bytes)), null);
    } catch {
        return null;
    }
}

// The pictures in a .icns file: [{width, height, bytes}] of its PNG ones.
export function icnsImages(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = [];
    for (let at = 8; at + 8 <= bytes.length;) {
        const length = view.getUint32(at + 4);
        if (length < 8 || at + length > bytes.length)
            break;
        if (startsWith(bytes, PNG, at + 8) && length >= 32) {
            out.push({width: view.getUint32(at + 24), height: view.getUint32(at + 28),
                bytes: bytes.subarray(at + 8, at + length)});
        }
        at += length;
    }
    return out;
}

// The pictures a file holds, from its first bytes (head) and, for .icns,
// all of it: [{size, shape, load(width, height) -> Pixbuf|null}]; size:
// its smaller side (Infinity for an SVG); shape: width / height.
async function imagesIn(file, head, cancellable) {
    const path = file.get_path();
    const atScale = (width, height) => {
        try {
            return GdkPixbuf.Pixbuf.new_from_file_at_scale(path, width, height, false);
        } catch {
            return null;
        }
    };
    if (startsWith(head, PNG) && head.length >= 24) {
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        return [sized(view.getUint32(16), view.getUint32(20), atScale)];
    }
    const text = new TextDecoder().decode(head);
    if (/<svg[\s>]/.test(text) || (/^\s*<\?xml/.test(text) && path.toLowerCase().endsWith('.svg'))) {
        const info = GdkPixbuf.Pixbuf.get_file_info(path);
        return Math.min(info[1], info[2]) > 0 ? [{size: Infinity, shape: info[1] / info[2], load: atScale}] : [];
    }
    if (startsWith(head, ICNS)) {
        const [bytes] = await file.load_contents_async(cancellable);
        return icnsImages(bytes).map(image => sized(image.width, image.height,
            (width, height) => fromBytes(image.bytes)?.scale_simple(width, height, GdkPixbuf.InterpType.HYPER) ?? null));
    }
    return [];
}

function sized(width, height, load) {
    return {size: Math.min(width, height), shape: width / height, load};
}

async function headOf(file, cancellable) {
    const stream = await file.read_async(GLib.PRIORITY_LOW, cancellable);
    try {
        return (await stream.read_bytes_async(256, GLib.PRIORITY_LOW, cancellable)).toArray();
    } finally {
        stream.close(null);
    }
}

// What a folder holds: [Gio.FileInfo], [] if it can't be read.
async function childrenOf(dir, cancellable) {
    const out = [];
    try {
        const children = await dir.enumerate_children_async('standard::name,standard::type,standard::size',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_LOW, cancellable);
        try {
            for (let infos; (infos = await children.next_files_async(100, GLib.PRIORITY_LOW, cancellable)).length;)
                out.push.apply(out, infos);
        } finally {
            children.close(null);
        }
    } catch {}
    return out;
}

// The regular files under the folders, as limits says: [Gio.File].
async function filesUnder(dirs, {cancellable, maxFiles, maxDepth, maxBytes}) {
    const files = [];
    // {dir, depth}: the folders to look through, in turn
    const queue = dirs.map(dir => ({dir: Gio.File.new_for_path(dir), depth: 0}));
    while (queue.length && files.length < maxFiles) {
        const {dir, depth} = queue.shift();
        for (const info of await childrenOf(dir, cancellable)) {
            const child = dir.get_child(info.get_name());
            if (info.get_file_type() === Gio.FileType.DIRECTORY && depth < maxDepth)
                queue.push({dir: child, depth: depth + 1});
            else if (info.get_file_type() === Gio.FileType.REGULAR && info.get_size() <= maxBytes)
                files.push(child);
        }
    }
    return files.slice(0, maxFiles);
}

// The biggest picture under the folders that is the icon ({width, height,
// rgba}) drawn bigger, saved as path (a PNG); its size (its smaller side,
// px, at most KEEP), or 0 if there's none. Never throws. options:
// cancellable, and how much to look through (maxFiles, maxDepth, maxBytes).
export async function findBigger(icon, dirs, path, options = {}) {
    const cancellable = options.cancellable ?? null;
    const limits = {cancellable, maxFiles: options.maxFiles ?? MAX_FILES,
        maxDepth: options.maxDepth ?? MAX_DEPTH, maxBytes: options.maxBytes ?? MAX_BYTES};
    if (exists(path)) {
        const info = GdkPixbuf.Pixbuf.get_file_info(path);
        return Math.min(info[1], info[2]);
    }
    let best = null;
    for (const file of await filesUnder(dirs, limits)) {
        let images = [];
        try {
            images = await imagesIn(file, await headOf(file, cancellable), cancellable);
        } catch {}
        for (const image of images) {
            // Bigger, the same shape, bigger than the best one so far.
            if (image.size <= Math.min(icon.width, icon.height) || (best && image.size <= best.size) ||
                Math.abs(image.shape * icon.height / icon.width - 1) > 0.01)
                continue;
            const small = image.load(icon.width, icon.height);
            if (small && unlike(rgbaOf(small), icon.rgba) <= SAME)
                best = image;
        }
    }
    if (!best)
        return 0;
    // Kept at most KEEP px (an SVG: that big), in the icon's shape.
    const scale = Math.min(best.size, KEEP) / Math.min(icon.width, icon.height);
    const width = Math.round(icon.width * scale);
    const height = Math.round(icon.height * scale);
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        best.load(width, height).savev(path, 'png', [], []);
    } catch {
        return 0;
    }
    return Math.min(width, height);
}
