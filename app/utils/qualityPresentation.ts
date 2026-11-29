import type { QualityIssue, QualityLocation } from './quality'

export function qualitySummary(issues: readonly QualityIssue[]) {
  return issues.length ? `${issues.length} 类提示` : ''
}

export function qualityStatus(issues: readonly QualityIssue[], options: { text: string; termsBusy?: boolean; termsError?: string; connected: boolean }) {
  const summary = qualitySummary(issues)
  if (!options.text) return { state: 'empty', label: '暂无译文', attention: false }
  if (options.termsBusy) return { state: 'checking', label: summary ? `${summary} · 术语检查中` : '术语检查中', attention: true }
  if (options.termsError) return { state: 'unavailable', label: summary ? `${summary} · 术语失败` : '术语检查失败', attention: true }
  if (!options.connected) return { state: 'unavailable', label: summary ? `${summary} · 术语未连接` : '术语未连接', attention: true }
  if (issues.length) return { state: 'warning', label: summary, attention: true }
  return { state: 'passed', label: '未发现问题', attention: false }
}

export function qualityIssueTitle(issue: QualityIssue) {
  if (issue.type === 'newline') {
    const difference = Number(issue.target[0]) - Number(issue.source[0])
    return `${difference > 0 ? '多' : '少'} ${Math.abs(difference)} 次换行`
  }
  const valueType = ({ number: '数字', percentage: '百分比', key_placeholder: '占位符', url: 'URL' } as Record<string, string>)[issue.type]
  if (valueType && (!issue.source.length || !issue.target.length)) return `${issue.source.length ? '缺少' : '多余'}${valueType}`
  return ({
    leading_space_after_newline: '行首多余空格', whitespace: '首尾空白不一致', whitespace_only: '译文仅含空白',
    term_usage: '未使用术语译名', key_placeholder: '占位符不一致', placeholder_count: '占位符不一致',
    tag_structure: '标签顺序不一致', url: 'URL 不一致', missing: '缺少标记', extra: '多余标记', item_type_label: '缺少物品类型标签',
  } as Record<string, string>)[issue.type] || issue.message
}

export function visibleQualityWhitespace(value: string) {
  return value.replace(/\r\n|\n/g, '↵').replace(/\r/g, '␍').replace(/\t/g, '⇥').replace(/ /g, '␠').replace(/\u00a0/g, '⍽').replace(/\u3000/g, '□').replace(/\p{Zs}/gu, '␠')
}

// QA offsets refer to decoded logical text. Translate them into the current
// textarea representation, including escaped markers, CRLF and mixed CR + marker.
export function resolveQualityLocation(location: QualityLocation, displayedText: string): QualityLocation | null {
  const starts: number[] = [], ends: number[] = []
  let decoded = ''
  for (const match of displayedText.matchAll(/\r\\n|\\n|\r\n|\n|[\s\S]/g)) {
    const character = /^(?:\r\\n|\\n|\r\n|\n)$/.test(match[0]) ? '\n' : match[0]
    decoded += character
    starts.push(match.index!)
    ends.push(match.index! + match[0].length)
  }
  if (decoded.slice(location.start, location.end) !== location.text) return null
  const start = starts[location.start] ?? displayedText.length
  const end = location.end > location.start ? ends[location.end - 1] ?? displayedText.length : start
  return { ...location, start, end, text: displayedText.slice(start, end) }
}
