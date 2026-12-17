import type { DisplayConfig } from '../../core/config/schema.js'
import { formatBotAvatarBadge, resolveBotAvatar } from '../../core/crew.js'
import type { BotAuthor, ReasoningEffort } from '../../core/providers/types.js'
import { PERMISSION_LABELS, type PermissionMode } from '../../core/tools/permission.js'
import { formatTokens } from '../../util/format.js'
import type { ThemeColor, TuiTheme } from './theme.js'
import { truncateVisual, visualWidth } from './transcript.js'

export interface FooterSegment {
  text: string
  color?: ThemeColor
  bold?: boolean
}

export interface FooterLayout {
  left: FooterSegment[]
  right: FooterSegment[]
}

export interface BuildFooterParams {
  width: number
  theme: TuiTheme
  model?: { model: string; effort: ReasoningEffort }
  mode: PermissionMode
  backend?: string | null
  bot?: BotAuthor | null
  display: DisplayConfig
  mouseOff: boolean
  folderLabel: string | null
  context: FooterSegment | null
}

interface PrioritizedSegment extends FooterSegment {
  priority: number
}

const CONTEXT_METERS = '○◔◑◕●'
const LEFT_SEPARATOR_WIDTH = 3 // " · "
const RIGHT_SEPARATOR_WIDTH = 2 // "  "
const MIN_MODEL_WIDTH = 8
const MIN_FOLDER_WIDTH = 10

/** Formats the right-hand context meter (`◔ 24%`), falling back to tokens when budget is absent. */
export function formatContextStatus(
  contextTokens: number,
  budgetTokens: number | undefined,
  theme: TuiTheme,
): FooterSegment | null {
  if (contextTokens <= 0) return null
  if (budgetTokens && budgetTokens > 0) {
    const ratio = contextTokens / budgetTokens
    const meter = CONTEXT_METERS[Math.min(4, Math.round(ratio * 4))] ?? '○'
    const color =
      ratio >= 0.9
        ? theme.danger
        : ratio >= 0.7
          ? theme.warning
          : theme.muted
    const percent = Math.round(ratio * 100)
    return { text: `${meter} ${percent}%`, color }
  }
  return { text: `${formatTokens(contextTokens)} tok`, color: theme.muted }
}

function measureLeft(primary: FooterSegment, extras: PrioritizedSegment[]): number {
  let total = visualWidth(primary.text)
  for (const extra of extras) total += LEFT_SEPARATOR_WIDTH + visualWidth(extra.text)
  return total
}

function measureRight(context: FooterSegment | null, folder: FooterSegment | null): number {
  if (context && folder) {
    return visualWidth(context.text) + RIGHT_SEPARATOR_WIDTH + visualWidth(folder.text)
  }
  if (context) return visualWidth(context.text)
  if (folder) return visualWidth(folder.text)
  return 0
}

function measureTotal(
  primary: FooterSegment,
  extras: PrioritizedSegment[],
  context: FooterSegment | null,
  folder: FooterSegment | null,
): number {
  const left = measureLeft(primary, extras)
  const right = measureRight(context, folder)
  return right > 0 ? left + 1 + right : left
}

function dropLowestPriority(
  extras: PrioritizedSegment[],
  maxPriority: number,
): boolean {
  let candidate = -1
  for (let i = extras.length - 1; i >= 0; i -= 1) {
    const item = extras[i]!
    if (item.priority > maxPriority) continue
    if (candidate === -1 || item.priority < extras[candidate]!.priority) {
      candidate = i
    }
  }
  if (candidate === -1) return false
  extras.splice(candidate, 1)
  return true
}

/**
 * Builds the single-line chat footer and adapts it to narrow terminals by dropping
 * lower-priority metadata (folder, effort, display flags) and shortening the model
 * name before sacrificing permission warnings or context usage.
 */
export function buildFooterLayout({
  width,
  theme,
  model,
  mode,
  backend,
  bot,
  display,
  mouseOff,
  folderLabel,
  context: initialContext,
}: BuildFooterParams): FooterLayout {
  const maxWidth = Math.max(1, width)
  let primary: FooterSegment = model
    ? { text: model.model, bold: true }
    : { text: 'Milo', color: theme.muted }

  const extras: PrioritizedSegment[] = []
  if (model) {
    extras.push({ text: model.effort, color: theme.muted, priority: 2 })
  }
  if (backend && backend !== 'milo') {
    extras.push({ text: backend, color: theme.secondary, priority: 3 })
  }
  if (bot) {
    extras.push({
      text: `${formatBotAvatarBadge(resolveBotAvatar(bot))} ${bot.name}`,
      color: theme.accent,
      bold: true,
      priority: 5,
    })
  }
  if (mode !== 'ask') {
    extras.push({
      text: PERMISSION_LABELS[mode],
      color: mode === 'yolo' ? theme.danger : theme.warning,
      bold: mode === 'yolo',
      priority: 6,
    })
  }
  if (display.tools !== 'full') {
    extras.push({ text: `tools ${display.tools}`, color: theme.warning, priority: 4 })
  }
  if (display.thinking === 'collapsed') {
    extras.push({ text: 'thinking collapsed', color: theme.warning, priority: 4 })
  }
  if (mouseOff) {
    extras.push({ text: 'mouse off', color: theme.warning, priority: 4 })
  }

  let context = initialContext
  let folder: FooterSegment | null = folderLabel
    ? { text: `⌂ ${folderLabel}`, color: theme.muted }
    : null

  while (measureTotal(primary, extras, context, folder) > maxWidth) {
    if (folder) {
      const usedWithoutFolder =
        measureLeft(primary, extras) +
        1 +
        (context ? visualWidth(context.text) + RIGHT_SEPARATOR_WIDTH : 0)
      const roomForFolder = maxWidth - usedWithoutFolder
      if (roomForFolder >= MIN_FOLDER_WIDTH && roomForFolder < visualWidth(folder.text)) {
        folder = { ...folder, text: truncateVisual(folder.text, roomForFolder) }
        continue
      }
      folder = null
      continue
    }

    if (dropLowestPriority(extras, 4)) continue

    const currentModelWidth = visualWidth(primary.text)
    if (currentModelWidth > MIN_MODEL_WIDTH) {
      const excess = measureTotal(primary, extras, context, folder) - maxWidth
      const nextWidth = Math.max(MIN_MODEL_WIDTH, currentModelWidth - excess)
      if (nextWidth < currentModelWidth) {
        primary = { ...primary, text: truncateVisual(primary.text, nextWidth) }
        continue
      }
    }

    if (dropLowestPriority(extras, 6)) continue

    if (visualWidth(primary.text) > 4) {
      const excess = measureTotal(primary, extras, context, folder) - maxWidth
      const nextWidth = Math.max(4, visualWidth(primary.text) - excess)
      if (nextWidth < visualWidth(primary.text)) {
        primary = { ...primary, text: truncateVisual(primary.text, nextWidth) }
        continue
      }
    }

    if (context) {
      context = null
      continue
    }

    primary = { ...primary, text: truncateVisual(primary.text, maxWidth) }
    break
  }

  const right: FooterSegment[] = []
  if (context) right.push(context)
  if (folder) right.push(folder)

  return {
    left: [primary, ...extras.map(({ priority: _priority, ...segment }) => segment)],
    right,
  }
}
