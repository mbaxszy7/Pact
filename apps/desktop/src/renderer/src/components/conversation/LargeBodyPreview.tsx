import { CONVERSATION_EXPAND_BYTES } from '@pact/contracts'

import type {
  ActivityBodySource,
  ExpandedActivityBody,
  LoadMoreActivityBody,
} from './conversation-window'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export function LargeMessagePreview({ preview }: { preview: string }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="space-y-1.5 text-caption text-secondary">
      <p className="text-center text-caption text-tertiary" role="note">
        {t('conversation.large_body.long_message_note')}
      </p>
      <pre
        className="max-h-40 overflow-hidden whitespace-pre-wrap break-words rounded-control bg-surface-muted p-2 font-sans text-body leading-relaxed text-primary"
        aria-label={t('conversation.large_body.message_preview_aria')}
      >
        {preview}
      </pre>
    </div>
  )
}

export function LargeActivityPreview({
  source,
  expanded,
  onLoadMore,
}: {
  source: ActivityBodySource
  expanded?: ExpandedActivityBody | undefined
  onLoadMore: LoadMoreActivityBody
}): React.JSX.Element {
  const { t, formatters } = useI18n()
  const matching =
    expanded?.activityId === source.activityId && expanded.revision === source.revision
  const complete = matching && !expanded?.loading && !expanded?.error
  const tooLarge = source.bodyBytes > CONVERSATION_EXPAND_BYTES
  return (
    <div className="space-y-1.5 text-caption text-secondary">
      <p className="text-tertiary">
        {t('conversation.large_body.work_log_kb', {
          kb: formatters.formatNumber(Math.ceil(source.bodyBytes / 1024)),
        })}
      </p>
      <ScrollArea
        as="pre"
        inset="compact"
        enabled={complete}
        className={`${complete ? 'max-h-80' : 'max-h-40'} rounded-control bg-surface-muted p-2`}
        viewportClassName="m-0 whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-primary"
        aria-label={
          complete
            ? t('conversation.large_body.full_detail_aria')
            : t('conversation.large_body.preview_detail_aria')
        }
      >
        {complete ? expanded?.text : source.preview}
      </ScrollArea>
      {matching && expanded?.error ? (
        <p className="text-danger" role="alert">
          {expanded.error}
        </p>
      ) : null}
      {tooLarge ? (
        <p className="text-tertiary">{t('conversation.large_body.too_large')}</p>
      ) : !complete ? (
        <button
          className="min-h-8 rounded-control px-1 font-medium text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-wait disabled:opacity-50"
          type="button"
          disabled={matching && expanded?.loading}
          onClick={() => onLoadMore(source)}
        >
          {matching && expanded?.loading
            ? t('nav.loading')
            : t('conversation.large_body.load_more')}
        </button>
      ) : null}
    </div>
  )
}
