import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * Default deny-list for files that commonly contain credentials. These rules
 * are evaluated on relative paths before any file content is read. Negations
 * in .dshignore cannot override this list; set includeSensitive=true to opt in.
 */
export const DEFAULT_SENSITIVE_PATTERNS = Object.freeze([
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.ppk',
  '*.kdbx',
  'id_rsa*',
  'id_dsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '.ssh/**',
  '.aws/**',
  '.gnupg/**',
  '.kube/**',
  '.docker/config.json',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'credentials.json',
  'credentials.yml',
  'credentials.yaml',
  'secrets.json',
  'secrets.yml',
  'secrets.yaml',
  '*.secret',
  '*.secrets',
])

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

/** Convert a gitignore-style glob into an anchored regular expression body. */
function globSource(pattern) {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i + 1) {
        let body = pattern.slice(i + 1, end)
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body.replace(/\\/g, '\\\\')}]`
        i = end
      } else {
        out += '\\['
      }
    } else {
      out += escapeRegex(ch)
    }
  }
  return out
}

/**
 * Parse and compile one gitignore-style pattern. The compiled matcher is
 * cached on the rule object; rules are plain JSON for snapshot persistence.
 */
function compileRule(rule) {
  if (rule.__regex) return rule.__regex
  const dirOnly = rule.pattern.endsWith('/')
  let body = dirOnly ? rule.pattern.replace(/\/+$/, '') : rule.pattern
  const anchored = body.startsWith('/')
  if (anchored) body = body.slice(1)
  const hasSlash = body.includes('/')
  const source = globSource(body)
  let regex
  if (anchored || hasSlash) {
    regex = new RegExp(`^${source}$`)
  } else {
    regex = new RegExp(`(?:^|/)${source}$`)
  }
  const compiled = { regex, dirOnly: dirOnly || rule.dirOnly === true, negated: rule.negated === true }
  Object.defineProperty(rule, '__regex', { value: compiled, enumerable: false, configurable: true })
  return compiled
}

function normalizeRules(patterns, source) {
  const rules = []
  for (const raw of patterns) {
    const text = String(raw ?? '').trim()
    if (!text || text.startsWith('#')) continue
    let pattern = text.replace(/\\/g, '/')
    let negated = false
    if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    }
    if (!pattern) continue
    rules.push({ pattern, negated, source, dirOnly: false })
  }
  return rules
}

export function parseIgnoreText(text, source = 'dshignore') {
  const rules = []
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let pattern = line.replace(/\\/g, '/')
    let negated = false
    if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    }
    if (!pattern) continue
    rules.push({ pattern, negated, source, dirOnly: false })
  }
  return rules
}

/**
 * Read exclusion configuration for a set of roots. The returned object is a
 * plain JSON-serializable spec so it can be frozen into a plan and reused at
 * restore time even if .dshignore or config changes later.
 */
export async function createExclusionSpec({ roots = [], excludeGlobs = [], includeSensitive = false } = {}) {
  const ignoreFiles = []
  for (const root of [...new Set(roots.map((item) => path.resolve(item)))].sort()) {
    const file = path.join(root, '.dshignore')
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile()) continue
      if (stat.size > 1024 * 1024) {
        const error = new Error(`context-rewind: .dshignore is larger than 1 MiB: ${file}`)
        error.code = 'DSHIGNORE_TOO_LARGE'
        throw error
      }
      const text = await fs.readFile(file, 'utf8')
      ignoreFiles.push({ root, rules: parseIgnoreText(text, '.dshignore') })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw error
    }
  }
  return {
    version: 1,
    includeSensitive: includeSensitive === true,
    sensitivePatterns: [...DEFAULT_SENSITIVE_PATTERNS],
    excludeGlobs: excludeGlobs.map((item) => String(item)).filter(Boolean),
    ignoreFiles,
    configRules: normalizeRules(excludeGlobs, 'config'),
  }
}

/** Compile a frozen spec into a per-path matcher. */
export function compileExclusionSpec(spec) {
  const configRules = (spec?.configRules?.length ? spec.configRules : normalizeRules(spec?.excludeGlobs ?? [], 'config'))
  const ignoreByRoot = new Map()
  for (const file of spec?.ignoreFiles ?? []) {
    const key = path.resolve(String(file.root))
    ignoreByRoot.set(key, (file.rules ?? []).map((rule) => ({ ...rule })))
  }
  const sensitivePatterns = spec?.sensitivePatterns?.length ? spec.sensitivePatterns : DEFAULT_SENSITIVE_PATTERNS
  const sensitiveRules = sensitivePatterns.map((pattern) => ({ pattern, negated: false, source: 'sensitive', dirOnly: false }))
  const includeSensitive = spec?.includeSensitive === true

  function matchRules(rules, rel, isDir) {
    let decision = null
    for (const rule of rules) {
      const compiled = compileRule(rule)
      if (compiled.dirOnly && !isDir) continue
      if (compiled.regex.test(rel)) {
        decision = compiled.negated ? 'allow' : 'exclude'
      }
    }
    return decision
  }

  function sensitiveMatch(rel, isDir) {
    const base = rel.split('/').pop() ?? rel
    if (SAFE_ENV_TEMPLATES.has(base) || (rel.startsWith('**/') && SAFE_ENV_TEMPLATES.has(rel.split('/').pop()))) return false
    for (const rule of sensitiveRules) {
      const compiled = compileRule(rule)
      if (compiled.dirOnly && !isDir) continue
      if (compiled.regex.test(rel)) return true
    }
    return false
  }

  function evaluate(root, rel, isDir) {
    const rootKey = path.resolve(String(root))
    if (!includeSensitive && sensitiveMatch(rel, isDir)) return 'sensitive'
    const configDecision = matchRules(configRules, rel, isDir)
    if (configDecision === 'exclude') return 'config-exclude'
    const rules = ignoreByRoot.get(rootKey) ?? []
    const ignoreDecision = matchRules(rules, rel, isDir)
    if (ignoreDecision === 'exclude') return '.dshignore'
    if (ignoreDecision === 'allow') return null
    return null
  }

  /**
   * Check a path, including whether an ancestor directory was excluded. This
   * mirrors traversal pruning when filtering an older stored tree.
   */
  function isExcluded(root, rel, isDir = false) {
    const normalized = String(rel).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!normalized) return null
    const parts = normalized.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const ancestor = parts.slice(0, index).join('/')
      const reason = evaluate(root, ancestor, true)
      if (reason) return reason
    }
    return evaluate(root, normalized, isDir)
  }

  return {
    spec,
    isExcluded,
    evaluate,
    rulesSummary: {
      includeSensitive,
      sensitivePatterns: sensitiveRules.length,
      configRules: configRules.length,
      ignoreRoots: ignoreByRoot.size,
    },
  }
}

/**
 * Remove entries that match exclusion rules from an older snapshot tree. The
 * original snapshot remains untouched; callers use the returned effective
 * workspace for diff preview, restore planning and digest verification.
 */
export function filterWorkspaceByExclusions(workspace, spec) {
  const compiled = spec?.isExcluded ? spec : compileExclusionSpec(spec)
  const excluded = []
  const roots = []
  const stats = { files: 0, dirs: 0, symlinks: 0, special: 0, skipped: 0 }
  let archivedBytes = 0
  let totalBytes = 0
  for (const root of workspace?.roots ?? []) {
    if (!root?.exists) {
      roots.push({ ...root })
      continue
    }
    const kept = []
    const excludedDirs = new Set()
    for (const entry of root.entries ?? []) {
      const parts = entry.path.split('/')
      let ancestorExcluded = false
      for (let index = 1; index < parts.length; index += 1) {
        if (excludedDirs.has(parts.slice(0, index).join('/'))) {
          ancestorExcluded = true
          break
        }
      }
      const reason = ancestorExcluded ? 'excluded-parent' : compiled.isExcluded(root.path, entry.path, entry.type === 'dir')
      if (reason) {
        if (entry.type === 'dir') excludedDirs.add(entry.path)
        excluded.push({ root: root.path, path: entry.path, reason })
        continue
      }
      kept.push(entry)
      if (entry.type === 'dir') stats.dirs += 1
      else if (entry.type === 'symlink') stats.symlinks += 1
      else if (entry.type === 'special') {
        stats.special += 1
        stats.skipped += 1
      } else if (entry.type === 'file') {
        stats.files += 1
        if (entry.skipped) stats.skipped += 1
        else {
          archivedBytes += Number(entry.size ?? 0)
          totalBytes += Number(entry.size ?? 0)
        }
      }
    }
    roots.push({ ...root, entries: kept })
  }
  const filtered = {
    ...workspace,
    roots,
    gaps: (workspace?.gaps ?? []).filter((gap) => !excluded.some((item) => item.root === gap.root && item.path === gap.path)),
    coverage: {
      ...(workspace?.coverage ?? {}),
      excludedPaths: [...(workspace?.coverage?.excludedPaths ?? []), ...excluded],
    },
    stats: { ...stats, archivedBytes, totalBytes: (workspace?.stats?.totalBytes ?? totalBytes) },
  }
  return { workspace: filtered, excluded }
}

/** Deterministic digest of a spec, useful for diagnostics and plan metadata. */
export function exclusionSpecSummary(spec) {
  const compiled = compileExclusionSpec(spec)
  return compiled.rulesSummary
}
