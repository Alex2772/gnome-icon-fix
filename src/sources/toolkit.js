// The logo of the toolkit a program is made with, for a window that gives
// no icon of its own: a plain tkinter window (Tk sets none on X11, while on
// Windows it shows its feather). A library keeps its data in a folder
// named after it, next to it or under share/ (libtk8.6.so: tk8.6/), and a
// toolkit that has a logo keeps it there as images/logo*: the biggest
// one up to ICON_MAX is taken. Libraries come from the process's memory
// map (lib/process.js mappedLibraries()), so nothing here names a toolkit.

import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';

import {mappedLibraries} from '../lib/process.js';
import {listDir} from '../lib/util.js';

const LOGO = /^(?:logo|icon)[\w-]*\.(?:png|svg|gif|xpm)$/i;
// Big enough for the dock, without a poster-sized picture.
const ICON_MAX = 256;

// library path -> its logo, or null
const logos = new Map();

// The folders a library may keep its data in.
function dataDirs(library) {
    const dir = library.slice(0, library.lastIndexOf('/'));
    const name = library.slice(dir.length + 4).replace(/\.so(?:\.[\d.]+)?$/, '');
    const prefix = dir.replace(/\/lib(?:32|64|exec)?(?:\/[^/]+-linux-gnu)?$/, '');
    return [`${dir}/${name}`, `${prefix}/share/${name}`];
}

// The logo a library's data has, or null.
export function libraryLogo(library) {
    if (!logos.has(library)) {
        let best = null;
        for (const dir of dataDirs(library).map(d => `${d}/images`)) {
            for (const name of listDir(dir).filter(n => LOGO.test(n))) {
                const info = GdkPixbuf.Pixbuf.get_file_info(`${dir}/${name}`);
                const size = info[0] ? Math.max(info[1], info[2]) : 0;
                if (size > 0 && size <= ICON_MAX && (!best || size > best.size))
                    best = {path: `${dir}/${name}`, size};
            }
        }
        logos.set(library, best?.path ?? null);
    }
    return logos.get(library);
}

export function forgetLogos() {
    logos.clear();
}

export class ToolkitSource {
    constructor(procDir = '/proc') {
        this.name = 'toolkit';
        // What the program is made with: its own too.
        this.kind = 'exe';
        this._procDir = procDir;
    }

    fallback(ctx) {
        // Wine programs have their .exe's icon and Wine's own window icon.
        if (ctx.wine)
            return null;
        const icon = mappedLibraries(ctx.proc.pid, this._procDir).map(libraryLogo).find(Boolean);
        return icon ? {icon} : null;
    }
}
