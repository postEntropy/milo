import { describe, expect, it } from 'vitest'
import { DEFAULT_DISPLAY } from '../src/core/config/schema.js'
import { buildFooterLayout, formatContextStatus } from '../src/gateways/cli/footer.js'
import { theme } from '../src/gateways/cli/theme.js'
import { visualWidth } from '../src/gateways/cli/transcript.js'

function rowWidth(leftTexts: string[], rightTexts: string[]): number {
  const left = leftTexts.join(' · ')
  const right = rightTexts.join('  ')
  return right ? visualWidth(left) + 1 + visualWidth(right) : visualWidth(left)
}

describe('CLI footer layout', () => {
  it('places model and effort on the left and context and folder on the right when wide enough', () => {
    const context = formatContextStatus(48_000, 200_000, theme)
    expect(context).toEqual({ text: '◔ 24%', color: theme.muted })

    const layout = buildFooterLayout({
      width: 76,
      theme,
      model: { model: 'deepseek-v4.1-flash', effort: 'medium' },
      mode: 'ask',
      display: DEFAULT_DISPLAY,
      mouseOff: false,
      folderLabel: 'milo',
      context,
    })

    expect(layout.left).toEqual([
      { text: 'deepseek-v4.1-flash', bold: true },
      { text: 'medium', color: theme.muted },
    ])
    expect(layout.right).toEqual([
      { text: '◔ 24%', color: theme.muted },
      { text: '⌂ milo', color: theme.muted },
    ])
  })

  it('uses warning and danger colors at 70% and 90% context usage and for non-default permission modes', () => {
    expect(formatContextStatus(140_000, 200_000, theme)).toEqual({ text: '◕ 70%', color: theme.warning })
    expect(formatContextStatus(180_000, 200_000, theme)).toEqual({ text: '● 90%', color: theme.danger })

    const autoLayout = buildFooterLayout({
      width: 76,
      theme,
      model: { model: 'claude-sonnet-4', effort: 'high' },
      mode: 'auto',
      display: DEFAULT_DISPLAY,
      mouseOff: false,
      folderLabel: null,
      context: null,
    })
    expect(autoLayout.left.map((part) => part.text)).toEqual(['claude-sonnet-4', 'high', 'Auto'])
    expect(autoLayout.left[2]?.color).toBe(theme.warning)
  })

  it('shortens long model names on a 36-column terminal while keeping Unrestricted and context visible', () => {
    const context = formatContextStatus(96_000, 200_000, theme)
    const layout = buildFooterLayout({
      width: 32, // 36 columns minus paddingX=2 on each side
      theme,
      model: { model: 'claude-sonnet-4-5-20250929', effort: 'high' },
      mode: 'yolo',
      display: DEFAULT_DISPLAY,
      mouseOff: false,
      folderLabel: 'milo',
      context,
    })

    const leftTexts = layout.left.map((part) => part.text)
    const rightTexts = layout.right.map((part) => part.text)
    expect(leftTexts[0]).toMatch(/…$/)
    expect(leftTexts).toContain('Unrestricted')
    expect(leftTexts).not.toContain('high')
    expect(rightTexts).toEqual(['◑ 48%'])
    expect(rowWidth(leftTexts, rightTexts)).toBeLessThanOrEqual(32)
  })

  it('measures wide Unicode glyphs like bot emojis when fitting narrow footers', () => {
    const context = formatContextStatus(96_000, 200_000, theme)
    const layout = buildFooterLayout({
      width: 32,
      theme,
      model: { model: 'claude-sonnet-4-5', effort: 'medium' },
      mode: 'ask',
      bot: { id: 'coder', name: 'Aiko' },
      display: DEFAULT_DISPLAY,
      mouseOff: false,
      folderLabel: '日本語フォルダ',
      context,
    })

    const leftTexts = layout.left.map((part) => part.text)
    const rightTexts = layout.right.map((part) => part.text)
    expect(rowWidth(leftTexts, rightTexts)).toBeLessThanOrEqual(32)
    expect(rightTexts).toContain('◑ 48%')
  })
})
