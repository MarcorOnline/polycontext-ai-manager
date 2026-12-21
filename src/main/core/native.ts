import path from 'node:path'

export const DEFAULT_NATIVE = [
  'source:system', 'source:claude.ai',
  'marketplace:claude-plugins-official', 'marketplace:openai',
  'marketplace:openai-bundled', 'marketplace:openai-primary-runtime'
]

// Last matching rule wins. An explicit !key can override an origin or a glob.
export function nativeMatcher(home: string, rules = DEFAULT_NATIVE) {
  const clean = (s: string) => {
    const value = s.replaceAll('\\', '/')
    return process.platform === 'win32' ? value.toLowerCase() : value
  }
  const tests = rules.map(raw => {
    const value = !raw.startsWith('!')
    const rule = value ? raw : raw.slice(1)
    const glob = clean(rule).replace(/^~\//, () => clean(home) + '/')
    return { value, rule, glob }
  }).reverse()
  return (key: string, file: string, source?: string) => {
    const plugin = key.startsWith('skill:') && source?.startsWith('plugin:') ? source.slice(7) : ''
    const market = plugin.includes('@') ? plugin.slice(plugin.lastIndexOf('@') + 1) : ''
    for (const { value, rule, glob } of tests) {
      let matches: boolean
      if (rule.startsWith('source:')) matches = source === rule.slice(7)
      else if (rule.startsWith('marketplace:')) matches = !!market && market === rule.slice(12)
      else if (rule.startsWith('instructions:')) matches = clean(key) === clean(rule)
      else if (/^(skill|plugin|mcp):/.test(rule)) matches = key.toLowerCase() === rule.toLowerCase()
      else matches = path.posix.matchesGlob(clean(file), glob)
      if (matches) return value
    }
    return false
  }
}
