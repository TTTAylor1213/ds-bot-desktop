import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Keyboard, NativeModules, PermissionsAndroid, Platform, ToastAndroid } from 'react-native'
import { getLang, t } from '../../ui/i18n.ts'
import { replySpeech } from './voice-text.ts'

interface VoiceModule {
  listen(language: string): Promise<string | null>
  finishListening(): void
  cancelListening(): void
  speak(chunks: string[], chinese: boolean): Promise<null>
  stopSpeaking(): void
}

const voice = Platform.OS === 'android' ? NativeModules.DsBotVoice as VoiceModule | undefined : undefined
type Listening = 'idle' | 'permission' | 'listening' | 'finishing'

/** Owns speech actions for one focused chat; older results cannot affect a newer request. */
export function useAndroidVoice(chatKey: string, focused: boolean) {
  const [listening, setListening] = useState<Listening>('idle')
  const [reading, setReading] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<{ state: Listening; id: number }>({ state: 'idle', id: 0 })
  const output = useRef<{ key: string | null; id: number }>({ key: null, id: 0 })

  const cancelInput = useCallback(() => {
    if (input.current.state === 'idle') return
    input.current = { state: 'idle', id: input.current.id + 1 }
    voice?.cancelListening()
    setListening('idle')
  }, [])

  const stopOutput = useCallback(() => {
    if (output.current.key === null) return
    output.current = { key: null, id: output.current.id + 1 }
    voice?.stopSpeaking()
    setReading(null)
  }, [])

  useEffect(() => {
    setError(null)
    if (voice === undefined || !focused) return
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active' && input.current.state !== 'permission') cancelInput()
      if (state !== 'active') stopOutput()
    })
    return () => {
      subscription.remove()
      cancelInput()
      stopOutput()
    }
  }, [chatKey, focused, cancelInput, stopOutput])

  const dictate = async (onText: (text: string) => void) => {
    if (voice === undefined || !focused) return
    const { id, state } = input.current
    if (state === 'listening') {
      voice.finishListening()
      input.current.state = 'finishing'
      setListening('finishing')
      return
    }
    if (state !== 'idle') return
    const request = id + 1
    stopOutput()
    setError(null)
    input.current = { id: request, state: 'permission' }
    setListening('permission')
    Keyboard.dismiss()
    try {
      const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
      if (input.current.id !== request) return
      if (status !== PermissionsAndroid.RESULTS.GRANTED) {
        setError(t('Enable microphone access in Android settings'))
        return
      }
      if (AppState.currentState !== 'active') return
      input.current.state = 'listening'
      setListening('listening')
      const language = getLang()
      const text = await voice.listen(language === 'zh' ? 'zh-CN' : language === 'en' ? 'en' : '')
      if (input.current.id === request && text) onText(text)
    } catch (failure) {
      if (input.current.id !== request) return
      const code = (failure as { code?: string })?.code
      setError(t(code === 'no-speech' ? 'No speech recognized'
        : code === 'recognizer-unavailable' ? 'No Android speech recognition service is available'
        : code === 'permission' ? 'Enable microphone access in Android settings'
        : 'Could not recognize speech. Try again.'))
    } finally {
      if (input.current.id === request) {
        input.current.state = 'idle'
        setListening('idle')
      }
    }
  }

  const toggleReading = useCallback(async (key: string, source: string) => {
    if (voice === undefined || !focused) return
    const wasReading = output.current.key === key
    stopOutput()
    if (wasReading) return
    cancelInput()
    const request = output.current.id + 1
    output.current = { id: request, key }
    setReading(key)
    try {
      const { chunks, chinese } = replySpeech(source)
      if (chunks.length > 0) await voice.speak(chunks, chinese)
    } catch (failure) {
      if (output.current.id === request) {
        const code = (failure as { code?: string })?.code
        ToastAndroid.show(t(code === 'tts-language' ? 'Install a matching Android voice to read aloud'
          : 'Android could not read this reply aloud'), ToastAndroid.LONG)
      }
    } finally {
      if (output.current.id === request) {
        output.current.key = null
        setReading(null)
      }
    }
  }, [focused, cancelInput, stopOutput])

  return { supported: voice !== undefined, listening, error, dictate, cancelInput, reading, toggleReading }
}

export type Dictation = Pick<ReturnType<typeof useAndroidVoice>, 'listening' | 'error' | 'dictate' | 'cancelInput'>
