/**
 * Strict allowlist DOM sanitizer for untrusted SVG payloads rendered as standalone
 * `image/svg+xml` documents.
 * Reconstructs every permitted attribute under its canonical SVG XML name (eliminating
 * mixed-case XML vs HTML5 collisions), flattens `<title>`/`<desc>` integration points,
 * converts CDATA to plain text, strips unsafe CSS/URLs/handlers, prunes recursive/DAG `<use>`
 * amplification, and passes an HTML5 round-trip check as defense-in-depth.
 */

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink'
const MAX_SVG_NODES = 2500
const MAX_SVG_USE_NODES = 64

const CANONICAL_TAGS = new Map<string, string>(
  Object.entries({
    svg: 'svg',
    g: 'g',
    defs: 'defs',
    symbol: 'symbol',
    clippath: 'clipPath',
    mask: 'mask',
    lineargradient: 'linearGradient',
    radialgradient: 'radialGradient',
    stop: 'stop',
    pattern: 'pattern',
    title: 'title',
    desc: 'desc',
    path: 'path',
    rect: 'rect',
    circle: 'circle',
    ellipse: 'ellipse',
    line: 'line',
    polyline: 'polyline',
    polygon: 'polygon',
    text: 'text',
    tspan: 'tspan',
    textpath: 'textPath',
    marker: 'marker',
    filter: 'filter',
    fegaussianblur: 'feGaussianBlur',
    fedropshadow: 'feDropShadow',
    feoffset: 'feOffset',
    feblend: 'feBlend',
    fecolormatrix: 'feColorMatrix',
    femerge: 'feMerge',
    femergenode: 'feMergeNode',
    use: 'use',
  }),
)

const TEXT_ONLY_TAGS = new Set(['title', 'desc'])

const ALLOWED_HREF_TAGS = new Set([
  'use',
  'textpath',
  'lineargradient',
  'radialgradient',
  'pattern',
])

/** Maps lowercase attribute name -> canonical SVG XML attribute name (Map avoids prototype collisions). */
const CANONICAL_ATTRS = new Map<string, string>(
  Object.entries({
    id: 'id',
    class: 'class',
    viewbox: 'viewBox',
    width: 'width',
    height: 'height',
    x: 'x',
    y: 'y',
    x1: 'x1',
    y1: 'y1',
    x2: 'x2',
    y2: 'y2',
    cx: 'cx',
    cy: 'cy',
    r: 'r',
    rx: 'rx',
    ry: 'ry',
    dx: 'dx',
    dy: 'dy',
    d: 'd',
    points: 'points',
    transform: 'transform',
    fill: 'fill',
    'fill-opacity': 'fill-opacity',
    'fill-rule': 'fill-rule',
    stroke: 'stroke',
    'stroke-width': 'stroke-width',
    'stroke-opacity': 'stroke-opacity',
    'stroke-linecap': 'stroke-linecap',
    'stroke-linejoin': 'stroke-linejoin',
    'stroke-dasharray': 'stroke-dasharray',
    'stroke-dashoffset': 'stroke-dashoffset',
    'stroke-miterlimit': 'stroke-miterlimit',
    opacity: 'opacity',
    color: 'color',
    'font-family': 'font-family',
    'font-size': 'font-size',
    'font-weight': 'font-weight',
    'font-style': 'font-style',
    'text-anchor': 'text-anchor',
    'dominant-baseline': 'dominant-baseline',
    'alignment-baseline': 'alignment-baseline',
    'letter-spacing': 'letter-spacing',
    'word-spacing': 'word-spacing',
    offset: 'offset',
    'stop-color': 'stop-color',
    'stop-opacity': 'stop-opacity',
    gradientunits: 'gradientUnits',
    gradienttransform: 'gradientTransform',
    spreadmethod: 'spreadMethod',
    patternunits: 'patternUnits',
    patterntransform: 'patternTransform',
    'clip-path': 'clip-path',
    'clip-rule': 'clip-rule',
    mask: 'mask',
    filter: 'filter',
    'marker-start': 'marker-start',
    'marker-mid': 'marker-mid',
    'marker-end': 'marker-end',
    markerwidth: 'markerWidth',
    markerheight: 'markerHeight',
    refx: 'refX',
    refy: 'refY',
    orient: 'orient',
    markerunits: 'markerUnits',
    preserveaspectratio: 'preserveAspectRatio',
    xmlns: 'xmlns',
    'xmlns:xlink': 'xmlns:xlink',
    role: 'role',
    'aria-label': 'aria-label',
    'aria-hidden': 'aria-hidden',
    stddeviation: 'stdDeviation',
    in: 'in',
    in2: 'in2',
    mode: 'mode',
    result: 'result',
    values: 'values',
    type: 'type',
    'flood-color': 'flood-color',
    'flood-opacity': 'flood-opacity',
    style: 'style',
    href: 'href',
    'xlink:href': 'xlink:href',
    startoffset: 'startOffset',
  }),
)

const ALLOWED_STYLE_PROPS = new Set([
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'word-spacing',
  'display',
  'visibility',
  'max-width',
  'min-width',
  'width',
  'height',
  'transform',
  'transform-origin',
  'stop-color',
  'stop-opacity',
  'clip-path',
  'mask',
  'filter',
  'marker-start',
  'marker-mid',
  'marker-end',
  'rx',
  'ry',
])

const LOCAL_FRAGMENT_PATTERN = /^#[A-Za-z_][\w.-]*$/u
const SCOPED_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{2,80}$/u
const UNSAFE_VALUE_PATTERN =
  /(?:[\\<>]|javascript:|vbscript:|data:|expression\s*\(|(?:-webkit-)?image-set\s*\(|@import|@font-face|@charset|@namespace|-moz-binding|behavior\s*:)/iu
const URL_CALL_PATTERN = /url\s*\(\s*([^)]*)\)/giu

function hasUnsafeUrlReference(value: string): boolean {
  if (UNSAFE_VALUE_PATTERN.test(value)) return true
  for (const match of value.matchAll(URL_CALL_PATTERN)) {
    const inner = (match[1] ?? '').trim().replace(/^['"]|['"]$/gu, '')
    if (!LOCAL_FRAGMENT_PATTERN.test(inner)) return true
  }
  return false
}

function sanitizeDeclarations(rawDecls: string): string | undefined {
  const withoutComments = rawDecls.replace(/\/\*[\s\S]*?\*\//gu, '')
  if (hasUnsafeUrlReference(withoutComments)) return undefined
  const kept: string[] = []
  for (const declaration of withoutComments.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon <= 0) continue
    const prop = declaration.slice(0, colon).trim().toLowerCase()
    const val = declaration.slice(colon + 1).trim()
    if (!prop || !val || !ALLOWED_STYLE_PROPS.has(prop)) continue
    if (hasUnsafeUrlReference(val)) continue
    kept.push(`${prop}: ${val}`)
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

/**
 * Sanitizes Mermaid-generated `<style>` blocks by keeping ONLY flat selector rules strictly
 * scoped to `#<scopeId>` and allowing only safe SVG presentation properties.
 */
function sanitizeScopedStyleCss(rawCss: string, scopeId: string): string | undefined {
  if (!SCOPED_ID_PATTERN.test(scopeId)) return undefined
  const withoutComments = rawCss.replace(/\/\*[\s\S]*?\*\//gu, '')
  const prefix = `#${scopeId}`
  const keptRules: string[] = []
  const rulePattern = /([^{}@]+)\{([^{}]*)\}/gu
  for (const match of withoutComments.matchAll(rulePattern)) {
    const rawSelectors = (match[1] ?? '').trim()
    const rawBody = (match[2] ?? '').trim()
    if (!rawSelectors || !rawBody) continue
    const validSelectors = rawSelectors
      .split(',')
      .map((selector) => selector.trim())
      .filter(
        (selector) =>
          selector === prefix ||
          selector.startsWith(`${prefix} `) ||
          selector.startsWith(`${prefix}.`) ||
          selector.startsWith(`${prefix}:`) ||
          selector.startsWith(`${prefix}>`) ||
          selector.startsWith(`${prefix}[`),
      )
      .filter((selector) => !/[<>\\]/u.test(selector))
    if (validSelectors.length === 0) continue
    const safeBody = sanitizeDeclarations(rawBody)
    if (!safeBody) continue
    keptRules.push(`${validSelectors.join(', ')} { ${safeBody} }`)
  }
  return keptRules.length > 0 ? keptRules.join('\n') : undefined
}

interface SanitizeCounters {
  doc: Document
  nodes: number
  uses: number
  overflow: boolean
  usesXlink: boolean
  allowScopedStyleForId?: string | undefined
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE
}

function removeAllAttributes(element: Element): Attr[] {
  const snapshot = Array.from(element.attributes)
  for (const attr of snapshot) {
    if (attr.namespaceURI) {
      element.removeAttributeNS(attr.namespaceURI, attr.localName)
    }
    element.removeAttribute(attr.name)
  }
  return snapshot
}

function sanitizeElement(element: Element, counters: SanitizeCounters): void {
  if (counters.overflow) {
    element.remove()
    return
  }
  counters.nodes += 1
  if (counters.nodes > MAX_SVG_NODES) {
    counters.overflow = true
    element.remove()
    return
  }

  const tag = element.localName.toLowerCase()
  if (tag === 'style' && counters.allowScopedStyleForId && element.localName === 'style') {
    removeAllAttributes(element)
    const cleanedCss = sanitizeScopedStyleCss(
      element.textContent ?? '',
      counters.allowScopedStyleForId,
    )
    if (!cleanedCss) {
      element.remove()
      return
    }
    element.textContent = cleanedCss
    return
  }

  const canonicalTag = CANONICAL_TAGS.get(tag)
  if (!canonicalTag || element.localName !== canonicalTag) {
    element.remove()
    return
  }

  if (tag === 'use') {
    counters.uses += 1
    if (counters.uses > MAX_SVG_USE_NODES) {
      element.remove()
      return
    }
  }

  // Strip every attribute first and rebuild strictly under canonical SVG XML names so
  // mixed-case attributes (e.g. `STYLE` + `style`) cannot collide or survive HTML5 folding.
  const rawAttributes = removeAllAttributes(element)
  const keptAttrs = new Map<string, string>()

  for (const attr of rawAttributes) {
    const lower = attr.name.toLowerCase()
    const value = attr.value.trim()
    if (lower.startsWith('on')) continue
    const canonical = CANONICAL_ATTRS.get(lower)
    if (!canonical) continue

    if (lower === 'xmlns') {
      if (value === SVG_NAMESPACE) keptAttrs.set('xmlns', SVG_NAMESPACE)
      continue
    }
    if (lower === 'xmlns:xlink') {
      if (value === XLINK_NAMESPACE) keptAttrs.set('xmlns:xlink', XLINK_NAMESPACE)
      continue
    }
    if (lower === 'href' || lower === 'xlink:href') {
      if (!ALLOWED_HREF_TAGS.has(tag) || !LOCAL_FRAGMENT_PATTERN.test(value)) continue
      if (canonical === 'xlink:href') counters.usesXlink = true
      keptAttrs.set(canonical, value)
      continue
    }
    if (lower === 'style') {
      const cleaned = sanitizeDeclarations(value)
      if (!cleaned) continue
      const existing = keptAttrs.get('style')
      keptAttrs.set('style', existing ? `${existing}; ${cleaned}` : cleaned)
      continue
    }
    if (hasUnsafeUrlReference(value)) continue
    keptAttrs.set(canonical, value)
  }

  for (const [name, value] of keptAttrs) {
    if (name === 'xlink:href') {
      element.setAttributeNS(XLINK_NAMESPACE, 'xlink:href', value)
    } else if (name === 'xmlns' || name === 'xmlns:xlink') {
      element.setAttributeNS('http://www.w3.org/2000/xmlns/', name, value)
    } else {
      element.setAttribute(name, value)
    }
  }

  // HTML5 §13.2.6 treats SVG <title> and <desc> as HTML integration points.
  // Flatten them to plain text so no child element or CDATA section can trigger mXSS.
  if (TEXT_ONLY_TAGS.has(tag)) {
    element.textContent = element.textContent ?? ''
    return
  }

  for (const child of Array.from(element.childNodes)) {
    if (isElementNode(child)) {
      sanitizeElement(child, counters)
    } else if (child.nodeType === Node.CDATA_SECTION_NODE) {
      child.replaceWith(counters.doc.createTextNode(child.textContent ?? ''))
    } else if (child.nodeType !== Node.TEXT_NODE) {
      child.remove()
    }
  }
}

/**
 * Prevent recursive or exponential DAG `<use>` clones (SVG Billion Laughs):
 * every `<use>` may only reference an existing element that is not an ancestor/self
 * and whose subtree contains no `<use>` descendants.
 */
function pruneUnsafeUseReferences(root: Element): void {
  const byId = new Map<string, Element>()
  const allElements = [root, ...Array.from(root.getElementsByTagName('*'))]
  for (const el of allElements) {
    const id = el.getAttribute('id')
    if (id && !byId.has(id)) byId.set(id, el)
  }

  const useElements = allElements.filter((el) => el.localName.toLowerCase() === 'use')
  for (const useEl of useElements) {
    const href = (
      useEl.getAttribute('href') ??
      useEl.getAttributeNS(XLINK_NAMESPACE, 'href') ??
      useEl.getAttribute('xlink:href') ??
      ''
    ).trim()
    if (!LOCAL_FRAGMENT_PATTERN.test(href)) {
      useEl.remove()
      continue
    }
    const target = byId.get(href.slice(1))
    if (!target || target === useEl || target.contains(useEl)) {
      useEl.remove()
      continue
    }
    const hasNestedUse = Array.from(target.getElementsByTagName('*')).some(
      (desc) => desc.localName.toLowerCase() === 'use',
    )
    if (target.localName.toLowerCase() === 'use' || hasNestedUse) {
      useEl.remove()
    }
  }
}

/**
 * Round-trip check through the HTML5 parser as defense-in-depth to verify no XML-vs-HTML5
 * differential can introduce non-SVG elements or unpermitted `<style>` blocks.
 */
function passesHtml5RoundTripCheck(serialized: string, allowStyle: boolean): boolean {
  const htmlDoc = new DOMParser().parseFromString(serialized, 'text/html')
  if (htmlDoc.body.children.length !== 1) return false
  const root = htmlDoc.body.firstElementChild
  if (!root || root.namespaceURI !== SVG_NAMESPACE || root.localName.toLowerCase() !== 'svg') {
    return false
  }
  const descendants = Array.from(root.getElementsByTagName('*'))
  for (const el of descendants) {
    if (el.namespaceURI !== SVG_NAMESPACE) return false
    const tag = el.localName.toLowerCase()
    if (tag === 'style') {
      if (!allowStyle) return false
      continue
    }
    if (!CANONICAL_TAGS.has(tag)) return false
  }
  return true
}

function applyStandaloneDimensions(root: Element): void {
  const viewBox = root.getAttribute('viewBox')
  if (!viewBox) return
  const parts = viewBox
    .trim()
    .split(/[\s,]+/u)
    .map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return
  const vbWidth = parts[2]!
  const vbHeight = parts[3]!
  if (vbWidth <= 0 || vbHeight <= 0) return

  const widthAttr = root.getAttribute('width')?.trim() ?? ''
  const heightAttr = root.getAttribute('height')?.trim() ?? ''
  if (!widthAttr || widthAttr.endsWith('%')) {
    root.setAttribute('width', String(Math.ceil(vbWidth)))
  }
  if (!heightAttr || heightAttr.endsWith('%')) {
    root.setAttribute('height', String(Math.ceil(vbHeight)))
  }
}

function extractRootAccessibleTitle(root: Element): string | undefined {
  const ariaLabel = root.getAttribute('aria-label')?.trim()
  if (ariaLabel) return ariaLabel.slice(0, 200)
  for (const child of Array.from(root.children)) {
    if (child.localName === 'title') {
      const text = child.textContent?.trim()
      if (text) return text.slice(0, 200)
    }
  }
  return undefined
}

export function svgMarkupToDataUrl(sanitizedSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`
}

export interface SanitizeSvgOptions {
  /**
   * Only set for internally generated Mermaid diagrams: allows `<style>` rules strictly scoped to
   * `#<id>` and restricted to safe SVG presentation properties. Never pass for raw user/model SVG.
   */
  allowScopedStyleForId?: string | undefined
  /**
   * Explicit theme color injected on root `<svg>` so standalone `image/svg+xml` `<img>` documents
   * resolve `currentColor` consistently in light and dark modes.
   */
  theme?: 'light' | 'dark' | undefined
}

export interface SanitizedSvgDocument {
  markup: string
  dataUrl: string
  title?: string | undefined
}

export function sanitizeSvgDocument(
  rawSvg: string,
  options?: SanitizeSvgOptions,
): SanitizedSvgDocument | null {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return null
  const trimmed = rawSvg.trim()
  if (!trimmed) return null
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(trimmed, 'image/svg+xml')
    if (doc.querySelector('parsererror')) return null
    const root = doc.documentElement
    if (!root || root.localName !== 'svg') return null

    const counters: SanitizeCounters = {
      doc,
      nodes: 0,
      uses: 0,
      overflow: false,
      usesXlink: false,
      allowScopedStyleForId: options?.allowScopedStyleForId,
    }
    sanitizeElement(root, counters)
    if (counters.overflow) return null
    pruneUnsafeUseReferences(root)

    if (!root.getAttribute('xmlns')) {
      root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', SVG_NAMESPACE)
    }
    if (counters.usesXlink && !root.getAttribute('xmlns:xlink')) {
      root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:xlink', XLINK_NAMESPACE)
    }
    applyStandaloneDimensions(root)

    const themeColor =
      options?.theme === 'light' ? '#0a0d12' : options?.theme === 'dark' ? '#f2f7fb' : undefined
    const existingStyle = root.getAttribute('style')
    const styleParts = [
      ...(themeColor ? [`color: ${themeColor}`] : []),
      ...(existingStyle ? [existingStyle] : []),
      'max-width: 100%; height: auto; display: block;',
    ]
    root.setAttribute('style', styleParts.join('; '))

    const title = extractRootAccessibleTitle(root)
    const serialized = new XMLSerializer().serializeToString(root)
    if (!passesHtml5RoundTripCheck(serialized, Boolean(options?.allowScopedStyleForId))) {
      return null
    }
    return {
      markup: serialized,
      dataUrl: svgMarkupToDataUrl(serialized),
      ...(title ? { title } : {}),
    }
  } catch {
    return null
  }
}

export function sanitizeSvgMarkup(rawSvg: string, options?: SanitizeSvgOptions): string | null {
  return sanitizeSvgDocument(rawSvg, options)?.markup ?? null
}
