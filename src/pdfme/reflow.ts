import { cloneDeep, isBlankPdf, mm2pt, pt2mm } from '@pdfme/common'
import { getDynamicHeightsForTable } from '@pdfme/schemas/utils'
import { PDFDocument } from 'pdf-lib'
import { parseRuns, substituteVariables, parseVariableValues } from './plugins/richText/helper'

const EPSILON = 0.05
const SAFETY_TEXT_MARGIN_MM = 1.2
const SAFETY_RICHTEXT_MARGIN_MM = 0.6
const fontMetricsCache = new Map<string, TtfMetrics>()

interface TtfMetrics {
  unitsPerEm: number
  ascent: number
  descent: number
  advanceWidths: Uint16Array
  glyphMap: Map<number, number>
}

interface MeasuredItem {
  schema: any
  origIndex: number
  origX: number
  origY: number
  origWidth: number
  origHeight: number
  origRight: number
  origBottom: number
  newHeight: number
  metrics: any
}

interface RowBand {
  items: MeasuredItem[]
  containers: MeasuredItem[]
  origTop: number
  origBottom: number
  origHeight: number
  newHeight: number
  grew: boolean
  keepWithNext: boolean
}

const looksLikeJson = (s: unknown): boolean => {
  if (typeof s !== 'string') return false
  const trimmed = s.trim()
  return trimmed.startsWith('{') && trimmed.endsWith('}') && /"\s*:/.test(trimmed)
}

const base64ToUint8 = (b64: string): Uint8Array => {
  const clean = b64.includes(',') ? b64.split(',')[1] : b64
  if (typeof Buffer !== 'undefined') {
    return Uint8Array.from(Buffer.from(clean, 'base64'))
  }
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

const uint8ToBase64 = (bytes: Uint8Array): string => {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

const toUint8Array = (data: unknown): Uint8Array | null => {
  if (!data) return null
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof data === 'string') return base64ToUint8(data)
  return null
}

const parseTtfMetrics = (rawFontData: unknown, cacheKey: string): TtfMetrics | null => {
  const bytes = toUint8Array(rawFontData)
  if (!bytes || bytes.byteLength < 12) return null

  const fullKey = `${cacheKey || 'font'}:${bytes.byteLength}`
  if (fontMetricsCache.has(fullKey)) {
    return fontMetricsCache.get(fullKey) || null
  }

  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const numTables = view.getUint16(4, false)
    const tables: Record<string, { offset: number; length: number }> = {}

    for (let i = 0; i < numTables; i++) {
      const entryOffset = 12 + i * 16
      if (entryOffset + 16 > bytes.byteLength) break
      const tag = String.fromCharCode(
        bytes[entryOffset],
        bytes[entryOffset + 1],
        bytes[entryOffset + 2],
        bytes[entryOffset + 3]
      )
      tables[tag] = {
        offset: view.getUint32(entryOffset + 8, false),
        length: view.getUint32(entryOffset + 12, false),
      }
    }

    if (!tables.head || !tables.hhea || !tables.hmtx || !tables.cmap) {
      return null
    }

    const unitsPerEm = view.getUint16(tables.head.offset + 18, false) || 1000
    const ascent = view.getInt16(tables.hhea.offset + 4, false)
    const descent = view.getInt16(tables.hhea.offset + 6, false)
    const numberOfHMetrics = view.getUint16(tables.hhea.offset + 34, false)

    const hmtxOffset = tables.hmtx.offset
    const advanceWidths = new Uint16Array(Math.max(1, numberOfHMetrics))
    for (let i = 0; i < numberOfHMetrics; i++) {
      const pos = hmtxOffset + i * 4
      if (pos + 2 > bytes.byteLength) break
      advanceWidths[i] = view.getUint16(pos, false)
    }

    const cmapOffset = tables.cmap.offset
    const cmapSubtables = view.getUint16(cmapOffset + 2, false)
    let format12Offset: number | null = null
    let format4Offset: number | null = null

    for (let i = 0; i < cmapSubtables; i++) {
      const rec = cmapOffset + 4 + i * 8
      if (rec + 8 > bytes.byteLength) break
      const platformID = view.getUint16(rec, false)
      const encodingID = view.getUint16(rec + 2, false)
      const subOffset = cmapOffset + view.getUint32(rec + 4, false)
      if (subOffset + 2 > bytes.byteLength) continue
      const format = view.getUint16(subOffset, false)

      if ((platformID === 3 && encodingID === 10) || (platformID === 0 && format === 12)) {
        if (format === 12) format12Offset = subOffset
      } else if ((platformID === 3 && encodingID === 1) || platformID === 0) {
        if (format === 4 && format4Offset === null) format4Offset = subOffset
      }
    }

    const glyphMap = new Map<number, number>()

    if (format4Offset !== null && format4Offset + 14 <= bytes.byteLength) {
      const segCount = view.getUint16(format4Offset + 6, false) / 2
      const endCodeBase = format4Offset + 14
      const startCodeBase = endCodeBase + segCount * 2 + 2
      const idDeltaBase = startCodeBase + segCount * 2
      const idRangeOffsetBase = idDeltaBase + segCount * 2

      for (let s = 0; s < segCount; s++) {
        const endCode = view.getUint16(endCodeBase + s * 2, false)
        const startCode = view.getUint16(startCodeBase + s * 2, false)
        if (startCode === 0xffff) continue
        const idDelta = view.getInt16(idDeltaBase + s * 2, false)
        const idRangeOffset = view.getUint16(idRangeOffsetBase + s * 2, false)
        const rangeOffsetPos = idRangeOffsetBase + s * 2

        for (let cp = startCode; cp <= endCode; cp++) {
          let gid = 0
          if (idRangeOffset === 0) {
            gid = (cp + idDelta) & 0xffff
          } else {
            const addr = rangeOffsetPos + idRangeOffset + (cp - startCode) * 2
            if (addr + 2 <= bytes.byteLength) {
              gid = view.getUint16(addr, false)
              if (gid !== 0) {
                gid = (gid + idDelta) & 0xffff
              }
            }
          }
          if (gid !== 0) glyphMap.set(cp, gid)
        }
      }
    }

    if (format12Offset !== null && format12Offset + 16 <= bytes.byteLength) {
      const numGroups = view.getUint32(format12Offset + 12, false)
      for (let g = 0; g < numGroups; g++) {
        const gOff = format12Offset + 16 + g * 12
        if (gOff + 12 > bytes.byteLength) break
        const startChar = view.getUint32(gOff, false)
        const endChar = view.getUint32(gOff + 4, false)
        const startGlyph = view.getUint32(gOff + 8, false)
        const span = Math.min(endChar - startChar, 4096)
        for (let i = 0; i <= span; i++) {
          glyphMap.set(startChar + i, startGlyph + i)
        }
      }
    }

    const metrics: TtfMetrics = {
      unitsPerEm,
      ascent,
      descent,
      advanceWidths,
      glyphMap,
    }
    fontMetricsCache.set(fullKey, metrics)
    return metrics
  } catch {
    return null
  }
}

const getFallbackFontKey = (fonts: Record<string, any>): string | null => {
  if (!fonts || typeof fonts !== 'object') return null
  const fallbackEntry = Object.entries(fonts).find(([, v]) => v?.fallback)
  if (fallbackEntry) return fallbackEntry[0]
  return Object.keys(fonts)[0] || null
}

const getFontMetrics = (fontName: string, fonts: Record<string, any>): TtfMetrics | null => {
  if (!fonts || typeof fonts !== 'object') return null
  const resolvedName = fonts[fontName] ? fontName : getFallbackFontKey(fonts)
  if (!resolvedName || !fonts[resolvedName]?.data) return null
  return parseTtfMetrics(fonts[resolvedName].data, resolvedName)
}

const measureTextWidthPt = (
  text: string,
  metrics: TtfMetrics | null,
  fontSize: number,
  characterSpacing = 0
): number => {
  if (!text) return 0
  let units = 0
  let count = 0
  const unitsPerEm = metrics?.unitsPerEm || 1000

  for (const ch of text) {
    count++
    const cp = ch.codePointAt(0)
    if (metrics && cp !== undefined) {
      const gid = metrics.glyphMap.get(cp)
      if (gid !== undefined) {
        const idx = gid < metrics.advanceWidths.length ? gid : metrics.advanceWidths.length - 1
        units += metrics.advanceWidths[idx] ?? unitsPerEm * 0.55
        continue
      }
    }
    units += ch === ' ' ? unitsPerEm * 0.28 : unitsPerEm * 0.55
  }

  const spacing = count > 1 ? (count - 1) * (characterSpacing || 0) : 0
  return (units / unitsPerEm) * fontSize + spacing
}

const segmentWords = (line: string): string[] => {
  if (typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function') {
    const segs: string[] = []
    for (const part of new (Intl as any).Segmenter(undefined, { granularity: 'word' }).segment(line)) {
      segs.push(part.segment)
    }
    return segs
  }
  return line.match(/\s+|\S+/g) || [line]
}

const wrapPlainTextLines = (
  text: string,
  metrics: TtfMetrics | null,
  fontSize: number,
  boxWidthPt: number,
  characterSpacing = 0
): string[] => {
  const safeBoxWidth = Math.max(4, boxWidthPt)
  const paragraphs = String(text).split(/\r\n|\r|\n|\f|\v/g)
  const wrapped: string[] = []

  for (const para of paragraphs) {
    if (para.trim() === '') {
      wrapped.push('')
      continue
    }

    const segments = segmentWords(para.trimEnd())
    let currentLine = ''
    let currentWidth = 0

    for (const seg of segments) {
      const segWidth = measureTextWidthPt(seg, metrics, fontSize, characterSpacing)
      const joinGap = currentLine ? characterSpacing : 0

      if (currentWidth + joinGap + segWidth <= safeBoxWidth) {
        currentLine += seg
        currentWidth += joinGap + segWidth
      } else if (seg.trim() === '') {
        wrapped.push(currentLine.trimEnd())
        currentLine = ''
        currentWidth = 0
      } else if (segWidth <= safeBoxWidth) {
        if (currentLine) wrapped.push(currentLine.trimEnd())
        currentLine = seg
        currentWidth = segWidth
      } else {
        for (const ch of seg) {
          const chWidth = measureTextWidthPt(ch, metrics, fontSize, characterSpacing)
          const chGap = currentLine ? characterSpacing : 0
          if (currentWidth + chGap + chWidth <= safeBoxWidth || !currentLine) {
            currentLine += ch
            currentWidth += chGap + chWidth
          } else {
            wrapped.push(currentLine.trimEnd())
            currentLine = ch
            currentWidth = chWidth
          }
        }
      }
    }

    wrapped.push(currentLine.trimEnd())
  }

  return wrapped.length > 0 ? wrapped : ['']
}

const wrapRichRuns = (
  runs: any[],
  regularMetrics: TtfMetrics | null,
  boldMetrics: TtfMetrics | null,
  fontSize: number,
  maxWidthPt: number
) => {
  const safeMaxWidth = Math.max(4, maxWidthPt)
  const lines: any[][] = []
  let current: any[] = []
  let currentWidth = 0

  const measureRun = (text: string, bold: boolean) =>
    measureTextWidthPt(text, bold ? boldMetrics : regularMetrics, fontSize, 0)

  const pushToken = (text: string, bold: boolean, underline: boolean, strikethrough: boolean) => {
    if (!text) return
    const w = measureRun(text, bold)
    const last = current[current.length - 1]
    if (last && last.bold === bold && !!last.underline === underline && !!last.strikethrough === strikethrough) {
      last.text += text
    } else {
      current.push({ text, bold, underline, strikethrough })
    }
    currentWidth += w
  }

  const breakLine = () => {
    lines.push(current)
    current = []
    currentWidth = 0
  }

  for (const run of runs) {
    const u = !!run.underline
    const s = !!run.strikethrough
    const tokens = (run.text || '').match(/\s+|\S+/g) || []
    for (const token of tokens) {
      const tokenWidth = measureRun(token, run.bold)
      if (currentWidth + tokenWidth <= safeMaxWidth || currentWidth === 0) {
        pushToken(token, run.bold, u, s)
      } else {
        breakLine()
        if (/^\s+$/.test(token)) continue
        if (tokenWidth <= safeMaxWidth) {
          pushToken(token, run.bold, u, s)
        } else {
          for (const ch of token) {
            const chWidth = measureRun(ch, run.bold)
            if (currentWidth + chWidth > safeMaxWidth && currentWidth > 0) {
              breakLine()
            }
            pushToken(ch, run.bold, u, s)
          }
        }
      }
    }
  }

  breakLine()
  return lines
}

const escapeRichHtmlText = (text: string): string =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const serializeRichLinesToHtml = (lines: any[][]): string =>
  lines
    .map((runs) =>
      runs
        .map((r) => {
          if (!r.text) return ''
          let out = escapeRichHtmlText(r.text)
          if (r.strikethrough) out = `<s>${out}</s>`
          if (r.underline) out = `<u>${out}</u>`
          if (r.bold) out = `<b>${out}</b>`
          return out
        })
        .join('')
    )
    .join('\n')

const resolveMultiVariableText = (schema: any, rawValue: unknown): string => {
  const baseText = typeof schema.text === 'string' ? schema.text : ''
  if (!baseText) return String(rawValue || '')

  let vars: Record<string, any> = {}
  if (rawValue && typeof rawValue === 'object') {
    vars = rawValue as Record<string, any>
  } else if (typeof rawValue === 'string' && rawValue.trim()) {
    try {
      const parsed = JSON.parse(rawValue)
      if (parsed && typeof parsed === 'object') vars = parsed
    } catch {
      return baseText
    }
  }

  return baseText.replace(/\{([^{}]+)\}/g, (match, key) => {
    const trimmedKey = key.trim()
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return vars[key] !== null && vars[key] !== undefined ? String(vars[key]) : ''
    }
    if (Object.prototype.hasOwnProperty.call(vars, trimmedKey)) {
      return vars[trimmedKey] !== null && vars[trimmedKey] !== undefined ? String(vars[trimmedKey]) : ''
    }
    return match
  })
}

const parseTableBody = (rawValue: unknown): any[] => {
  if (Array.isArray(rawValue)) return rawValue
  if (typeof rawValue === 'string' && rawValue.trim()) {
    try {
      const parsed = JSON.parse(rawValue)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

const prewrapTableRowsToInnerWidth = (
  schema: any,
  bodyRows: any[],
  fonts: Record<string, any>
): { rows: any[]; wrappedAny: boolean } => {
  if (!Array.isArray(bodyRows) || bodyRows.length === 0) {
    return { rows: bodyRows || [], wrappedAny: false }
  }

  const colCount = Math.max(
    Array.isArray(schema.headWidthPercentages) ? schema.headWidthPercentages.length : 0,
    Array.isArray(schema.head) ? schema.head.length : 0,
    Array.isArray(bodyRows[0]) ? bodyRows[0].length : 0,
    1
  )

  const tableWidth = Number(schema.width) || 100
  const bodyStyles = schema.bodyStyles || {}
  const padding = bodyStyles.padding || {}
  const borderWidth = bodyStyles.borderWidth || {}
  const padLeft = Number(padding.left ?? 5)
  const padRight = Number(padding.right ?? 5)
  const bLeft = Number(borderWidth.left ?? 0.1)
  const bRight = Number(borderWidth.right ?? 0.1)
  const fontSize = Number(bodyStyles.fontSize ?? 13)
  const characterSpacing = Number(bodyStyles.characterSpacing ?? 0)
  const metrics = getFontMetrics(bodyStyles.fontName || 'Roboto', fonts)

  let wrappedAny = false
  const wrappedRows = bodyRows.map((row) => {
    if (!Array.isArray(row)) return row
    return row.map((cell: unknown, colIdx: number) => {
      if (cell === null || cell === undefined) return ''
      const cellStr = String(cell)
      if (cellStr === '') return ''
      const pct = Number(schema.headWidthPercentages?.[colIdx] ?? 100 / colCount)
      const colWidthMm = tableWidth * (pct / 100)
      const innerWidthMm = Math.max(4, colWidthMm - padLeft - padRight - bLeft - bRight - 0.8)
      const wrapped = wrapPlainTextLines(
        cellStr,
        metrics,
        fontSize,
        mm2pt(innerWidthMm),
        characterSpacing
      ).join('\n')
      if (wrapped !== cellStr) wrappedAny = true
      return wrapped
    })
  })

  return { rows: wrappedRows, wrappedAny }
}

const measureItem = async (
  schema: any,
  rawValue: unknown,
  fonts: Record<string, any>,
  syntheticBlankBasePdf: any,
  tableCache: Map<string | number, unknown>
) => {
  const origHeight = Number(schema.height) || 0

  if (schema.type === 'text' || schema.type === 'multiVariableText') {
    if (schema.dynamicFontSize && typeof schema.dynamicFontSize === 'object') {
      return { kind: 'static', origHeight, newHeight: origHeight, exactHeight: origHeight }
    }

    const resolvedText =
      schema.type === 'multiVariableText'
        ? resolveMultiVariableText(schema, rawValue)
        : String(rawValue ?? schema.content ?? '')

    if (!resolvedText || resolvedText.trim() === '') {
      return { kind: 'static', origHeight, newHeight: origHeight, exactHeight: origHeight }
    }

    const fontSize = Number(schema.fontSize) || 13
    const lineHeight = Number(schema.lineHeight) || 1
    const characterSpacing = Number(schema.characterSpacing) || 0
    const metrics = getFontMetrics(schema.fontName || 'Roboto', fonts)
    const wrappedLines = wrapPlainTextLines(
      resolvedText,
      metrics,
      fontSize,
      mm2pt(Number(schema.width) || 10),
      characterSpacing
    )

    const ascentDescentRatio = metrics
      ? (metrics.ascent - metrics.descent) / (metrics.unitsPerEm || 1000)
      : 1.2
    const firstLinePt = fontSize * Math.max(lineHeight, ascentDescentRatio)
    const otherLinePt = fontSize * lineHeight
    const totalPt =
      wrappedLines.length <= 1 ? firstLinePt : firstLinePt + (wrappedLines.length - 1) * otherLinePt
    const requiredHeight = pt2mm(totalPt) + SAFETY_TEXT_MARGIN_MM
    const newHeight = Math.max(origHeight, requiredHeight)

    return {
      kind: 'text',
      origHeight,
      newHeight,
      exactHeight: requiredHeight,
      wrappedLines,
      firstLineMm: pt2mm(firstLinePt),
      otherLineMm: pt2mm(otherLinePt),
    }
  }

  if (schema.type === 'richText') {
    const rawStr = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue ?? '')
    const template =
      typeof schema.text === 'string' && schema.text.length > 0
        ? schema.text
        : typeof rawStr === 'string' && !looksLikeJson(rawStr)
          ? rawStr
          : ''

    if (!template) {
      return { kind: 'static', origHeight, newHeight: origHeight, exactHeight: origHeight }
    }

    const variables = Array.isArray(schema.variables) ? schema.variables : []
    const values = variables.length > 0 ? parseVariableValues(rawStr) : {}
    const html = variables.length > 0 ? substituteVariables(template, values) : template

    const fontSize = Number(schema.fontSize) || 13
    const lineHeight = Number(schema.lineHeight) || 1.2
    const regularMetrics = getFontMetrics(schema.fontName || 'Roboto', fonts)
    const boldMetrics = getFontMetrics(schema.fontNameBold || 'Roboto-Bold', fonts)
    const maxWidthPt = mm2pt(Number(schema.width) || 10)

    const sourceLines = parseRuns(html)
    const wrapped: any[][] = []
    for (const line of sourceLines) {
      const wrappedLine = wrapRichRuns(line.runs, regularMetrics, boldMetrics, fontSize, maxWidthPt)
      for (const w of wrappedLine) wrapped.push(w)
    }

    const lineStepPt = fontSize * lineHeight
    const minBoxPt =
      Math.max(wrapped.length * lineStepPt, fontSize + Math.max(0, wrapped.length - 1) * lineStepPt) + 2
    const requiredHeight = pt2mm(minBoxPt) + SAFETY_RICHTEXT_MARGIN_MM
    const newHeight = Math.max(origHeight, requiredHeight)

    return {
      kind: 'richText',
      origHeight,
      newHeight,
      exactHeight: requiredHeight,
      wrappedRichLines: wrapped,
      lineStepMm: pt2mm(lineStepPt),
      fontSizeMm: pt2mm(fontSize),
    }
  }

  if (schema.type === 'table') {
    const rawBodyRows = parseTableBody(rawValue ?? schema.content)
    const { rows: bodyRows, wrappedAny } = prewrapTableRowsToInnerWidth(schema, rawBodyRows, fonts)
    const serialized = JSON.stringify(bodyRows)
    let heights: number[]
    try {
      const schemaForMeasure = { ...schema, repeatHead: false }
      delete schemaForMeasure.__bodyRange
      delete schemaForMeasure.__isSplit
      heights = await getDynamicHeightsForTable(serialized, {
        schema: schemaForMeasure,
        basePdf: syntheticBlankBasePdf,
        options: { font: fonts, lang: 'es' },
        _cache: tableCache,
      })
    } catch {
      heights = [origHeight]
    }

    const headHeight = schema.showHead ? heights[0] || 0 : 0
    const bodyRowHeights = heights.slice(1)
    const exactHeight = headHeight + bodyRowHeights.reduce((sum, h) => sum + h, 0)
    const newHeight = Math.max(origHeight, exactHeight)

    return {
      kind: 'table',
      origHeight,
      newHeight,
      exactHeight: exactHeight > 0 ? exactHeight : origHeight,
      headHeight,
      bodyRowHeights,
      bodyRows,
      wrappedAny,
    }
  }

  return { kind: 'static', origHeight, newHeight: origHeight, exactHeight: origHeight }
}

const getPageGeometry = async (template: any) => {
  const basePdf = template.basePdf

  if (isBlankPdf(basePdf)) {
    const pageWidth = Number(basePdf.width) || 210
    const pageHeight = Number(basePdf.height) || 297
    const padding = Array.isArray(basePdf.padding) && basePdf.padding.length === 4 ? basePdf.padding : [0, 0, 0, 0]
    const [padTop, padRight, padBottom, padLeft] = padding

    let headerBottom = 0
    let footerTop = pageHeight
    const staticSchema = Array.isArray(basePdf.staticSchema) ? basePdf.staticSchema : []
    for (const s of staticSchema) {
      if (!s?.position) continue
      const sy = Number(s.position.y) || 0
      const sh = Number(s.height) || 0
      if (sy + sh <= pageHeight * 0.25) {
        headerBottom = Math.max(headerBottom, sy + sh + 3)
      } else if (sy >= pageHeight * 0.78) {
        footerTop = Math.min(footerTop, sy - 3)
      }
    }

    const safeTopPage0 = Math.max(padTop, headerBottom)
    const safeTopContinuation = Math.max(padTop, headerBottom, 12)
    const bottomLimit = Math.min(pageHeight - padBottom, footerTop)
    const safeBottom = bottomLimit - (padBottom === 0 && footerTop === pageHeight ? 10 : 0)

    return {
      isBlank: true,
      pageWidth,
      pageHeight,
      padding: [padTop, padRight, padBottom, padLeft],
      safeTopPage0,
      safeTopContinuation,
      safeBottom: Math.max(safeTopContinuation + 20, safeBottom),
      basePdfPageCount: 1,
      pdfDoc: null as PDFDocument | null,
    }
  }

  const pdfBytes = typeof basePdf === 'string' ? base64ToUint8(basePdf) : (basePdf as Uint8Array)
  const pdfDoc = await PDFDocument.load(pdfBytes)
  const pages = pdfDoc.getPages()
  const firstPage = pages[0]
  const mediaBox = firstPage ? firstPage.getMediaBox() : { width: mm2pt(210), height: mm2pt(297) }
  const pageWidth = pt2mm(mediaBox.width)
  const pageHeight = pt2mm(mediaBox.height)

  let firstContentY = Infinity
  for (const s of template.schemas?.[0] || []) {
    if (s?.name?.startsWith('TestTestLock') || !s?.position) continue
    firstContentY = Math.min(firstContentY, Number(s.position.y) || 0)
  }
  const safeTopContinuation = Math.max(15, Number.isFinite(firstContentY) ? Math.min(firstContentY, 35) : 15)

  return {
    isBlank: false,
    pageWidth,
    pageHeight,
    padding: [safeTopContinuation, 10, 15, 10],
    safeTopPage0: 0,
    safeTopContinuation,
    safeBottom: Math.max(safeTopContinuation + 20, pageHeight - 15),
    basePdfPageCount: Math.max(1, pages.length),
    pdfDoc,
  }
}

const isContainerFor = (rect: any, other: any): boolean => {
  if (!rect || rect.type !== 'rectangle' || other === rect) return false
  if ((Number(rect.height) || 0) < 4 || (Number(rect.width) || 0) < 4) return false
  const rx1 = Number(rect.position?.x) || 0
  const ry1 = Number(rect.position?.y) || 0
  const rx2 = rx1 + (Number(rect.width) || 0)
  const ry2 = ry1 + (Number(rect.height) || 0)

  const ox1 = Number(other.position?.x) || 0
  const oy1 = Number(other.position?.y) || 0
  const ox2 = ox1 + (Number(other.width) || 0)
  const oy2 = oy1 + (Number(other.height) || 0)

  return rx1 <= ox1 + 1 && rx2 >= ox2 - 1 && ry1 <= oy1 + 1 && ry2 >= oy2 - 1
}

const buildRowBands = (measuredItems: MeasuredItem[]): RowBand[] => {
  const containerMap = new Map<MeasuredItem, MeasuredItem[]>()
  const rectangles = measuredItems.filter((it) => it.schema.type === 'rectangle')

  for (const item of measuredItems) {
    if (item.schema.type === 'rectangle') continue
    let bestRect: MeasuredItem | null = null
    let bestArea = Infinity
    for (const rectItem of rectangles) {
      if (isContainerFor(rectItem.schema, item.schema)) {
        const area = (Number(rectItem.schema.width) || 0) * (Number(rectItem.schema.height) || 0)
        if (area < bestArea) {
          bestArea = area
          bestRect = rectItem
        }
      }
    }
    if (bestRect) {
      if (!containerMap.has(bestRect)) containerMap.set(bestRect, [])
      containerMap.get(bestRect)!.push(item)
    }
  }

  const flowItems = measuredItems
    .filter((it) => !containerMap.has(it))
    .slice()
    .sort((a, b) => {
      if (Math.abs(a.origY - b.origY) > EPSILON) return a.origY - b.origY
      if (Math.abs(a.origX - b.origX) > EPSILON) return a.origX - b.origX
      return a.origIndex - b.origIndex
    })

  const bands: RowBand[] = []

  for (const item of flowItems) {
    let placedBand: RowBand | null = null

    for (let b = bands.length - 1; b >= 0; b--) {
      const band = bands[b]
      const yOverlap = Math.min(item.origBottom, band.origBottom) - Math.max(item.origY, band.origTop)
      const alignedTop = Math.abs(item.origY - band.origTop) <= 2.0

      if (yOverlap > 1.5 || alignedTop) {
        const hasHorizontalConflict = band.items.some((existing) => {
          const xOverlap =
            Math.min(item.origRight, existing.origRight) - Math.max(item.origX, existing.origX)
          return xOverlap > 2.0
        })

        if (!hasHorizontalConflict) {
          placedBand = band
          break
        }
      }
      if (band.origBottom + 2 < item.origY) break
    }

    if (placedBand) {
      placedBand.items.push(item)
      placedBand.origTop = Math.min(placedBand.origTop, item.origY)
      placedBand.origBottom = Math.max(placedBand.origBottom, item.origBottom)
    } else {
      bands.push({
        items: [item],
        containers: [],
        origTop: item.origY,
        origBottom: item.origBottom,
        origHeight: item.origHeight,
        newHeight: item.newHeight,
        grew: false,
        keepWithNext: false,
      })
    }
  }

  for (const [rectItem, children] of containerMap.entries()) {
    const targetBand = bands.find((b) => children.some((c) => b.items.includes(c)))
    if (targetBand) {
      targetBand.containers.push(rectItem)
      targetBand.origTop = Math.min(targetBand.origTop, rectItem.origY)
      targetBand.origBottom = Math.max(targetBand.origBottom, rectItem.origBottom)
    } else {
      bands.push({
        items: [rectItem],
        containers: [],
        origTop: rectItem.origY,
        origBottom: rectItem.origBottom,
        origHeight: rectItem.origHeight,
        newHeight: rectItem.newHeight,
        grew: false,
        keepWithNext: false,
      })
    }
  }

  bands.sort((a, b) => a.origTop - b.origTop)

  for (const band of bands) {
    band.origHeight = Math.max(0, band.origBottom - band.origTop)
    let maxNewBottom = band.origTop + band.origHeight
    for (const item of band.items) {
      maxNewBottom = Math.max(maxNewBottom, item.origY + item.newHeight)
    }
    band.newHeight = maxNewBottom - band.origTop
    band.grew = band.newHeight > band.origHeight + EPSILON
  }

  for (let i = 0; i < bands.length - 1; i++) {
    const band = bands[i]
    const nextBand = bands[i + 1]
    const origGap = nextBand.origTop - band.origBottom
    const singleItem = band.items.length === 1 ? band.items[0] : null
    if (
      singleItem &&
      (singleItem.schema.type === 'text' || singleItem.schema.type === 'richText') &&
      singleItem.origHeight <= 16 &&
      band.newHeight <= 22 &&
      origGap >= -2 &&
      origGap <= 10
    ) {
      band.keepWithNext = true
    }
  }

  return bands
}

const cloneSchemaForPlacement = (item: MeasuredItem, targetY: number, targetHeight?: number) => {
  const s = cloneDeep(item.schema)
  s.position = { ...s.position, y: targetY }
  if (typeof targetHeight === 'number') {
    s.height = targetHeight
  }
  return s
}

const getNextBandFirstUnitHeight = (nextBand: RowBand | null): number => {
  if (!nextBand) return 0
  const tableItem = nextBand.items.find((it) => it.metrics.kind === 'table')
  if (tableItem) {
    const head = tableItem.metrics.headHeight || 0
    const firstRow = tableItem.metrics.bodyRowHeights?.[0] || 0
    return head + firstRow
  }
  const singleText = nextBand.items.length === 1 ? nextBand.items[0] : null
  if (singleText && (singleText.metrics.kind === 'text' || singleText.metrics.kind === 'richText')) {
    return Math.min(nextBand.newHeight, 14)
  }
  return nextBand.newHeight
}

const buildTableSplitTextInput = (
  origSchema: any,
  sliceRows: any[],
  sliceHeight: number,
  targetY: number,
  chunkName: string,
  isContinuation: boolean,
  repeatHead: boolean
) => {
  const s = cloneDeep(origSchema)
  delete s.__bodyRange
  delete s.__isSplit
  s.name = chunkName
  s.position = { ...s.position, y: targetY }
  s.height = sliceHeight
  s.showHead = isContinuation ? Boolean(origSchema.showHead && repeatHead) : Boolean(origSchema.showHead)
  s.repeatHead = false
  s.content = JSON.stringify(sliceRows)
  return { schema: s, inputVal: s.content }
}

const splitTableBandAcrossPages = ({
  band,
  tableItem,
  cursorY,
  safeTopContinuation,
  safeBottom,
  outPages,
  startPageIdx,
  outInput,
}: {
  band: RowBand
  tableItem: MeasuredItem
  cursorY: number
  safeTopContinuation: number
  safeBottom: number
  outPages: any[][]
  startPageIdx: number
  outInput: Record<string, any>
}) => {
  let pageIdx = startPageIdx
  let curY = cursorY
  const origSchema = tableItem.schema
  const origName = origSchema.name
  const { headHeight, bodyRowHeights, bodyRows } = tableItem.metrics
  const tableRelY = tableItem.origY - band.origTop
  const sideItems = band.items.filter((it) => it !== tableItem)

  const ensurePage = (idx: number) => {
    while (outPages.length <= idx) outPages.push([])
    return outPages[idx]
  }

  if (bodyRows.length === 0) {
    const needed = tableRelY + (headHeight || tableItem.origHeight)
    if (curY + needed > safeBottom + EPSILON && curY > safeTopContinuation + 2) {
      pageIdx++
      curY = safeTopContinuation
    }
    const targetPage = ensurePage(pageIdx)
    for (const c of band.containers) {
      targetPage.push(cloneSchemaForPlacement(c, curY + (c.origY - band.origTop), c.newHeight))
    }
    for (const side of sideItems) {
      targetPage.push(cloneSchemaForPlacement(side, curY + (side.origY - band.origTop), side.newHeight))
    }
    const placed = buildTableSplitTextInput(
      origSchema,
      [],
      headHeight || tableItem.origHeight,
      curY + tableRelY,
      origName,
      false,
      false
    )
    targetPage.push(placed.schema)
    outInput[origName] = placed.inputVal
    return {
      pageIdx,
      cursorY:
        curY +
        Math.max(
          sideItems.reduce((m, s) => Math.max(m, s.origY - band.origTop + s.newHeight), 0),
          tableRelY + placed.schema.height
        ),
    }
  }

  let rowIdx = 0
  let chunkIdx = 0
  let lastEndY = curY

  while (rowIdx < bodyRows.length) {
    const isCont = chunkIdx > 0
    const includeHead = isCont ? Boolean(origSchema.showHead && origSchema.repeatHead) : Boolean(origSchema.showHead)
    const chunkHeadH = includeHead ? headHeight : 0
    const relOffset = chunkIdx === 0 ? tableRelY : 0

    let avail = safeBottom - (curY + relOffset)
    const minFirstRowNeed = chunkHeadH + (bodyRowHeights[rowIdx] || 0)

    if (minFirstRowNeed > avail + EPSILON && curY > safeTopContinuation + 2) {
      pageIdx++
      curY = safeTopContinuation
      avail = safeBottom - (curY + relOffset)
    }

    let usedH = chunkHeadH
    const startRow = rowIdx
    while (rowIdx < bodyRows.length) {
      const rh = bodyRowHeights[rowIdx] || 0
      if (usedH + rh <= avail + EPSILON || rowIdx === startRow) {
        usedH += rh
        rowIdx++
      } else {
        break
      }
    }

    const targetPage = ensurePage(pageIdx)
    const chunkName = chunkIdx === 0 ? origName : `${origName}__cont_${chunkIdx}`
    const sliceRows = bodyRows.slice(startRow, rowIdx)

    if (chunkIdx === 0) {
      for (const c of band.containers) {
        const delta = Math.max(0, usedH + relOffset - band.origHeight)
        targetPage.push(cloneSchemaForPlacement(c, curY + (c.origY - band.origTop), c.origHeight + delta))
      }
      for (const side of sideItems) {
        targetPage.push(cloneSchemaForPlacement(side, curY + (side.origY - band.origTop), side.newHeight))
      }
    }

    const placed = buildTableSplitTextInput(
      origSchema,
      sliceRows,
      Math.max(1, usedH),
      curY + relOffset,
      chunkName,
      isCont,
      Boolean(origSchema.repeatHead)
    )
    targetPage.push(placed.schema)
    outInput[chunkName] = placed.inputVal

    const sideEnd =
      chunkIdx === 0
        ? sideItems.reduce((m, s) => Math.max(m, s.origY - band.origTop + s.newHeight), 0)
        : 0
    lastEndY = curY + Math.max(sideEnd, relOffset + usedH)

    if (rowIdx < bodyRows.length) {
      pageIdx++
      curY = safeTopContinuation
    }
    chunkIdx++
  }

  return { pageIdx, cursorY: lastEndY }
}

const splitLongTextItemAcrossPages = ({
  item,
  cursorY,
  safeTopContinuation,
  safeBottom,
  outPages,
  startPageIdx,
  outInput,
}: {
  item: MeasuredItem
  cursorY: number
  safeTopContinuation: number
  safeBottom: number
  outPages: any[][]
  startPageIdx: number
  outInput: Record<string, any>
}) => {
  let pageIdx = startPageIdx
  let curY = cursorY
  const origSchema = item.schema
  const origName = origSchema.name
  const isRich = item.metrics.kind === 'richText'
  const lines = isRich ? item.metrics.wrappedRichLines : item.metrics.wrappedLines
  const ensurePage = (idx: number) => {
    while (outPages.length <= idx) outPages.push([])
    return outPages[idx]
  }

  let lineIdx = 0
  let chunkIdx = 0
  let lastEndY = curY

  while (lineIdx < lines.length) {
    let avail = safeBottom - curY
    const minNeed = isRich
      ? item.metrics.lineStepMm + SAFETY_RICHTEXT_MARGIN_MM
      : item.metrics.firstLineMm + SAFETY_TEXT_MARGIN_MM

    if (minNeed > avail + EPSILON && curY > safeTopContinuation + 2) {
      pageIdx++
      curY = safeTopContinuation
      avail = safeBottom - curY
    }

    const startLine = lineIdx
    let sliceH = 0
    while (lineIdx < lines.length) {
      const nextH = isRich
        ? (lineIdx - startLine + 1) * item.metrics.lineStepMm + SAFETY_RICHTEXT_MARGIN_MM
        : item.metrics.firstLineMm + (lineIdx - startLine) * item.metrics.otherLineMm + SAFETY_TEXT_MARGIN_MM
      if (nextH <= avail + EPSILON || lineIdx === startLine) {
        sliceH = nextH
        lineIdx++
      } else {
        break
      }
    }

    const targetPage = ensurePage(pageIdx)
    const chunkName = chunkIdx === 0 ? origName : `${origName}__cont_${chunkIdx}`
    const sliceLines = lines.slice(startLine, lineIdx)
    const chunkSchema = cloneDeep(origSchema)
    chunkSchema.name = chunkName
    chunkSchema.position = { ...chunkSchema.position, y: curY }
    chunkSchema.height = chunkIdx === 0 ? Math.max(origSchema.height, sliceH) : sliceH
    if (chunkIdx === 0 && lineIdx < lines.length) chunkSchema.height = sliceH

    if (isRich) {
      const chunkHtml = serializeRichLinesToHtml(sliceLines)
      chunkSchema.type = 'richText'
      chunkSchema.variables = []
      chunkSchema.text = chunkHtml
      chunkSchema.content = ''
      outInput[chunkName] = ''
    } else {
      const chunkText = sliceLines.join('\n')
      chunkSchema.type = 'text'
      delete chunkSchema.variables
      delete chunkSchema.text
      chunkSchema.content = chunkText
      outInput[chunkName] = chunkText
    }

    targetPage.push(chunkSchema)
    lastEndY = curY + sliceH

    if (lineIdx < lines.length) {
      pageIdx++
      curY = safeTopContinuation
    }
    chunkIdx++
  }

  return { pageIdx, cursorY: lastEndY }
}

export async function reflowTemplateForPdf(
  template: any,
  inputObj: Record<string, any> = {},
  fonts: Record<string, any> = {}
) {
  const cleanedTemplate = cloneDeep(template)
  const cleanInput: Record<string, any> = { ...(inputObj || {}) }

  for (const k of Object.keys(cleanInput)) {
    if (k.startsWith('TestTestLock')) delete cleanInput[k]
  }

  cleanedTemplate.schemas = (cleanedTemplate.schemas || []).map((page: any) =>
    Array.isArray(page) ? page.filter((s) => !(s?.name && s.name.startsWith('TestTestLock'))) : []
  )

  const geometry = await getPageGeometry(cleanedTemplate)
  const syntheticBlankBasePdf = {
    width: geometry.pageWidth,
    height: geometry.pageHeight,
    padding: geometry.padding,
  }
  const tableCache = new Map<string | number, unknown>()

  let anyOverflow = false
  const pagesMeasured: MeasuredItem[][] = []

  for (let p = 0; p < cleanedTemplate.schemas.length; p++) {
    const pageSchemas = cleanedTemplate.schemas[p] || []
    const measuredList: MeasuredItem[] = []

    for (let idx = 0; idx < pageSchemas.length; idx++) {
      const schema = pageSchemas[idx]
      if (!schema || typeof schema.position !== 'object') continue
      const rawValue = Object.prototype.hasOwnProperty.call(cleanInput, schema.name)
        ? cleanInput[schema.name]
        : schema.content
      const metrics = await measureItem(schema, rawValue, fonts, syntheticBlankBasePdf, tableCache)

      const origX = Number(schema.position.x) || 0
      const origY = Number(schema.position.y) || 0
      const origW = Number(schema.width) || 0
      const origH = Number(schema.height) || 0

      if (metrics.kind === 'table' && metrics.wrappedAny) {
        const wrappedJson = JSON.stringify(metrics.bodyRows)
        schema.content = wrappedJson
        if (Object.prototype.hasOwnProperty.call(cleanInput, schema.name)) {
          cleanInput[schema.name] = wrappedJson
        }
        anyOverflow = true
      }
      if (metrics.newHeight > origH + EPSILON) {
        anyOverflow = true
      }
      if (metrics.kind === 'table' && origY + metrics.exactHeight > geometry.safeBottom + EPSILON) {
        anyOverflow = true
      }

      measuredList.push({
        schema,
        origIndex: idx,
        origX,
        origY,
        origWidth: origW,
        origHeight: origH,
        origRight: origX + origW,
        origBottom: origY + origH,
        newHeight: metrics.newHeight,
        metrics,
      })
    }

    pagesMeasured.push(measuredList)
  }

  if (!anyOverflow) {
    return { template: cleanedTemplate, input: cleanInput }
  }

  const outPages: any[][] = []
  const outInput = { ...cleanInput }

  for (let designPageIdx = 0; designPageIdx < pagesMeasured.length; designPageIdx++) {
    const measuredList = pagesMeasured[designPageIdx]
    const bands = buildRowBands(measuredList)

    if (bands.length === 0) {
      outPages.push([])
      continue
    }

    let currentPageIdx = outPages.length
    outPages.push([])
    let currentSafeTop = designPageIdx === 0 ? geometry.safeTopPage0 : geometry.safeTopContinuation
    let cursorY = Math.max(currentSafeTop, bands[0].origTop)
    let hasDisplaced = false

    for (let b = 0; b < bands.length; b++) {
      const band = bands[b]
      const prevBand = b > 0 ? bands[b - 1] : null
      const nextBand = b < bands.length - 1 ? bands[b + 1] : null

      if (prevBand) {
        const origGap = band.origTop - prevBand.origBottom
        const gap = prevBand.grew || hasDisplaced ? Math.max(2.5, origGap) : origGap
        const naturalY = hasDisplaced ? cursorY + gap : Math.max(band.origTop, cursorY + gap)
        if (naturalY > band.origTop + EPSILON || hasDisplaced) {
          hasDisplaced = true
        }
        cursorY = naturalY
      } else {
        cursorY = Math.max(currentSafeTop, band.origTop)
      }

      if (band.grew) {
        hasDisplaced = true
      }

      if (band.keepWithNext && nextBand) {
        const gapToNext = Math.max(2.5, nextBand.origTop - band.origBottom)
        const firstUnitH = getNextBandFirstUnitHeight(nextBand)
        if (
          cursorY + band.newHeight + gapToNext + firstUnitH > geometry.safeBottom + EPSILON &&
          cursorY > currentSafeTop + 2
        ) {
          currentPageIdx++
          outPages.push([])
          currentSafeTop = geometry.safeTopContinuation
          cursorY = currentSafeTop
          hasDisplaced = true
        }
      }

      const fitsCurrentPage = cursorY + band.newHeight <= geometry.safeBottom + EPSILON

      if (fitsCurrentPage) {
        const targetPage = outPages[currentPageIdx]
        for (const c of band.containers) {
          const growth = Math.max(0, band.newHeight - band.origHeight)
          targetPage.push(cloneSchemaForPlacement(c, cursorY + (c.origY - band.origTop), c.origHeight + growth))
        }
        for (const item of band.items) {
          const placedHeight = item.metrics.kind === 'table' ? item.metrics.exactHeight : item.newHeight
          const placed = cloneSchemaForPlacement(item, cursorY + (item.origY - band.origTop), placedHeight)
          if (placed.type === 'table') {
            placed.repeatHead = false
            delete placed.__bodyRange
            delete placed.__isSplit
          }
          targetPage.push(placed)
        }
        cursorY += band.newHeight
        continue
      }

      const tableItem = band.items.find((it) => it.metrics.kind === 'table')
      if (tableItem) {
        const res = splitTableBandAcrossPages({
          band,
          tableItem,
          cursorY,
          safeTopContinuation: geometry.safeTopContinuation,
          safeBottom: geometry.safeBottom,
          outPages,
          startPageIdx: currentPageIdx,
          outInput,
        })
        currentPageIdx = res.pageIdx
        currentSafeTop = geometry.safeTopContinuation
        cursorY = res.cursorY
        hasDisplaced = true
        continue
      }

      const singleLongText =
        band.items.length === 1 &&
        (band.items[0].metrics.kind === 'text' || band.items[0].metrics.kind === 'richText') &&
        band.newHeight > geometry.safeBottom - geometry.safeTopContinuation + EPSILON
          ? band.items[0]
          : null

      if (singleLongText) {
        const res = splitLongTextItemAcrossPages({
          item: singleLongText,
          cursorY,
          safeTopContinuation: geometry.safeTopContinuation,
          safeBottom: geometry.safeBottom,
          outPages,
          startPageIdx: currentPageIdx,
          outInput,
        })
        currentPageIdx = res.pageIdx
        currentSafeTop = geometry.safeTopContinuation
        cursorY = res.cursorY
        hasDisplaced = true
        continue
      }

      if (cursorY > currentSafeTop + 2) {
        currentPageIdx++
        outPages.push([])
        currentSafeTop = geometry.safeTopContinuation
        cursorY = currentSafeTop
        hasDisplaced = true
      }

      const targetPage = outPages[currentPageIdx]
      for (const c of band.containers) {
        const growth = Math.max(0, band.newHeight - band.origHeight)
        targetPage.push(cloneSchemaForPlacement(c, cursorY + (c.origY - band.origTop), c.origHeight + growth))
      }
      for (const item of band.items) {
        const placedHeight = item.metrics.kind === 'table' ? item.metrics.exactHeight : item.newHeight
        const placed = cloneSchemaForPlacement(item, cursorY + (item.origY - band.origTop), placedHeight)
        if (placed.type === 'table') {
          placed.repeatHead = false
          delete placed.__bodyRange
          delete placed.__isSplit
        }
        targetPage.push(placed)
      }
      cursorY += band.newHeight
    }
  }

  cleanedTemplate.schemas = outPages

  if (!geometry.isBlank && geometry.pdfDoc && outPages.length > geometry.basePdfPageCount) {
    const extraCount = outPages.length - geometry.basePdfPageCount
    const templatePageIdx = geometry.basePdfPageCount - 1
    for (let i = 0; i < extraCount; i++) {
      const [copiedPage] = await geometry.pdfDoc.copyPages(geometry.pdfDoc, [templatePageIdx])
      geometry.pdfDoc.addPage(copiedPage)
    }
    const updatedBytes = await geometry.pdfDoc.save()
    cleanedTemplate.basePdf = `data:application/pdf;base64,${uint8ToBase64(updatedBytes)}`
  }

  return { template: cleanedTemplate, input: outInput }
}

/**
 * Reflujo en vivo para el Designer de @pdfme/ui:
 * - Expande las cajas que desbordan contenido (acotadas al área imprimible).
 * - Empuja hacia abajo las franjas siguientes respetando columnas lado a lado y contenedores.
 * - Si una franja excede el margen inferior en un BlankPdf, la mueve limpia a la página siguiente
 *   sin duplicar ni renombrar campos existentes.
 */
export async function reflowEditorSchemas(
  template: any,
  fonts: Record<string, any> = {}
): Promise<{ template: any; changed: boolean }> {
  if (!template || !Array.isArray(template.schemas)) {
    return { template, changed: false }
  }

  const nextTemplate = cloneDeep(template)
  const geometry = await getPageGeometry(nextTemplate)
  const syntheticBlankBasePdf = {
    width: geometry.pageWidth,
    height: geometry.pageHeight,
    padding: geometry.padding,
  }
  const tableCache = new Map<string | number, unknown>()
  const maxPrintableHeight = Math.max(20, geometry.safeBottom - geometry.safeTopContinuation)

  const measureEditorPage = async (pageSchemas: any[], isFirstPage: boolean): Promise<MeasuredItem[]> => {
    const measured: MeasuredItem[] = []
    const pageMaxH = isFirstPage
      ? Math.max(20, geometry.safeBottom - geometry.safeTopPage0)
      : maxPrintableHeight

    for (let idx = 0; idx < pageSchemas.length; idx++) {
      const schema = pageSchemas[idx]
      if (!schema || typeof schema.position !== 'object') continue
      if (schema.name?.startsWith('TestTestLock')) continue

      const metrics = await measureItem(schema, schema.content, fonts, syntheticBlankBasePdf, tableCache)
      if (metrics.kind === 'table' && metrics.wrappedAny) {
        schema.content = JSON.stringify(metrics.bodyRows)
      }
      const origX = Number(schema.position.x) || 0
      const origY = Number(schema.position.y) || 0
      const origW = Number(schema.width) || 0
      const origH = Number(schema.height) || 0
      const cappedNewHeight = Math.min(pageMaxH, Math.max(origH, metrics.newHeight))

      measured.push({
        schema,
        origIndex: idx,
        origX,
        origY,
        origWidth: origW,
        origHeight: origH,
        origRight: origX + origW,
        origBottom: origY + origH,
        newHeight: cappedNewHeight,
        metrics,
      })
    }
    return measured
  }

  const workingPages: any[][] = nextTemplate.schemas.map((p: any) => (Array.isArray(p) ? p : []))

  for (let pageIdx = 0; pageIdx < workingPages.length; pageIdx++) {
    const pageSchemas = workingPages[pageIdx]
    const measuredList = await measureEditorPage(pageSchemas, pageIdx === 0)
    if (measuredList.length === 0) continue

    const bands = buildRowBands(measuredList)
    const currentSafeTop = pageIdx === 0 ? geometry.safeTopPage0 : geometry.safeTopContinuation

    let hasOverlapOrGrowth = false
    for (let b = 0; b < bands.length; b++) {
      if (bands[b].grew || bands[b].items.some((it) => it.metrics?.wrappedAny)) {
        hasOverlapOrGrowth = true
        break
      }
      if (b > 0 && bands[b].origTop < bands[b - 1].origBottom - EPSILON) {
        hasOverlapOrGrowth = true
        break
      }
      if (geometry.isBlank && bands[b].origTop + bands[b].newHeight > geometry.safeBottom + EPSILON) {
        hasOverlapOrGrowth = true
        break
      }
    }

    if (!hasOverlapOrGrowth) continue

    const stayItems: any[] = []
    const overflowBands: RowBand[] = []
    let cursorY = Math.max(currentSafeTop, bands[0].origTop)
    let hasDisplaced = false

    for (let b = 0; b < bands.length; b++) {
      const band = bands[b]
      const prevBand = b > 0 ? bands[b - 1] : null
      const nextBand = b < bands.length - 1 ? bands[b + 1] : null

      if (prevBand) {
        const origGap = band.origTop - prevBand.origBottom
        const gap = prevBand.grew || hasDisplaced || origGap < 0 ? Math.max(3, origGap) : origGap
        const naturalY = hasDisplaced ? cursorY + gap : Math.max(band.origTop, cursorY + gap)
        if (naturalY > band.origTop + EPSILON || hasDisplaced) hasDisplaced = true
        cursorY = naturalY
      } else {
        cursorY = Math.max(currentSafeTop, band.origTop)
      }

      if (band.grew) hasDisplaced = true

      const shouldPushKeepWithNext =
        geometry.isBlank &&
        band.keepWithNext &&
        nextBand &&
        cursorY > currentSafeTop + 2 &&
        cursorY + band.newHeight + Math.max(3, nextBand.origTop - band.origBottom) + getNextBandFirstUnitHeight(nextBand) >
          geometry.safeBottom + EPSILON

      const overflowsBottom =
        geometry.isBlank &&
        cursorY + band.newHeight > geometry.safeBottom + EPSILON &&
        cursorY > currentSafeTop + 2

      if (shouldPushKeepWithNext || overflowsBottom) {
        for (let k = b; k < bands.length; k++) {
          overflowBands.push(bands[k])
        }
        break
      }

      for (const c of band.containers) {
        const growth = Math.max(0, band.newHeight - band.origHeight)
        stayItems.push(cloneSchemaForPlacement(c, cursorY + (c.origY - band.origTop), c.origHeight + growth))
      }
      for (const item of band.items) {
        stayItems.push(cloneSchemaForPlacement(item, cursorY + (item.origY - band.origTop), item.newHeight))
      }
      cursorY += band.newHeight
    }

    workingPages[pageIdx] = stayItems

    if (overflowBands.length > 0 && geometry.isBlank) {
      if (!workingPages[pageIdx + 1]) workingPages[pageIdx + 1] = []
      const movedSchemas: any[] = []
      let moveY = geometry.safeTopContinuation

      for (let m = 0; m < overflowBands.length; m++) {
        const ob = overflowBands[m]
        if (m > 0) {
          const origGap = ob.origTop - overflowBands[m - 1].origBottom
          moveY += Math.max(3, origGap)
        }
        for (const c of ob.containers) {
          const growth = Math.max(0, ob.newHeight - ob.origHeight)
          movedSchemas.push(cloneSchemaForPlacement(c, moveY + (c.origY - ob.origTop), c.origHeight + growth))
        }
        for (const item of ob.items) {
          movedSchemas.push(cloneSchemaForPlacement(item, moveY + (item.origY - ob.origTop), item.newHeight))
        }
        moveY += ob.newHeight
      }

      const existingNext = workingPages[pageIdx + 1]
      if (existingNext.length > 0) {
        const shiftDelta = Math.max(0, moveY + 4 - Math.min(...existingNext.map((s) => Number(s?.position?.y) || 0)))
        if (shiftDelta > 0) {
          for (const ex of existingNext) {
            if (ex?.position) {
              ex.position = { ...ex.position, y: (Number(ex.position.y) || 0) + shiftDelta }
            }
          }
        }
      }
      workingPages[pageIdx + 1] = [...movedSchemas, ...existingNext]
    }
  }

  nextTemplate.schemas = workingPages

  let changed = nextTemplate.schemas.length !== template.schemas.length
  if (!changed) {
    for (let p = 0; p < nextTemplate.schemas.length && !changed; p++) {
      const a = template.schemas[p] || []
      const b = nextTemplate.schemas[p] || []
      if (a.length !== b.length) {
        changed = true
        break
      }
      for (let i = 0; i < b.length; i++) {
        const orig = a.find((x: any) => x?.name === b[i]?.name)
        if (!orig) {
          changed = true
          break
        }
        if (
          Math.abs((Number(orig.position?.y) || 0) - (Number(b[i].position?.y) || 0)) > 0.2 ||
          Math.abs((Number(orig.height) || 0) - (Number(b[i].height) || 0)) > 0.2 ||
          orig.content !== b[i].content
        ) {
          changed = true
          break
        }
      }
    }
  }

  return { template: changed ? nextTemplate : template, changed }
}
