import { useMemo, useState } from 'react'

import { useI18n } from '../../../i18n/LocaleProvider'

export type DeclarativeChartType = 'bar' | 'line' | 'area' | 'pie' | 'donut'

export interface DeclarativeChartDatum {
  label: string
  value: number
  color?: string | undefined
}

export interface DeclarativeChartSpec {
  type: DeclarativeChartType
  title?: string | undefined
  unit?: string | undefined
  data: DeclarativeChartDatum[]
}

const SAFE_COLOR_PATTERN = /^(?:#[0-9a-f]{3,8}|var\(--pact-[a-z0-9-]+\))$/iu
const MAX_CHART_ITEMS = 48

const CHART_PALETTE = [
  'var(--pact-focus)',
  'var(--pact-speaker-codex-fg)',
  'var(--pact-speaker-claude-fg)',
  'var(--pact-speaker-agy-fg)',
  'var(--pact-status-warning)',
  'var(--pact-status-danger)',
]

function parseChartType(value: unknown): DeclarativeChartType | null {
  switch (value) {
    case 'bar':
    case 'line':
    case 'area':
    case 'pie':
    case 'donut':
      return value
    default:
      return null
  }
}

export function parseDeclarativeChart(rawJson: string): DeclarativeChartSpec | null {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const chartType = parseChartType(Reflect.get(parsed, 'type'))
    if (!chartType) return null
    const rawData: unknown = Reflect.get(parsed, 'data')
    if (!Array.isArray(rawData) || rawData.length === 0 || rawData.length > MAX_CHART_ITEMS) {
      return null
    }
    const data: DeclarativeChartDatum[] = []
    for (const item of rawData) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const rawLabel: unknown = Reflect.get(item, 'label')
      const rawValue: unknown = Reflect.get(item, 'value')
      const rawColor: unknown = Reflect.get(item, 'color')
      if (typeof rawLabel !== 'string' || !rawLabel.trim()) return null
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null
      const color =
        typeof rawColor === 'string' && SAFE_COLOR_PATTERN.test(rawColor.trim())
          ? rawColor.trim()
          : undefined
      data.push({ label: rawLabel.trim().slice(0, 64), value: rawValue, color })
    }
    const rawTitle: unknown = Reflect.get(parsed, 'title')
    const rawUnit: unknown = Reflect.get(parsed, 'unit')
    return {
      type: chartType,
      title: typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 120) : undefined,
      unit: typeof rawUnit === 'string' ? rawUnit.trim().slice(0, 24) : undefined,
      data,
    }
  } catch {
    return null
  }
}

function formatNumber(value: number, unit?: string): string {
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(1)
  return unit ? `${formatted}${unit}` : formatted
}

function colorFor(datum: DeclarativeChartDatum, index: number): string {
  return datum.color ?? CHART_PALETTE[index % CHART_PALETTE.length]!
}

interface ChartEmbedProps {
  code: string
  onShowCode?: (() => void) | undefined
}

export function ChartEmbed({ code, onShowCode }: ChartEmbedProps): React.JSX.Element {
  const { t } = useI18n()
  const spec = useMemo(() => parseDeclarativeChart(code), [code])
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)

  if (!spec) {
    return (
      <div className="flex items-center justify-between gap-2 px-3 py-3 text-caption text-secondary">
        <span>{t('message.preview.render_error')}</span>
        {onShowCode ? (
          <button
            type="button"
            className="rounded-control border border-border px-2 py-1 text-caption font-medium text-primary hover:bg-surface-muted"
            onClick={onShowCode}
          >
            {t('message.preview.tab_code')}
          </button>
        ) : null}
      </div>
    )
  }

  const activeDatum = hoveredIndex !== null ? spec.data[hoveredIndex] : undefined

  return (
    <div className="space-y-3 p-3.5" data-pact-chart-embed={spec.type}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
        <span className="font-medium text-primary">
          {spec.title ?? t('message.preview.kind_chart')}
        </span>
        <span className="font-mono text-tertiary">
          {activeDatum
            ? `${activeDatum.label}: ${formatNumber(activeDatum.value, spec.unit)}`
            : spec.type}
        </span>
      </div>

      {spec.type === 'bar' ? (
        <BarChartSvg
          spec={spec}
          ariaLabel={spec.title ?? t('message.preview.kind_chart')}
          hoveredIndex={hoveredIndex}
          onHover={setHoveredIndex}
        />
      ) : spec.type === 'line' || spec.type === 'area' ? (
        <LineAreaChartSvg
          spec={spec}
          ariaLabel={spec.title ?? t('message.preview.kind_chart')}
          hoveredIndex={hoveredIndex}
          onHover={setHoveredIndex}
        />
      ) : (
        <PieDonutChartSvg
          spec={spec}
          ariaLabel={spec.title ?? t('message.preview.kind_chart')}
          hoveredIndex={hoveredIndex}
          onHover={setHoveredIndex}
        />
      )}
    </div>
  )
}

function BarChartSvg({
  spec,
  ariaLabel,
  hoveredIndex,
  onHover,
}: {
  spec: DeclarativeChartSpec
  ariaLabel: string
  hoveredIndex: number | null
  onHover: (index: number | null) => void
}): React.JSX.Element {
  const maxVal = Math.max(1e-9, ...spec.data.map((d) => Math.max(0, d.value)))
  const rowHeight = 28
  const height = Math.max(40, spec.data.length * rowHeight)
  const width = 480
  const labelWidth = 112
  const valueWidth = 64
  const trackWidth = width - labelWidth - valueWidth - 16

  const rows = spec.data.map((datum, idx) => ({
    key: `${datum.label}:${datum.value}:${idx * rowHeight}`,
    datum,
    idx,
    y: idx * rowHeight,
    barW: Math.max(2, (Math.max(0, datum.value) / maxVal) * trackWidth),
  }))

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="block h-auto w-full select-none"
      aria-label={ariaLabel}
    >
      {rows.map((row) => {
        const isDimmed = hoveredIndex !== null && hoveredIndex !== row.idx
        return (
          <g
            key={row.key}
            opacity={isDimmed ? 0.45 : 1}
            onMouseEnter={() => onHover(row.idx)}
            onMouseLeave={() => onHover(null)}
          >
            <text
              x={0}
              y={row.y + 18}
              fill="var(--pact-text-secondary)"
              fontSize="11.5"
              fontFamily="var(--pact-font-sans)"
            >
              {row.datum.label.length > 15 ? `${row.datum.label.slice(0, 14)}…` : row.datum.label}
            </text>
            <rect
              x={labelWidth}
              y={row.y + 9}
              width={trackWidth}
              height={10}
              rx={5}
              fill="var(--pact-border)"
            />
            <rect
              x={labelWidth}
              y={row.y + 9}
              width={row.barW}
              height={10}
              rx={5}
              fill={colorFor(row.datum, row.idx)}
            />
            <text
              x={width}
              y={row.y + 18}
              textAnchor="end"
              fill="var(--pact-text-primary)"
              fontSize="11.5"
              fontFamily="var(--pact-font-mono)"
            >
              {formatNumber(row.datum.value, spec.unit)}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function LineAreaChartSvg({
  spec,
  ariaLabel,
  hoveredIndex,
  onHover,
}: {
  spec: DeclarativeChartSpec
  ariaLabel: string
  hoveredIndex: number | null
  onHover: (index: number | null) => void
}): React.JSX.Element {
  const width = 480
  const height = 180
  const padL = 38
  const padR = 16
  const padT = 16
  const padB = 28
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const values = spec.data.map((d) => d.value)
  const minVal = Math.min(0, ...values)
  const maxVal = Math.max(minVal + 1, ...values)
  const range = maxVal - minVal

  const points = spec.data.map((datum, index) => {
    const x =
      spec.data.length === 1 ? padL + plotW / 2 : padL + (index / (spec.data.length - 1)) * plotW
    const y = padT + (1 - (datum.value - minVal) / range) * plotH
    return { key: `${datum.label}:${x.toFixed(1)}:${y.toFixed(1)}`, x, y, datum, index }
  })

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(' ')
  const baselineY = padT + (1 - (0 - minVal) / range) * plotH
  const areaPath =
    points.length > 0
      ? `${linePath} L ${points.at(-1)!.x.toFixed(1)} ${baselineY.toFixed(1)} L ${points[0]!.x.toFixed(1)} ${baselineY.toFixed(1)} Z`
      : ''
  const strokeColor = colorFor(spec.data[0]!, 0)

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="block h-auto w-full select-none"
      aria-label={ariaLabel}
    >
      {[0, 0.5, 1].map((tick) => {
        const y = padT + (1 - tick) * plotH
        const val = minVal + tick * range
        return (
          <g key={tick}>
            <line
              x1={padL}
              x2={width - padR}
              y1={y}
              y2={y}
              stroke="var(--pact-border)"
              strokeDasharray="3 3"
            />
            <text
              x={padL - 6}
              y={y + 4}
              textAnchor="end"
              fill="var(--pact-text-tertiary)"
              fontSize="10"
              fontFamily="var(--pact-font-mono)"
            >
              {formatNumber(val)}
            </text>
          </g>
        )
      })}
      {spec.type === 'area' && areaPath ? (
        <path d={areaPath} fill={strokeColor} fillOpacity={0.18} />
      ) : null}
      <path d={linePath} fill="none" stroke={strokeColor} strokeWidth={2} strokeLinejoin="round" />
      {points.map((pt) => {
        const active = hoveredIndex === pt.index
        return (
          <g key={pt.key} onMouseEnter={() => onHover(pt.index)} onMouseLeave={() => onHover(null)}>
            <circle
              cx={pt.x}
              cy={pt.y}
              r={active ? 5 : 3.5}
              fill={colorFor(pt.datum, pt.index)}
              stroke="var(--pact-surface)"
              strokeWidth={1.5}
            />
            <circle cx={pt.x} cy={pt.y} r={12} fill="transparent" />
            <text
              x={pt.x}
              y={height - 8}
              textAnchor="middle"
              fill="var(--pact-text-tertiary)"
              fontSize="10"
              fontFamily="var(--pact-font-sans)"
            >
              {pt.datum.label.length > 10 ? `${pt.datum.label.slice(0, 9)}…` : pt.datum.label}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function buildPieSlices(
  data: readonly DeclarativeChartDatum[],
  isDonut: boolean,
): Array<{
  key: string
  datum: DeclarativeChartDatum
  index: number
  path: string
  percent: number
}> {
  const positiveData = data.map((d) => ({ ...d, value: Math.max(0, d.value) }))
  const total = positiveData.reduce((sum, item) => sum + item.value, 0) || 1
  const cx = 80
  const cy = 80
  const outerR = 66
  const innerR = isDonut ? 38 : 0

  let angle = -Math.PI / 2
  const slices: Array<{
    key: string
    datum: DeclarativeChartDatum
    index: number
    path: string
    percent: number
  }> = []

  for (const [index, datum] of positiveData.entries()) {
    const fraction = datum.value / total
    const sweep = fraction * Math.PI * 2
    const startAngle = angle
    angle += sweep

    const safeSweep = sweep >= Math.PI * 2 - 1e-4 ? Math.PI * 2 - 1e-4 : sweep
    const end = startAngle + safeSweep
    const largeArc = safeSweep > Math.PI ? 1 : 0
    const x1 = cx + outerR * Math.cos(startAngle)
    const y1 = cy + outerR * Math.sin(startAngle)
    const x2 = cx + outerR * Math.cos(end)
    const y2 = cy + outerR * Math.sin(end)

    let path: string
    if (innerR > 0) {
      const ix1 = cx + innerR * Math.cos(end)
      const iy1 = cy + innerR * Math.sin(end)
      const ix2 = cx + innerR * Math.cos(startAngle)
      const iy2 = cy + innerR * Math.sin(startAngle)
      path = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)} Z`
    } else {
      path = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
    }
    slices.push({
      key: `${datum.label}:${startAngle.toFixed(4)}`,
      datum,
      index,
      path,
      percent: Math.round(fraction * 100),
    })
  }
  return slices
}

function PieDonutChartSvg({
  spec,
  ariaLabel,
  hoveredIndex,
  onHover,
}: {
  spec: DeclarativeChartSpec
  ariaLabel: string
  hoveredIndex: number | null
  onHover: (index: number | null) => void
}): React.JSX.Element {
  const slices = useMemo(
    () => buildPieSlices(spec.data, spec.type === 'donut'),
    [spec.data, spec.type],
  )

  return (
    <div className="flex flex-wrap items-center gap-5">
      <svg viewBox="0 0 160 160" className="size-40 shrink-0 select-none" aria-label={ariaLabel}>
        {slices.map((slice) => (
          <path
            key={slice.key}
            d={slice.path}
            fill={colorFor(slice.datum, slice.index)}
            opacity={hoveredIndex !== null && hoveredIndex !== slice.index ? 0.45 : 1}
            stroke="var(--pact-surface)"
            strokeWidth={1.5}
            onMouseEnter={() => onHover(slice.index)}
            onMouseLeave={() => onHover(null)}
          />
        ))}
      </svg>
      <ul className="min-w-36 flex-1 space-y-1 text-caption">
        {slices.map((slice) => (
          <li key={slice.key}>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-row-hover"
              onMouseEnter={() => onHover(slice.index)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(slice.index)}
              onBlur={() => onHover(null)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: colorFor(slice.datum, slice.index) }}
                />
                <span className="truncate text-secondary">{slice.datum.label}</span>
              </span>
              <span className="shrink-0 font-mono text-primary">
                {formatNumber(slice.datum.value, spec.unit)} ({slice.percent}%)
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
