import { marked, type Token, type Tokens } from 'marked'

/** Appends a transcript without replacing the draft or consuming its trailing whitespace. */
export function appendDictation(draft: string, transcript: string): string {
  const text = transcript.trim()
  if (text === '') return draft
  return `${draft}${draft !== '' && !/\s$/u.test(draft) ? ' ' : ''}${text}`
}

/** Reads Markdown content without speaking formatting markers or link targets. */
function spokenTokens(tokens: Token[]): string {
  return tokens.map(token => {
    if (token.type === 'html' || token.type === 'hr' || token.type === 'def') return ' '
    if (token.type === 'space' || token.type === 'br') return '\n'
    if (token.type === 'list') return (token as Tokens.List).items.map(item => spokenTokens(item.tokens)).join('\n')
    if (token.type === 'table') {
      const table = token as Tokens.Table
      return [table.header, ...table.rows].map(row => row.map(cell => spokenTokens(cell.tokens)).join(', ')).join('\n')
    }
    const inner = 'tokens' in token && Array.isArray(token.tokens) ? spokenTokens(token.tokens) : undefined
    return inner ?? ('text' in token && typeof token.text === 'string' ? token.text : '')
  }).join('')
}

/** Uses short utterances under Android's UTF-16 limit, without splitting a code point. */
export function replySpeech(source: string): { chunks: string[]; chinese: boolean } {
  const text = marked.lexer(source).map(block => spokenTokens([block])).join('\n').replace(/\s+/gu, ' ').trim()
  const chunks: string[] = []
  let chunk = ''
  for (const unit of text.match(/[^\s。！？；!?;]+[。！？；!?;]*\s*|[。！？；!?;]+|\s+/gu) ?? []) {
    if (chunk.length + unit.length <= 1200) {
      chunk += unit
      continue
    }
    if (chunk.trim() !== '') chunks.push(chunk.trim())
    chunk = ''
    for (const char of unit) {
      if (chunk.length + char.length > 1200) {
        chunks.push(chunk.trim())
        chunk = ''
      }
      chunk += char
    }
  }
  if (chunk.trim() !== '') chunks.push(chunk.trim())
  return { chunks, chinese: /\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) }
}
