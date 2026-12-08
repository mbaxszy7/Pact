import { createContext, useContext } from 'react'

export const MAX_RICH_PAYLOAD_BYTES = 256 * 1024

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
  dataUrl: string
}

export interface RichPreviewContextValue {
  sessionId?: string | undefined
  cacheScope?: string | undefined
  cacheVersion?: number | undefined
  onExpandPreview?: ((payload: RichPreviewPayload) => void) | undefined
  onOpenLocalImage?: ((image: LocalWorkspaceImageItem) => void) | undefined
}

export const RichPreviewContext = createContext<RichPreviewContextValue>({})

export function useRichPreviewContext(): RichPreviewContextValue {
  return useContext(RichPreviewContext)
}

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function isRichPayloadWithinBudget(text: string): boolean {
  return utf8ByteLength(text) <= MAX_RICH_PAYLOAD_BYTES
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
