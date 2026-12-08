/**
 * Strict allowlist DOM sanitizer for untrusted SVG payloads rendered inline.
 * Strips `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, `<style>`,
 * `<animate*>`, `<a>`, `<image>`, all `on*` handlers, unsafe CSS `url(...)`/`image-set(...)`,
 * CSS escape smuggling, layout/overlay positioning, XML CDATASection/HTML5 integration-point
 * mXSS payloads, recursive/DAG `<use>` amplification, and any non-local `href` / `xlink:href`.
 */

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
const MAX_SVG_NODES = 2500
const MAX_SVG_USE_NODES = 64

const ALLOWED_TAGS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'stop',
  'pattern',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textpath',
  'marker',
  'filter',
  'fegaussianblur',
  'fedropshadow',
  'feoffset',
  'feblend',
  'fecolormatrix',
  'femerge',
  'femergenode',
  'use',
])

const TEXT_ONLY_TAGS = new Set(['title', 'desc'])

const ALLOWED_HREF_TAGS = new Set([
  'use',
  'textpath',
  'lineargradient',
  'radialgradient',
  'pattern',
])

const ALLOWED_ATTRS = new Set([
  'id',
  'class',
  'viewbox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'd',
  'points',
  'transform',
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
  'stroke-miterlimit',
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
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientunits',
  'gradienttransform',
  'spreadmethod',
  'patternunits',
  'patterntransform',
  'clip-path',
  'clip-rule',
  'mask',
  'filter',
  'marker-start',
  'marker-mid',
  'marker-end',
  'markerwidth',
  'markerheight',
  'refx',
  'refy',
  'orient',
  'markerunits',
  'preserveaspectratio',
  'xmlns',
  'xmlns:xlink',
  'role',
  'aria-label',
  'aria-hidden',
  'stddeviation',
  'in',
  'in2',
  'mode',
  'result',
  'values',
  'type',
  'flood-color',
  'flood-opacity',
  'style',
  'href',
  'xlink:href',
  'startoffset',
])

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
  allowScopedStyleForId?: string | undefined
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE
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
  if (tag === 'style' && counters.allowScopedStyleForId) {
    for (const attr of Array.from(element.attributes)) {
      element.removeAttribute(attr.name)
    }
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

  if (!ALLOWED_TAGS.has(tag)) {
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

  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase()
    const value = attr.value.trim()
    if (name.startsWith('on') || !ALLOWED_ATTRS.has(name)) {
      element.removeAttribute(attr.name)
      continue
    }
    if (name === 'href' || name === 'xlink:href') {
      if (!ALLOWED_HREF_TAGS.has(tag) || !LOCAL_FRAGMENT_PATTERN.test(value)) {
        element.removeAttribute(attr.name)
      }
      continue
    }
    if (name === 'style') {
      const cleaned = sanitizeDeclarations(value)
      if (cleaned) element.setAttribute('style', cleaned)
      else element.removeAttribute(attr.name)
      continue
    }
    if (hasUnsafeUrlReference(value)) {
      element.removeAttribute(attr.name)
    }
  }

  // HTML5 §13.2.6 treats SVG <title> and <desc> as HTML integration points.
  // Flatten them to plain text so no child element or CDATA section can trigger mXSS.
  if (TEXT_ONLY_TAGS.has(tag)) {
    const plainText = element.textContent ?? ''
    element.textContent = plainText
    return
  }

  for (const child of Array.from(element.childNodes)) {
    if (isElementNode(child)) {
      sanitizeElement(child, counters)
    } else if (child.nodeType === Node.CDATA_SECTION_NODE) {
      // Never emit raw <![CDATA[...]]> across the XML -> HTML5 innerHTML boundary.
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
    const href = (useEl.getAttribute('href') ?? useEl.getAttribute('xlink:href') ?? '').trim()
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
 * Round-trip check through the HTML5 parser to guarantee no XML-vs-HTML5 parsing differential
 * (mXSS) can introduce non-SVG namespace elements or unpermitted `<style>` elements.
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
    if (!ALLOWED_TAGS.has(tag)) return false
  }
  return true
}

export interface SanitizeSvgOptions {
  /**
   * Only set for internally generated Mermaid diagrams: allows `<style>` rules strictly scoped to
   * `#<id>` and restricted to safe SVG presentation properties. Never pass for raw user/model SVG.
   */
  allowScopedStyleForId?: string | undefined
}

export function sanitizeSvgMarkup(rawSvg: string, options?: SanitizeSvgOptions): string | null {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return null
  const trimmed = rawSvg.trim()
  if (!trimmed) return null
  const parser = new DOMParser()
  const doc = parser.parseFromString(trimmed, 'image/svg+xml')
  if (doc.querySelector('parsererror')) return null
  const root = doc.documentElement
  if (!root || root.localName.toLowerCase() !== 'svg') return null

  const counters: SanitizeCounters = {
    doc,
    nodes: 0,
    uses: 0,
    overflow: false,
    allowScopedStyleForId: options?.allowScopedStyleForId,
  }
  sanitizeElement(root, counters)
  if (counters.overflow) return null
  pruneUnsafeUseReferences(root)

  if (!root.getAttribute('xmlns')) {
    root.setAttribute('xmlns', SVG_NAMESPACE)
  }
  const existingStyle = root.getAttribute('style')
  const sizing = 'max-width: 100%; height: auto; display: block;'
  root.setAttribute('style', existingStyle ? `${existingStyle}; ${sizing}` : sizing)

  const serialized = new XMLSerializer().serializeToString(root)
  if (!passesHtml5RoundTripCheck(serialized, Boolean(options?.allowScopedStyleForId))) {
    return null
  }
  return serialized
}
