import { MARGIN_PRESET_LABELS, PAPER_SIZE_LABELS, PAPER_SIZES_MAP, MARGIN_PRESETS_MAP } from '@/constants/file-settings'
import type { SchemaFile } from '@/types/documents'

const LOADING_LABEL = 'Cargando…'
const UNAVAILABLE = 'No disponible'

export type SchemaDerivedInfo = {
  pageCount: string
  paperSize: string
  orientation: string
  margin: string
  pdfmeVersion: string
}

function deriveSettingsFromBasePdf(basePdf: SchemaFile['basePdf'] | undefined): Pick<SchemaDerivedInfo, 'paperSize' | 'orientation' | 'margin'> {
  if (!basePdf || typeof basePdf.width !== 'number' || typeof basePdf.height !== 'number') {
    return { paperSize: UNAVAILABLE, orientation: UNAVAILABLE, margin: UNAVAILABLE }
  }

  const { width, height, padding } = basePdf
  const orientation = width > height ? 'Horizontal' : 'Vertical'
  const [portraitW, portraitH] = width > height ? [height, width] : [width, height]

  let pageSizeKey: keyof typeof PAPER_SIZES_MAP | null = null
  for (const [name, dims] of Object.entries(PAPER_SIZES_MAP)) {
    if (Math.abs(dims.width - portraitW) < 0.5 && Math.abs(dims.height - portraitH) < 0.5) {
      pageSizeKey = name as keyof typeof PAPER_SIZES_MAP
      break
    }
  }

  const paperSize = pageSizeKey ? PAPER_SIZE_LABELS[pageSizeKey as keyof typeof PAPER_SIZE_LABELS] ?? pageSizeKey : `${width.toFixed(1)} × ${height.toFixed(1)} mm`

  let margin = UNAVAILABLE
  if (Array.isArray(padding) && padding.length === 4) {
    const [top, right, bottom, left] = padding
    for (const [name, m] of Object.entries(MARGIN_PRESETS_MAP)) {
      const matches =
        (Math.abs(m.top - top) < 0.2 && Math.abs(m.right - right) < 0.2 && Math.abs(m.bottom - bottom) < 0.2 && Math.abs(m.left - left) < 0.2) ||
        (Math.abs(m.left - top) < 0.2 && Math.abs(m.top - right) < 0.2 && Math.abs(m.right - bottom) < 0.2 && Math.abs(m.bottom - left) < 0.2)
      if (matches) {
        margin = MARGIN_PRESET_LABELS[name as keyof typeof MARGIN_PRESET_LABELS] ?? name
        break
      }
    }
    if (margin === UNAVAILABLE) {
      margin = `${top} / ${right} / ${bottom} / ${left} mm`
    }
  }

  return { paperSize, orientation, margin }
}

export function parseSchemaFilePayload(raw: string | null): SchemaFile | null {
  if (!raw?.trim()) return null
  try {
    const data = JSON.parse(raw) as SchemaFile
    if (!data || typeof data !== 'object') return null
    return data
  } catch {
    return null
  }
}

export function getSchemaDerivedInfo(schema: SchemaFile | null): SchemaDerivedInfo {
  if (!schema) {
    return {
      pageCount: LOADING_LABEL,
      paperSize: LOADING_LABEL,
      orientation: LOADING_LABEL,
      margin: LOADING_LABEL,
      pdfmeVersion: LOADING_LABEL,
    }
  }

  const pageCount = Array.isArray(schema.schemas) ? String(schema.schemas.length) : UNAVAILABLE
  const pdfmeVersion = schema.pdfmeVersion?.trim() || UNAVAILABLE
  const derived = deriveSettingsFromBasePdf(schema.basePdf)

  return { pageCount, ...derived, pdfmeVersion }
}