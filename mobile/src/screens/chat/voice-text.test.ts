import assert from 'node:assert/strict'
import test from 'node:test'
import { appendDictation, replySpeech } from './voice-text.ts'

test('dictation appends editable text and leaves existing drafts intact', () => {
  assert.equal(appendDictation('', '  hello  '), 'hello')
  assert.equal(appendDictation('first line\n', ' second line'), 'first line\nsecond line')
  assert.equal(appendDictation('edited draft', 'more words'), 'edited draft more words')
  assert.equal(appendDictation('edited draft', ' \n '), 'edited draft')
})

test('reply speech uses the displayed words, not Markdown markers or link targets', () => {
  assert.deepEqual(replySpeech('# Status\n\n- **Ready**\n- See the [details](https://example.com)\n\n| Name | Value |\n| --- | --- |\n| Mode | Test |'), {
    chunks: ['Status Ready See the details Name, Value Mode, Test'],
    chinese: false,
  })
  assert.deepEqual(replySpeech('\u4f60\u597d\uff0c\u4e16\u754c\u3002'), { chunks: ['\u4f60\u597d\uff0c\u4e16\u754c\u3002'], chinese: true })
  assert.deepEqual(replySpeech('---'), { chunks: [], chinese: false })
})

test('very long replies remain within the utterance limit without losing supplementary characters', () => {
  const text = '\u{20000}'.repeat(1801)
  const { chunks } = replySpeech(text)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every(chunk => chunk.length <= 1200 && chunk.length % 2 === 0))
  assert.equal(chunks.join(''), text)
})
