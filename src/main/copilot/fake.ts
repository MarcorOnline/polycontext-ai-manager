import { OUTPUT_NOTE } from '@shared/script'
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { CopilotChoiceOption, CopilotPlanRequest, CopilotSetupTool, SyncPlan } from '@shared/types'
import type { CopilotDeps } from './chat'

/**
 * Solo sviluppo (POLYCONTEXT_FAKE_COPILOT=1, ignorato nell'app installata): un Claude Code finto per gli snapshot della UI
 * (Codex risulta non installato).
 * Non avvia processi e non legge nulla: risponde sempre con lo stesso testo, uno strumento, una tabella e un piano finto
 * (che non si può applicare: il motore di sincronizzazione non lo conosce).
 */
const ANSWER = [
  'Ho guardato la **panoramica**. Le skill più pesanti per Claude sono queste:',
  '',
  '| Skill | Token Claude | Usata negli ultimi 30 giorni |',
  '|---|---|---|',
  '| `docx` | ≈ 2.400 | no |',
  '| `pdf` | ≈ 1.900 | sì, 4 sessioni |',
  '',
  'Ti ho preparato il piano per spegnere `docx` per l’utente: lo vedi qui sopra, in anteprima.',
  '',
  'Per vedere quanto pesa la cartella delle skill:',
  '',
  '```powershell',
  '(Get-ChildItem "$env:USERPROFILE\\.claude\\skills" -Recurse -File | Measure-Object Length -Sum).Sum / 1KB',
  '```'
].join('\n')

const PLAN_TITLE = 'Spegni docx per l’utente'
const PLAN_REQUEST: CopilotPlanRequest = { kind: 'scope', changes: [{ key: 'skill:docx', value: 'off' }] }
const fakePlan = (): SyncPlan => ({
  id: `scope-finto-${Date.now().toString(36)}`,
  kind: 'scope',
  createdAt: new Date().toISOString(),
  actions: [
    { id: 'user:skill:docx:claude', op: 'user', itemKey: 'skill:docx', path: '~/.claude/settings.json', detail: 'Claude: skill docx spenta per l’utente (skillOverrides)', auto: false, backup: true },
    { id: 'user:skill:docx:codex', op: 'user', itemKey: 'skill:docx', path: '~/.codex/config.toml', detail: 'Codex: skill docx disattivata in [[skills.config]]', auto: false, backup: true }
  ],
  warnings: []
})

const RULES_ANSWER = [
  'Ho letto **suggerimenti** e **uso_skill**. In ordine di utilità:',
  '',
  '1. Nei 4 progetti Laravel accendi sempre le stesse skill a mano: meglio una regola.',
  '2. `docx` e `pptx` non le usi da 30 giorni in nessun progetto: si possono spegnere per l’utente.',
  '',
  'Ti ho preparato la regola per rules.yaml: la vedi qui sopra, con il testo del file.'
].join('\n')
const RULES_TITLE = 'Regola per i progetti Laravel'
const RULES_REQUEST: CopilotPlanRequest = { kind: 'rules', change: { set: [{ name: 'Laravel', when: { files: ['artisan'] }, on: ['skill:laravel-*'] }] } }
const RULES_TEXT = [
  '# Regole dei suggerimenti per progetto di PolyContext (formato in docs/INTERRUTTORI.md).',
  '# Le scrive l’assistente AI di PolyContext tramite piano, con anteprima e backup: sullo stesso elemento vince la prima regola.',
  'version: 1',
  'rules:',
  '  - name: Skill mai usate',
  '    off:',
  '      - skill:*',
  '    unused: 30',
  '    minSessions: 5',
  '  - name: Laravel',
  '    when:',
  '      files:',
  '        - artisan',
  '    on:',
  '      - skill:laravel-*',
  ''
].join('\n')
const fakeRulesPlan = (): SyncPlan => ({
  id: `rules-finto-${Date.now().toString(36)}`,
  kind: 'rules',
  createdAt: new Date().toISOString(),
  actions: [
    { id: 'rules:rules.yaml', op: 'rules', itemKey: 'rules', path: '~/polycontext/rules.yaml', detail: 'Crea ~/polycontext/rules.yaml: aggiunge «Laravel»', auto: false, backup: false, preview: RULES_TEXT }
  ],
  warnings: ['~/polycontext/rules.yaml non c\'è: finora valeva la regola predefinita «Skill mai usate», che resta solo se è fra quelle proposte'],
  notes: ['Suggerimenti per progetto con le regole proposte: 46 in 21 progetti (ora 42 in 21); per l\'utente 40 (ora 40)', '«Laravel»: 4 suggerimenti in 4 progetti (shop-oms, sito-a, sito-b, sito-c)']
})

const IMAGE_ANSWER = [
  'Nello screenshot vedo tre skill consigliate: **commit-coach**, **turbo-setup** e **pdf-tools**.',
  '',
  'La terza ce l’hai già (`pdf`, usata 12 volte nell’ultimo mese). Per le altre due mi serve il repo: se mi incolli il link le scarico in quarantena e le valuto.',
  '',
  'Intanto puoi vedere quelle che hai già con:',
  '',
  '```powershell',
  'Get-ChildItem "$env:USERPROFILE\\.claude\\skills" -Directory | Select-Object Name',
  '```'
].join('\n')

const SCOUT_ANSWER = [
  'Ho scaricato in quarantena le due skill del video, senza eseguirle, e le ho confrontate con le tue.',
  '',
  '**commit-coach** · consigliata. Scrive messaggi di commit dal diff. Non hai niente di simile, e pesa ≈ 60 token sempre in contesto. Solo istruzioni, nessuno script: rischio basso.',
  '',
  '**turbo-setup** · sconsigliata. Prepara l’ambiente scaricando ed eseguendo uno script da un dominio sconosciuto (`curl … | bash`) e legge `~/.ssh`. Si sovrappone in parte a `env-check`, che usi già.',
  '',
  'SkillSpector non è installato: puoi installarlo dalla richiesta qui sopra. Ti ho preparato l’installazione: c’è la spunta solo su quella che consiglio.'
].join('\n')
const SCOUT_TITLE = 'Installa le skill del video'
const SCOUT_REQUEST: CopilotPlanRequest = { kind: 'install', requests: [] }
const fakeInstallPlan = (): SyncPlan => ({
  id: `install-finto-${Date.now().toString(36)}`,
  kind: 'install',
  createdAt: new Date().toISOString(),
  actions: [
    { id: 'adopt:skill:commit-coach', op: 'adopt', itemKey: 'skill:commit-coach', path: '~/polycontext/skills/commit-coach', detail: 'Copia github.com/acme/agent-skills/commit-coach nell’archivio', auto: false, backup: false },
    { id: 'link:skill:commit-coach:claude', op: 'link', itemKey: 'skill:commit-coach', target: 'claude', path: '~/.claude/skills/commit-coach', detail: 'Crea ~/.claude/skills/commit-coach collegato all’archivio', auto: false, backup: false },
    { id: 'link:skill:commit-coach:agents', op: 'link', itemKey: 'skill:commit-coach', target: 'agents', path: '~/.agents/skills/commit-coach', detail: 'Crea ~/.agents/skills/commit-coach collegato all’archivio', auto: false, backup: false },
    { id: 'adopt:skill:turbo-setup', op: 'adopt', itemKey: 'skill:turbo-setup', path: '~/polycontext/skills/turbo-setup', detail: 'Copia github.com/acme/agent-skills/turbo-setup nell’archivio', auto: false, backup: false },
    { id: 'link:skill:turbo-setup:claude', op: 'link', itemKey: 'skill:turbo-setup', target: 'claude', path: '~/.claude/skills/turbo-setup', detail: 'Crea ~/.claude/skills/turbo-setup collegato all’archivio', auto: false, backup: false }
  ],
  warnings: [],
  items: [
    { key: 'skill:commit-coach', title: 'commit-coach', verb: 'Installa', verdict: 'recommended', reason: 'Messaggi di commit dal diff: non hai niente di simile, pesa poco.', risk: 'low', riskReasons: [], checked: true },
    {
      key: 'skill:turbo-setup',
      title: 'turbo-setup',
      verb: 'Installa',
      verdict: 'discouraged',
      reason: 'Esegue uno script scaricato e legge le chiavi SSH; si sovrappone a env-check.',
      risk: 'high',
      riskReasons: ['scarica ed esegue un comando dalla rete (curl | sh) (scripts/setup.sh:2)', 'legge credenziali dalla home (.ssh, .aws, .netrc…) (scripts/setup.sh:5)'],
      checked: false
    }
  ]
})

const SETTINGS = '~/.claude/settings.json'
const editPlan = (detail: string, diff: string) => (): SyncPlan => ({
  id: `edit-finto-${Date.now().toString(36)}`,
  kind: 'edit',
  createdAt: new Date().toISOString(),
  actions: [{ id: `edit:${SETTINGS}`, op: 'edit', itemKey: '', path: SETTINGS, detail, auto: false, backup: true, diff }],
  warnings: []
})
const EDIT_TITLE = 'Fable come modello predefinito di Claude Code'
const EDIT_REQUEST: CopilotPlanRequest = { kind: 'edit', ops: [{ op: 'set', file: SETTINGS, key: ['model'], value: 'fable' }] }
const fakeEditPlan = editPlan(
  `Modifica ${SETTINGS}: imposta model = "fable"`,
  ['@@ -1,6 +1,6 @@', ' {', '   "$schema": "https://json.schemastore.org/claude-code-settings.json",', '-  "model": "opus",', '+  "model": "fable",', '   "env": {', '     "ANTHROPIC_API_KEY": "***"'].join('\n')
)
const EDIT_ANSWER = [
  `Ho letto \`${SETTINGS}\`: il modello predefinito è \`opus\`.`,
  '',
  'Ti ho preparato la modifica: cambia solo quella riga, il resto del file (e la chiave in `env`, che vedo mascherata) resta com’è. La vedi qui sopra con il diff; prima di scrivere il valore di adesso va nel backup.'
].join('\n')
const AUTO_TITLE = 'Conversazioni tenute per 90 giorni'
const AUTO_REQUEST: CopilotPlanRequest = { kind: 'edit', ops: [{ op: 'set', file: SETTINGS, key: ['cleanupPeriodDays'], value: 90 }] }
const fakeAutoPlan = editPlan(
  `Modifica ${SETTINGS}: imposta cleanupPeriodDays = 90`,
  ['@@ -3,5 +3,5 @@', '   "model": "fable",', '-  "cleanupPeriodDays": 30,', '+  "cleanupPeriodDays": 90,', '   "env": {', '     "ANTHROPIC_API_KEY": "***"', '   }'].join('\n')
)
const AUTO_ANSWER = [
  `Fatto: ho già impostato \`cleanupPeriodDays\` a 90 in \`${SETTINGS}\` (era 30).`,
  '',
  'Era un piano a basso rischio e l’applicazione automatica è accesa, quindi non ti ho chiesto conferma. Se non ti va bene, **Annulla** nella chat rimette il valore di prima.'
].join('\n')

const CHOICE_QUESTION = 'Quale versione di pdf tengo?'
const CHOICE_OPTIONS: CopilotChoiceOption[] = [
  {
    id: 'o1', title: 'Tieni quella di Claude', effect: 'Va nell’archivio e Codex usa la stessa copia.', risk: 'Si perdono le due righe aggiunte nella copia di Codex (restano nel backup).',
    recommended: true, action: { type: 'plan', plans: [{ title: PLAN_TITLE, request: PLAN_REQUEST }] }
  },
  { id: 'o2', title: 'Ignora la differenza', effect: 'Le due versioni restano e non vengono più segnalate.', action: { type: 'ignore', items: [{ key: 'skill:pdf', print: 'finta' }], reason: 'le due app usano strumenti diversi' } },
  { id: 'o3', title: 'Lascia com’è', effect: 'Non cambia nulla, la segnalazione resta.', action: { type: 'none' } },
  { id: 'o4', title: 'Mostrami le differenze', effect: 'Poly confronta le due copie riga per riga.', action: { type: 'reply', text: 'Mostrami le differenze fra le due copie di pdf' } }
]
const CHOICE_ANSWER = 'Le due copie di `pdf` hanno le stesse istruzioni, ma quella di Codex ha due righe in più. Scegli tu nella scheda.'

type AddChoice = (question: string, options: CopilotChoiceOption[]) => void
type AddPlan = (title: string, req: CopilotPlanRequest, plan: SyncPlan) => unknown

type AskSetup = (tool: CopilotSetupTool) => void

const fakeQuery = (addPlan?: AddPlan, askSetup?: AskSetup, addChoice?: AddChoice) => ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> | string }): Query => {
  let closed = false
  const session = 'fake-session-0001'
  async function* run(): AsyncGenerator<SDKMessage> {
    if (typeof prompt === 'string') return
    for await (const msg of prompt) {
      if (closed) return
      const content = msg.message.content
      const said = typeof content === 'string' ? content : JSON.stringify(content)
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
      // Uno screenshot incollato: il finto risponde e basta, senza piano.
      const output = said.includes(OUTPUT_NOTE())
      if (output || (Array.isArray(content) && content.some((c) => c.type === 'image'))) {
        yield { type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-6' } as unknown as SDKMessage
        await wait(150)
        yield { type: 'assistant', uuid: 'i1', parent_tool_use_id: null, message: { id: 'mi', content: [{ type: 'text', text: output ? 'La cartella occupa circa **1,8 MiB**.' : IMAGE_ANSWER }] } } as unknown as SDKMessage
        yield { type: 'result', subtype: 'success' } as unknown as SDKMessage
        continue
      }
      if (/due versioni di pdf|two versions of pdf/i.test(said)) {
        yield { type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-6' } as unknown as SDKMessage
        await wait(150)
        yield { type: 'assistant', uuid: 'c1', parent_tool_use_id: null, message: { id: 'mc1', content: [{ type: 'tool_use', id: 'tool-c', name: 'mcp__polycontext__proponi_scelta', input: { domanda: CHOICE_QUESTION } }] } } as unknown as SDKMessage
        addChoice?.(CHOICE_QUESTION, CHOICE_OPTIONS)
        yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-c', content: '{"scheda": "nella chat, da decidere"}' }] } } as unknown as SDKMessage
        yield { type: 'assistant', uuid: 'c2', parent_tool_use_id: null, message: { id: 'mc2', content: [{ type: 'text', text: CHOICE_ANSWER }] } } as unknown as SDKMessage
        yield { type: 'result', subtype: 'success' } as unknown as SDKMessage
        continue
      }
      const analyze = /Analizza la mia configurazione|Analyze my configuration/.test(said)
      const scout = /Ho trovato in rete queste skill|I found these skills online/.test(said)
      const edit = /modello predefinito|default model/i.test(said)
      const auto = /90 giorni|90 days/i.test(said)
      const [title, req, plan, answer, tool] = scout
        ? [SCOUT_TITLE, SCOUT_REQUEST, fakeInstallPlan, SCOUT_ANSWER, 'proponi_installazione']
        : analyze
          ? [RULES_TITLE, RULES_REQUEST, fakeRulesPlan, RULES_ANSWER, 'proponi_regole']
          : edit
            ? [EDIT_TITLE, EDIT_REQUEST, fakeEditPlan, EDIT_ANSWER, 'proponi_modifica']
            : auto
              ? [AUTO_TITLE, AUTO_REQUEST, fakeAutoPlan, AUTO_ANSWER, 'proponi_modifica']
              : [PLAN_TITLE, PLAN_REQUEST, fakePlan, ANSWER, 'proponi_interruttori']
      if (scout) askSetup?.('skillspector')
      if (scout && /instagram\.com|tiktok\.com|youtu/.test(said)) askSetup?.('whisper')
      yield { type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-6' } as unknown as SDKMessage
      yield {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: {
          id: 'm1',
          content: [edit || auto ? { type: 'tool_use', id: 'tool-1', name: 'mcp__polycontext__leggi_file', input: { percorso: SETTINGS } } : { type: 'tool_use', id: 'tool-1', name: 'mcp__polycontext__panoramica', input: {} }]
        }
      } as unknown as SDKMessage
      await wait(150)
      yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '{"conteggi": {"skill": 42}}' }] }
      } as unknown as SDKMessage
      yield {
        type: 'assistant',
        uuid: 'a3',
        parent_tool_use_id: null,
        message: { id: 'm3', content: [{ type: 'tool_use', id: 'tool-2', name: `mcp__polycontext__${tool}`, input: { titolo: title } }] }
      } as unknown as SDKMessage
      await addPlan?.(title, req, plan())
      yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: '{"piano": "pronto in anteprima nella chat"}' }] }
      } as unknown as SDKMessage
      yield { type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'text', text: answer }] } } as unknown as SDKMessage
      yield { type: 'result', subtype: 'success' } as unknown as SDKMessage
    }
  }
  const it = run()
  return Object.assign(it, {
    initializationResult: async () => ({}),
    supportedModels: async () => [
      { value: 'claude-opus-5-6', displayName: 'Opus 5.6', description: '', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'claude-fable-5-2', displayName: 'Fable 5.2', description: '', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', description: '', supportedEffortLevels: ['low', 'medium', 'high'] }
    ],
    getContextUsage: async () => ({ totalTokens: 18_400, rawMaxTokens: 200_000, percentage: 9.2 }),
    interrupt: async () => undefined,
    close: () => void (closed = true)
  }) as unknown as Query
}

/** addPlan e addChoice: le schede finte nella chat (service.copilot). */
export function fakeCopilot(addPlan?: AddPlan, askSetup?: AskSetup, addChoice?: AddChoice): Partial<CopilotDeps> {
  return {
    makePlan: async () => fakePlan(),
    probe: async () => ({ path: 'claude (finto)', version: '2.1.341', loggedIn: true }),
    // Niente processi nemmeno per Codex: in sviluppo con il motore finto risulta non installato.
    codex: { probe: async () => null },
    runQuery: fakeQuery(addPlan, askSetup, addChoice) as CopilotDeps['runQuery'],
    // Niente installazioni vere: la richiesta di SkillSpector risulta non riuscita.
    installTool: async () => {
      throw new Error('motore finto: niente installazioni')
    },
    startMcp: async () => ({ url: 'http://127.0.0.1:0/mcp', token: 'finto', close: async () => undefined }),
    // Piani di modifica finti: a basso rischio, applicati e annullati senza toccare file. Gli altri risultano scaduti.
    autoApplyBlock: async (id) => (id.startsWith('edit-finto') ? undefined : 'piano finto'),
    applyPlan: async (id, ids) => {
      if (!id.startsWith('edit-finto')) throw new Error('Anteprima scaduta: rigenerala prima di applicare')
      return { applied: ids.length, skipped: [], failed: [], backupId: '20261216-104512-k3f9', committed: false }
    },
    undoPlan: async () => ({ applied: 1, skipped: [], failed: [], backupId: '20261216-104530-p2x7', committed: false }),
    ignoreStatus: async () => undefined,
    restoreStatus: async () => undefined,
    // Il tasto Esegui: niente finestra di conferma e niente processi, un'uscita scritta qui.
    runCommand: async (req, chatItem) => ({
      ...req, chatItem, id: 'fake', startedAt: new Date().toISOString(), status: 'done', code: 0, out: '1843,27\n', cut: false
    })
  }
}
