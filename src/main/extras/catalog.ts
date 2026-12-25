import { tr } from '@shared/i18n'

/**
 * Strumenti da riga di comando e pacchetti Python che gli agenti cercano spesso e che PolyContext sa installare.
 * È un elenco chiuso di proposito: un nome letto nell'uscita di un comando è testo di terzi e non diventa mai un pacchetto
 * da scaricare. Gli id di winget sono stati verificati il 25/12/2026.
 */
export interface CatalogItem {
  /** "py:<pacchetto>" o "cmd:<strumento>": è anche ciò che resta nella cache dell'uso. */
  id: string
  name: string
  /** Moduli Python importati, o comandi. */
  finds: string[]
  /** Pacchetto pip. */
  pip?: string
  winget?: string
  brew?: string
  about: () => string
}

const py = (pip: string, finds: string[], about: () => string): CatalogItem => ({ id: `py:${pip}`, name: pip, finds, pip, about })
const cmd = (name: string, finds: string[], winget: string, brew: string, about: () => string): CatalogItem => ({ id: `cmd:${finds[0]}`, name, finds, winget, brew, about })

export const CATALOG: CatalogItem[] = [
  py('openpyxl', ['openpyxl'], () => tr('legge e scrive file Excel', 'reads and writes Excel files')),
  py('Pillow', ['PIL'], () => tr('apre, ritaglia e converte immagini', 'opens, crops and converts images')),
  py('pypdf', ['pypdf'], () => tr('legge, unisce e divide PDF', 'reads, merges and splits PDFs')),
  py('PyMuPDF', ['fitz', 'pymupdf'], () => tr('estrae testo e immagini dai PDF', 'extracts text and images from PDFs')),
  py('pdfplumber', ['pdfplumber'], () => tr('estrae tabelle dai PDF', 'extracts tables from PDFs')),
  py('pypdfium2', ['pypdfium2'], () => tr('trasforma le pagine dei PDF in immagini', 'renders PDF pages as images')),
  py('reportlab', ['reportlab'], () => tr('crea PDF', 'creates PDFs')),
  py('python-docx', ['docx'], () => tr('legge e scrive file Word', 'reads and writes Word files')),
  py('python-pptx', ['pptx'], () => tr('legge e scrive file PowerPoint', 'reads and writes PowerPoint files')),
  py('XlsxWriter', ['xlsxwriter'], () => tr('crea file Excel', 'creates Excel files')),
  py('PyYAML', ['yaml'], () => tr('legge e scrive YAML', 'reads and writes YAML')),
  py('defusedxml', ['defusedxml'], () => tr('legge XML in sicurezza', 'parses XML safely')),
  py('lxml', ['lxml'], () => tr('legge XML e HTML', 'parses XML and HTML')),
  py('beautifulsoup4', ['bs4'], () => tr('legge pagine HTML', 'parses HTML pages')),
  py('requests', ['requests'], () => tr('fa richieste HTTP', 'makes HTTP requests')),
  py('numpy', ['numpy'], () => tr('fa calcoli su matrici', 'array computing')),
  py('pandas', ['pandas'], () => tr('analizza tabelle e CSV', 'analyzes tables and CSVs')),
  py('matplotlib', ['matplotlib'], () => tr('disegna grafici', 'draws charts')),
  cmd('GitHub CLI', ['gh'], 'GitHub.cli', 'gh', () => tr('issue, pull request e release da terminale', 'issues, pull requests and releases from the terminal')),
  cmd('jq', ['jq'], 'jqlang.jq', 'jq', () => tr('interroga file JSON', 'queries JSON files')),
  cmd('yq', ['yq'], 'MikeFarah.yq', 'yq', () => tr('interroga file YAML', 'queries YAML files')),
  cmd('ripgrep', ['rg'], 'BurntSushi.ripgrep.MSVC', 'ripgrep', () => tr('cerca testo nei file, veloce', 'fast text search in files')),
  cmd('fd', ['fd'], 'sharkdp.fd', 'fd', () => tr('cerca file per nome, veloce', 'fast file search by name')),
  cmd('Pandoc', ['pandoc'], 'JohnMacFarlane.Pandoc', 'pandoc', () => tr('converte documenti fra formati', 'converts documents between formats')),
  cmd('uv', ['uv', 'uvx'], 'astral-sh.uv', 'uv', () => tr('gestisce Python e i suoi pacchetti', 'manages Python and its packages')),
  cmd('FFmpeg', ['ffmpeg', 'ffprobe'], 'Gyan.FFmpeg', 'ffmpeg', () => tr('converte audio e video', 'converts audio and video')),
  cmd('Tesseract', ['tesseract'], 'tesseract-ocr.tesseract', 'tesseract', () => tr('riconosce il testo nelle immagini', 'recognizes text in images')),
  cmd('Poppler', ['pdftotext', 'pdftoppm', 'pdfimages', 'pdfinfo'], 'oschwartz10612.Poppler', 'poppler', () => tr('estrae testo e pagine dai PDF', 'extracts text and pages from PDFs')),
  cmd('ImageMagick', ['magick'], 'ImageMagick.ImageMagick', 'imagemagick', () => tr('converte e modifica immagini', 'converts and edits images')),
  cmd('ExifTool', ['exiftool'], 'OliverBetz.ExifTool', 'exiftool', () => tr('legge i metadati di foto e file', 'reads photo and file metadata')),
  cmd('SQLite', ['sqlite3'], 'SQLite.SQLite', 'sqlite', () => tr('apre database SQLite', 'opens SQLite databases'))
]

const MODULES = new Map(CATALOG.filter((c) => c.pip).flatMap((c) => c.finds.map((f) => [f, c.id])))
const COMMANDS = new Map(CATALOG.filter((c) => !c.pip).flatMap((c) => c.finds.map((f) => [f, c.id])))

/** Solo le forme con cui Python e le shell dicono che manca qualcosa: il nome in una frase qualunque non conta. */
const PATTERNS: [RegExp, Map<string, string>][] = [
  [/^(?:ModuleNotFoundError|ImportError): No module named '?([\w.]+)/gm, MODULES],
  [/^(?:[a-z]:)?(?:[^\n:'"]*[\\/])?python[\d.]*(?:\.exe)?: No module named '?([\w.]+)/gim, MODULES],
  [/^(?:[^\s:][^\n:]{0,80}: )?(?:line \d+: )?([\w.-]+): command not found\r?$/gm, COMMANDS],
  [/^zsh:(?:\d+:)? command not found: ([\w.-]+)/gm, COMMANDS],
  // PowerShell: "jq : The term…", oppure la riga di dettaglio "     | The term…", anche con i colori.
  [/^(?:\x1b\[[\d;]*m|[ \t|]){0,40}(?:[\w.&-]{1,40} ?: ?)?(?:\x1b\[[\d;]*m){0,3}(?:The term|Termine) '([\w.-]+)' (?:is not recognized as (?:a|the) name of|non riconosciuto come nome di cmdlet)/gm, COMMANDS],
  [/^'([\w.-]+)' is not recognized as an internal or external command/gm, COMMANDS],
  [/^"([\w.-]+)" non \S+ riconosciuto come comando interno/gm, COMMANDS]
]

/** Testo che compare in tutte le forme sopra: serve a scartare in fretta le righe delle cronologie. */
export const MISSING_MARKS = ['No module named', 'command not found', 'is not recognized as', 'riconosciuto come']

/** Gli elementi del catalogo che l'uscita di un comando dà per mancanti. Restituisce solo id del catalogo, mai testo letto. */
export function missingIn(output: string): string[] {
  const found = new Set<string>()
  for (const [re, names] of PATTERNS)
    for (const m of output.matchAll(re)) {
      const name = names === MODULES ? m[1].split('.')[0] : m[1].replace(/\.exe$/i, '')
      const id = names.get(name)
      if (id) found.add(id)
    }
  return [...found]
}
