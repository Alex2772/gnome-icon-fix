// Gio.DesktopAppInfo, which newer GLib moved to GioUnix.

import Gio from 'gi://Gio';

const GioUnix = await import('gi://GioUnix').then(module => module.default, () => Gio);

export const DesktopAppInfo = GioUnix.DesktopAppInfo;
