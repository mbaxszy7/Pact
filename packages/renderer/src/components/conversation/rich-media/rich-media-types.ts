import { createContext, useContext } from 'react'

import { PROJECT_HTML_FILE_PREVIEW_BYTES, type ProjectPreviewRootScope } from '@pact/contracts'

export const MAX_RICH_PAYLOAD_BYTES = 1024 * 1024
export const MAX_HTML_FILE_PREVIEW_BYTES = PROJECT_HTML_FILE_PREVIEW_BYTES

export type RichPreviewKind = 'html' | 'mermaid' | 'chart' | 'svg'

export interface RichPreviewPayload {
  kind: RichPreviewKind
  code: string
  title?: string | undefined
  sourcePath?: string | undefined
}

export interface LocalWorkspaceImageItem {
  id: string
  name: string
  path: string
  src: string
  width?: number | undefined
  height?: number | undefined
  mimeType?: string | undefined
  byteLength?: number | undefined
  mediaLeaseId?: string | undefined
  residentBytes?: number | undefined
}

export interface RichPreviewContextValue {
  sessionId?: string | undefined
  cacheScope?: string | undefined
  cacheVersion?: number | undefined
  rootScope?: ProjectPreviewRootScope | undefined
  onExpandPreview?: ((payload: RichPreviewPayload) => void) | undefined
  onOpenLocalImage?: ((image: LocalWorkspaceImageItem) => void) | undefined
  onOpenProjectFile?: ((path: string) => void) | undefined
}

export const RichPreviewContext = createContext<RichPreviewContextValue>({})

export function useRichPreviewContext(): RichPreviewContextValue {
  return useContext(RichPreviewContext)
}

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function isRichPayloadWithinBudget(text: string, knownByteLength?: number): boolean {
  if (knownByteLength !== undefined) return knownByteLength <= MAX_RICH_PAYLOAD_BYTES
  // Every UTF-16 code unit encodes to 1..3 UTF-8 bytes, so check O(1) bounds before allocating.
  if (text.length > MAX_RICH_PAYLOAD_BYTES) return false
  if (text.length * 3 <= MAX_RICH_PAYLOAD_BYTES) return true
  return utf8ByteLength(text) <= MAX_RICH_PAYLOAD_BYTES
}

export function isHtmlFilePayloadWithinBudget(text: string, knownByteLength?: number): boolean {
  if (knownByteLength !== undefined) return knownByteLength <= MAX_HTML_FILE_PREVIEW_BYTES
  if (text.length > MAX_HTML_FILE_PREVIEW_BYTES) return false
  if (text.length * 3 <= MAX_HTML_FILE_PREVIEW_BYTES) return true
  return utf8ByteLength(text) <= MAX_HTML_FILE_PREVIEW_BYTES
}

export function readCurrentDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark'
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'light' || explicit === 'dark') return explicit
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'dark'
}
