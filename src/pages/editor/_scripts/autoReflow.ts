import { toast } from '@/scripts/toast'
import { reflowEditorSchemas } from '@/pdfme/reflow'
import type { EditorContext } from './types'

const STORAGE_KEY = 'creadocs:auto-reflow'

function computeContentSignature(template: any): string {
  if (!template || !Array.isArray(template.schemas)) return ''
  const pages = template.schemas.map((page: any[]) =>
    (Array.isArray(page) ? page : []).map((f: any) => ({
      name: f?.name,
      type: f?.type,
      width: Math.round((Number(f?.width) || 0) * 10) / 10,
      content: f?.content ?? '',
      text: f?.text ?? '',
      fontSize: f?.fontSize,
      lineHeight: f?.lineHeight,
      fontName: f?.fontName,
      fontNameBold: f?.fontNameBold,
      characterSpacing: f?.characterSpacing,
      head: f?.head,
      showHead: f?.showHead,
      variables: f?.variables,
    }))
  )
  return JSON.stringify(pages)
}

function isTextInputFocusedInDesigner(domContainer: HTMLElement): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  if (!domContainer.contains(active)) return false
  if (active.isContentEditable) return true
  const tag = active.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export function updateAutoReflowUI(enabled: boolean) {
  const desktopBtn = document.getElementById('btn-toggle-auto-reflow')
  if (desktopBtn instanceof HTMLButtonElement) {
    desktopBtn.title = enabled
      ? 'Auto-flujo vertical activado (clic para pausar)'
      : 'Auto-flujo vertical pausado (clic para activar)'
    desktopBtn.setAttribute('aria-pressed', String(enabled))
    desktopBtn.dispatchEvent(
      new CustomEvent('button:set-variant', { detail: enabled ? 'primaryOutline' : 'transparent' })
    )
  }

  const mobileText = document.getElementById('mobile-auto-reflow-text')
  if (mobileText) {
    mobileText.textContent = enabled ? 'Auto-flujo: Activo' : 'Auto-flujo: Pausado'
  }
}

export function setupAutoReflow(ctx: EditorContext, fonts: Record<string, any>, signal?: AbortSignal) {
  let savedPref = true
  try {
    savedPref = sessionStorage.getItem(STORAGE_KEY) !== 'false'
  } catch {
    savedPref = true
  }

  ctx.state.isAutoReflowEnabled = savedPref
  updateAutoReflowUI(savedPref)

  let lastContentSignature = computeContentSignature(ctx.getFullSyncedTemplate())
  let debounceTimer: number | null = null
  let pendingAfterBlur = false
  let isRunning = false

  const runReflow = async (force = false) => {
    if (isRunning) return
    if (!ctx.state.designer || !ctx.state.pagination) return
    if (ctx.state.isSyncingTemplate || ctx.state.isEditingStaticSchema) return
    if (!force && !ctx.state.isAutoReflowEnabled) return

    const fullTpl = ctx.getFullSyncedTemplate()
    if (!fullTpl) return

    isRunning = true
    try {
      const result = await reflowEditorSchemas(fullTpl, fonts)
      lastContentSignature = computeContentSignature(result.template)
      if (result.changed) {
        ctx.syncEditorWithOutputTemplate(result.template)
        ctx.markDirty()
      }
    } catch (error) {
      console.error('Error ejecutando auto-flujo vertical:', error)
    } finally {
      pendingAfterBlur = false
      isRunning = false
    }
  }

  const scheduleReflow = () => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer)
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null
      if (!ctx.state.isAutoReflowEnabled || ctx.state.isEditingStaticSchema || ctx.state.isSyncingTemplate) return
      if (isTextInputFocusedInDesigner(ctx.domContainer)) {
        pendingAfterBlur = true
        return
      }
      void runReflow(false)
    }, 250)
  }

  ctx.notifyAutoReflow = () => {
    if (!ctx.state.isReady || ctx.state.isSyncingTemplate || ctx.state.isEditingStaticSchema) return

    const fullTpl = ctx.getFullSyncedTemplate()
    const currentSig = computeContentSignature(fullTpl)

    if (currentSig === lastContentSignature) {
      return
    }

    lastContentSignature = currentSig
    if (!ctx.state.isAutoReflowEnabled) return

    if (isTextInputFocusedInDesigner(ctx.domContainer)) {
      pendingAfterBlur = true
      return
    }

    scheduleReflow()
  }

  ctx.domContainer.addEventListener(
    'focusout',
    () => {
      if (!pendingAfterBlur || !ctx.state.isAutoReflowEnabled) return
      window.setTimeout(() => {
        if (!pendingAfterBlur) return
        if (!isTextInputFocusedInDesigner(ctx.domContainer)) {
          void runReflow(false)
        }
      }, 80)
    },
    signal ? { signal } : undefined
  )

  const toggle = () => {
    const next = !ctx.state.isAutoReflowEnabled
    ctx.state.isAutoReflowEnabled = next
    try {
      sessionStorage.setItem(STORAGE_KEY, String(next))
    } catch {
      // Ignorar si sessionStorage no está disponible
    }
    updateAutoReflowUI(next)
    if (next) {
      toast.success('Auto-flujo vertical activado')
      void runReflow(true)
    } else {
      pendingAfterBlur = false
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer)
        debounceTimer = null
      }
      toast.info('Auto-flujo vertical pausado')
    }
  }

  ctx.toggleAutoReflowMode = toggle

  const desktopBtn = document.getElementById('btn-toggle-auto-reflow')
  desktopBtn?.addEventListener('click', toggle, signal ? { signal } : undefined)
}
