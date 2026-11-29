// The icon theme, as docks and KDE use it: an icon named after the
// window's class or program (osu!'s window is classed "osu!", and
// /usr/share/icons/hicolor/*/apps/osu!.png is its icon), found in every
// folder the theme looks in, /usr/share/pixmaps too. For windows nothing
// else gave an icon.
//
// Not for a window that gives a good icon of its own, as KDE has it: a
// name is a guess, and the program's may be its runtime's (java runs
// Minecraft, whose window has the game's icon; a theme's "java" is Java's).
// A small one (Wine gives windows 32 px icons) would look blurred in the
// dock, so the theme's comes first then.

import {GOOD_SIZE} from '../lib/x11.js';

export class ThemeSource {
    constructor() {
        this.name = 'theme';
    }

    // Names to try in turn (extension.js _realize()).
    fallback(ctx) {
        if (ctx.windowIcon && ctx.windowIconSize >= GOOD_SIZE)
            return null;
        const names = [...new Set([ctx.wmClass, ctx.wmInstance, ...ctx.stems]
            .filter(Boolean).flatMap(n => [n, n.toLowerCase()]))];
        return names.length ? {iconName: names} : null;
    }
}
