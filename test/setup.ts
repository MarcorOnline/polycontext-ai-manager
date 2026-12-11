import fs from 'node:fs'
import os from 'node:os'

// Su Windows TEMP può avere nomi corti 8.3 (C:\Users\RUNNER~1): le cartelle finte dei test
// devono avere la stessa forma dei percorsi reali che l'app ottiene da realpath.
process.env.TEMP = process.env.TMP = fs.realpathSync.native(os.tmpdir())
