// The icon a program gives its own window (lib/x11.js): what X11 programs
// with no .desktop file show in KDE's task bar, tkinter's iconphoto among
// them. Read by the extension for each X11 window (ctx.windowIcon).

export class WindowSource {
    constructor() {
        this.name = 'window';
        // The program's own, like its .exe's.
        this.kind = 'exe';
    }

    fallback(ctx) {
        return ctx.windowIcon ? {icon: ctx.windowIcon} : null;
    }
}
