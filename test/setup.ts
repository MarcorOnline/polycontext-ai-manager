import fs from 'node:fs'
import os from 'node:os'

// Su Windows TEMP può avere nomi corti 8.3 (C:\Users\RUNNER~1): le cartelle finte dei test
// devono avere la stessa forma dei percorsi reali che l'app ottiene da realpath.
// Su macOS os.tmpdir() legge TMPDIR (/var/folders/…, dove /var è un link a /private/var).
process.env.TEMP = process.env.TMP = process.env.TMPDIR = fs.realpathSync.native(os.tmpdir())
