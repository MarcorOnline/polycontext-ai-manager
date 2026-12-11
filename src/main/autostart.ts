import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { tr } from '@shared/i18n'

export const AUTOSTART_ARG = '--autostart'

/** True se il processo è stato avviato dal login di sistema (non dall'utente). */
export function launchedAtLogin(): boolean {
  if (process.argv.includes(AUTOSTART_ARG)) return true
  // macOS: i login item non ricevono argomenti.
  return process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true
}

const linuxDesktopFile = () => path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'autostart', 'polycontext.desktop')

/**
 * Registra o rimuove l'avvio automatico. In sviluppo non registra nulla
 * (si avvierebbe electron.exe nudo, senza l'app).
 */
export async function applyAutostart(enabled: boolean): Promise<{ applied: boolean; reason?: string }> {
  if (!app.isPackaged) return { applied: false, reason: tr('non applicato in modalità sviluppo', 'not applied in development mode') }
  if (process.platform === 'linux') {
    const file = linuxDesktopFile()
    if (enabled) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      const exe = process.env.APPIMAGE ?? process.execPath
      await fs.writeFile(file, `[Desktop Entry]\nType=Application\nName=PolyContext\nExec="${exe}" ${AUTOSTART_ARG}\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n`)
    } else {
      await fs.rm(file, { force: true })
    }
    return { applied: true }
  }
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: [AUTOSTART_ARG] })
  return { applied: true }
}
