/**
 * dsh-context-rewind — client half.
 *
 * Shows a small composer card after a rewind branch has been created and
 * switches the workspace to that branch. The browser only receives session and
 * plan identifiers; the host creates every branch and performs every restore.
 */
window.__ModuleLoader__.load({
  id: 'dsh-context-rewind',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React
    const h = React.createElement
    const POLL_MS = 1500
    const AUTO_SWITCH_DELAY_MS = 3000
    const REQUEST_TIMEOUT_MS = 5000
    const HANDLED_PREFIX = 'dsh-context-rewind:handled:'
    const NAMESPACE = 'context-rewind'
    const MESSAGES = {
      zh: {
        title: '回溯分支已就绪',
        switching: '正在切换到分支…',
        autoReply: '当前回复结束后将自动切换',
        autoLoad: '会话加载完成后将自动切换',
        autoSoon: '即将自动切换到分支…',
        sourceError: '源会话加载失败，仍可手动切换分支',
        branch: '分支 {id}',
        openBranch: '切换分支',
        switchingButton: '切换中…',
        switchFailed: '切换失败，请重试',
        later: '暂不切换',
        laterTitle: '关闭提示并停止自动切换；分支仍然保留',
        pollFailed: '暂时无法检查分支切换，正在重试…',
      },
      en: {
        title: 'Rewind branch is ready',
        switching: 'Switching to the branch…',
        autoReply: 'Switches automatically when this reply finishes',
        autoLoad: 'Switches automatically once this session is open',
        autoSoon: 'Switching to the branch shortly…',
        sourceError: 'This session failed to load; you can still open the branch manually',
        branch: 'Branch {id}',
        openBranch: 'Open branch',
        switchingButton: 'Switching…',
        switchFailed: 'Switch failed. Try again.',
        later: 'Not now',
        laterTitle: 'Closes this notice and stops automatic switching; the branch remains available',
        pollFailed: 'Could not check for a branch switch. Retrying…',
      },
    }

    function handledKey(sessionId) {
      return `${HANDLED_PREFIX}${sessionId}`
    }

    function readHandled(sessionId) {
      try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(handledKey(sessionId))
        if (!raw) return null
        const value = JSON.parse(raw)
        return value && typeof value.id === 'string' ? value : null
      } catch {
        return null
      }
    }

    function rememberHandled(sessionId, id, action) {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(handledKey(sessionId), JSON.stringify({ id, action, at: Date.now() }))
        }
      } catch {
        // Private browsing or a full quota only loses the local guard; the server ack still runs.
      }
    }

    function forgetHandled(sessionId) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(handledKey(sessionId))
      } catch {
        // Storage may be unavailable; dismissing still works for this mount.
      }
    }

    function requestSignal() {
      return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        : undefined
    }

    /** Query or acknowledge the pending handoff for this source session. */
    async function call(path, body) {
      const response = await fetch(new URL(path, document.baseURI), body === undefined
        ? { method: 'GET', cache: 'no-store', signal: requestSignal() }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            keepalive: true,
            signal: requestSignal(),
          })
      const text = await response.text()
      let payload
      try { payload = JSON.parse(text) } catch { payload = null }
      if (!response.ok) {
        const error = new Error(payload?.error ?? `HTTP ${response.status}`)
        error.status = response.status
        error.code = payload?.code ?? null
        throw error
      }
      return payload
    }

    async function acknowledge(sessionId, id) {
      try {
        const result = await call('api/context-rewind/handoff/ack', { sessionId, id })
        return result?.acked === true || result?.reason === 'missing'
      } catch (error) {
        // A newer prompt supersedes the acknowledged id; the old id needs no removal.
        return error?.code === 'handoff-mismatch'
      }
    }

    async function acknowledgeWithRetry(sessionId, id) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await acknowledge(sessionId, id)) return true
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
      }
      return false
    }

    const S = {
      card: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px 12px',
        padding: '8px 12px', margin: '0 0 8px', border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px', lineHeight: 1.5,
      },
      text: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      title: { fontWeight: 600 },
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', overflowWrap: 'anywhere' },
      actions: { display: 'flex', alignItems: 'center', gap: '8px' },
      primary: {
        border: '1px solid var(--dsw-alias-brand-primary)', borderRadius: '8px', padding: '4px 12px',
        background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-label-on-brand, #fff)', cursor: 'pointer', font: 'inherit',
      },
      secondary: {
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', padding: '4px 10px',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', font: 'inherit',
      },
    }

    function HandoffCard(props) {
      const { sessionId, useSession, locale } = props
      const activeLocale = useSyncExternalStore(
        useCallback((listener) => locale.subscribe(listener), [locale]),
        () => locale.getSnapshot().active,
        () => locale.getSnapshot().active,
      )
      const t = useCallback((key, vars) => {
        const text = locale.bind(NAMESPACE)(key)
        return vars ? text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? '')) : text
      }, [locale, activeLocale])
      const running = typeof useSession === 'function'
        ? useSession((snapshot) => snapshot?.running === true)
        : false
      const openState = typeof useSession === 'function'
        ? useSession((snapshot) => snapshot?.openState ?? null)
        : null
      // Only switch once the source session snapshot is actually open. Before
      // it loads (or while it errors) we must not mistake "not running" for idle.
      const sourceOpen = openState === 'open'
      const [handoff, setHandoff] = useState(null)
      const [switching, setSwitching] = useState(false)
      const [error, setError] = useState(null)
      const [pollFailed, setPollFailed] = useState(false)
      const attempted = useRef(null)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        let cancelled = false
        let timer = null
        let failures = 0
        let healed = null
        const poll = async () => {
          try {
            const data = await call(`api/context-rewind/handoff?sessionId=${encodeURIComponent(sessionId)}`)
            if (!cancelled && alive.current) {
              failures = 0
              setPollFailed(false)
              let next = data?.handoff ?? null
              const handled = readHandled(sessionId)
              if (next && handled && handled.id === next.id) {
                if (healed !== next.id) {
                  healed = next.id
                  void acknowledge(sessionId, next.id)
                }
                next = null
              } else if (next && handled) {
                forgetHandled(sessionId)
              }
              setHandoff((previous) => {
                if (!next) return previous ? null : previous
                if (previous && previous.id === next.id && previous.childSessionId === next.childSessionId) return previous
                return next
              })
            }
          } catch {
            // Transient bridge failures keep the last state and retry; surface
            // trouble only after repeated failures so one dropped poll stays quiet.
            if (!cancelled && alive.current) {
              failures += 1
              if (failures >= 3) setPollFailed(true)
            }
          }
          if (!cancelled) timer = setTimeout(poll, POLL_MS)
        }
        poll()
        return () => { cancelled = true; if (timer) clearTimeout(timer) }
      }, [sessionId])

      const switchTo = useCallback(async (target, action) => {
        if (!target || switching) return
        attempted.current = target.id
        // Remember the choice before navigation. A successful switch usually
        // unmounts this card, so a failed server ack must not let a remount
        // auto-switch the user again; the poll heals the stale server record.
        rememberHandled(target.sourceSessionId, target.id, action)
        setSwitching(true)
        setError(null)
        try {
          await Promise.resolve(props.uiWorkspace.openSession(target.childSessionId))
          void acknowledgeWithRetry(target.sourceSessionId, target.id).then((ok) => {
            if (!ok) console.warn('[context-rewind] handoff acknowledgement is still pending')
          })
          if (alive.current) setHandoff(null)
        } catch (err) {
          forgetHandled(target.sourceSessionId)
          if (alive.current) {
            console.warn('[context-rewind] branch switch failed', err)
            setSwitching(false)
            setError(t('switchFailed'))
          }
        }
      }, [props.uiWorkspace, switching, t])

      const dismiss = useCallback((target) => {
        if (!target || switching) return
        attempted.current = target.id
        rememberHandled(target.sourceSessionId, target.id, 'dismissed')
        setError(null)
        setHandoff(null)
        void acknowledgeWithRetry(target.sourceSessionId, target.id)
      }, [switching])

      useEffect(() => {
        if (!handoff || !sourceOpen || running || switching) return undefined
        if (attempted.current === handoff.id) return undefined
        const timer = setTimeout(() => {
          if (attempted.current === handoff.id) return
          void switchTo(handoff, 'auto')
        }, AUTO_SWITCH_DELAY_MS)
        return () => clearTimeout(timer)
      }, [handoff, sourceOpen, running, switching, switchTo])

      if (!handoff) return null
      const shortId = String(handoff.childSessionId).slice(-8)
      const autoPending = sourceOpen && !running && attempted.current !== handoff.id
      let statusText = t('branch', { id: shortId })
      if (switching) statusText = t('switching')
      else if (running) statusText = t('autoReply')
      else if (openState === 'error') statusText = t('sourceError')
      else if (openState !== 'open') statusText = t('autoLoad')
      else if (autoPending) statusText = t('autoSoon')
      const problem = error ?? (pollFailed ? t('pollFailed') : null)

      return h('section', { style: S.card, 'aria-label': t('title') },
        h('div', { style: S.text },
          h('div', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', style: S.text },
            h('span', { style: S.title }, t('title')),
            h('span', { style: S.meta, title: handoff.childSessionId }, statusText),
          ),
          problem ? h('div', { role: 'alert', style: S.error }, problem) : null,
        ),
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            style: { ...S.primary, opacity: switching ? 0.6 : 1, cursor: switching ? 'default' : 'pointer' },
            disabled: switching,
            title: handoff.childSessionId,
            onClick: () => { void switchTo(handoff, 'manual') },
          }, switching ? t('switchingButton') : t('openBranch')),
          h('button', {
            type: 'button',
            style: { ...S.secondary, opacity: switching ? 0.6 : 1, cursor: switching ? 'default' : 'pointer' },
            disabled: switching,
            title: t('laterTitle'),
            onClick: () => dismiss(handoff),
          }, t('later')),
        ),
      )
    }

    return {
      inject: ['slots', 'uiWorkspace', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NAMESPACE, MESSAGES))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'context-rewind-handoff',
          order: 90,
        }, (props) => h(HandoffCard, { ...props, locale: ctx.locale, uiWorkspace: ctx.uiWorkspace })))
      },
    }
  },
})
