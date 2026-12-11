package io.github.fei2411.dsbot.system

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import java.util.Locale

/** Owns one foreground recognizer and one system speech queue on the Android main thread. */
class DsBotVoiceModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  companion object {
    const val NAME = "DsBotVoice"
    private const val LISTEN_TIMEOUT_MS = 60_000L
    private const val RESULT_TIMEOUT_MS = 12_000L
  }

  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var recognition: Promise? = null
  private val recognitionTimeout = Runnable { completeRecognition(error = "recognition-timeout") }
  private var engine: TextToSpeech? = null
  private var engineReady = false
  private var engineGeneration = 0
  private var utteranceGeneration = 0
  private var speech: Speech? = null

  private data class Speech(val id: Int, val chunks: List<String>, val chinese: Boolean, val result: Promise)

  init { context.addLifecycleEventListener(this) }

  override fun getName() = NAME

  /** Starts one dictation, returning only the final text and never writing an audio file. */
  @ReactMethod
  fun listen(language: String, result: Promise) {
    main.post {
      if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        result.reject("permission", "Microphone permission is missing")
        return@post
      }
      if (!SpeechRecognizer.isRecognitionAvailable(context)) {
        result.reject("recognizer-unavailable", "No system speech recognition service")
        return@post
      }
      completeRecognition()
      stopSpeech()
      recognition = result
      try {
        val current = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = current
        current.setRecognitionListener(object : RecognitionListener {
          override fun onResults(results: Bundle?) {
            if (recognizer !== current) return
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
              ?.firstOrNull { it.isNotBlank() }?.trim()
            if (text == null) completeRecognition(error = "no-speech")
            else completeRecognition(text)
          }
          override fun onError(error: Int) {
            if (recognizer !== current) return
            val code = when (error) {
              SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
              SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission"
              else -> "recognition-failed"
            }
            completeRecognition(error = code)
          }
          override fun onReadyForSpeech(params: Bundle?) = Unit
          override fun onBeginningOfSpeech() = Unit
          override fun onRmsChanged(rmsdB: Float) = Unit
          override fun onBufferReceived(buffer: ByteArray?) = Unit
          override fun onEndOfSpeech() { if (recognizer === current) awaitRecognitionResult() }
          override fun onPartialResults(partialResults: Bundle?) = Unit
          override fun onEvent(eventType: Int, params: Bundle?) = Unit
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
          .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        if (language.isNotEmpty()) intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
        current.startListening(intent)
        main.postDelayed(recognitionTimeout, LISTEN_TIMEOUT_MS)
      } catch (_: RuntimeException) {
        completeRecognition(error = "recognition-failed")
      }
    }
  }

  /** Ends capture but lets the recognizer return the words already spoken. */
  @ReactMethod
  fun finishListening() {
    main.post {
      val current = recognizer ?: return@post
      try {
        current.stopListening()
        awaitRecognitionResult()
      } catch (_: RuntimeException) {
        completeRecognition(error = "recognition-failed")
      }
    }
  }

  @ReactMethod
  fun cancelListening() { main.post { completeRecognition() } }

  private fun awaitRecognitionResult() {
    main.removeCallbacks(recognitionTimeout)
    main.postDelayed(recognitionTimeout, RESULT_TIMEOUT_MS)
  }

  private fun completeRecognition(text: String? = null, error: String? = null) {
    main.removeCallbacks(recognitionTimeout)
    val result = recognition
    val current = recognizer
    recognizer = null
    recognition = null
    current?.destroy()
    if (error != null) result?.reject(error, error) else result?.resolve(text)
  }

  /** Replaces any previous reading. Resolves when the last chunk ends or the user stops. */
  @ReactMethod
  fun speak(chunks: ReadableArray, chinese: Boolean, result: Promise) {
    val text = (0 until chunks.size()).mapNotNull { chunks.getString(it) }.filter { it.isNotBlank() }
    main.post {
      if (text.isEmpty() || text.any { it.length > TextToSpeech.getMaxSpeechInputLength() }) {
        result.reject("playback-failed", "Invalid speech text")
        return@post
      }
      completeRecognition()
      stopSpeech()
      speech = Speech(++utteranceGeneration, text, chinese, result)
      if (engineReady) queueSpeech()
      else if (engine == null) {
        val generation = ++engineGeneration
        engine = TextToSpeech(context) { status ->
          main.post {
            if (generation != engineGeneration) return@post
            engineReady = status == TextToSpeech.SUCCESS
            if (engineReady) queueSpeech()
            else {
              stopSpeech("tts-unavailable")
              releaseEngine()
            }
          }
        }
      }
    }
  }

  /** Utterance IDs keep stale callbacks from stopping a newer reply. */
  private fun queueSpeech() {
    val tts = engine ?: return
    val current = speech ?: return
    val lastId = "${current.id}:${current.chunks.lastIndex}"
    val locale = if (current.chinese) Locale.SIMPLIFIED_CHINESE else tts.defaultVoice?.locale ?: Locale.getDefault()
    if (tts.setLanguage(locale) < TextToSpeech.LANG_AVAILABLE) {
      stopSpeech("tts-language")
      return
    }
    tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(utteranceId: String?) = Unit
      override fun onDone(utteranceId: String?) {
        if (utteranceId != lastId) return
        main.post { if (speech === current) stopSpeech() }
      }
      override fun onStop(utteranceId: String?, interrupted: Boolean) {
        if (utteranceId?.startsWith("${current.id}:") != true) return
        main.post { if (speech === current) stopSpeech() }
      }
      @Deprecated("Legacy Android TTS callback")
      override fun onError(utteranceId: String?) {
        if (utteranceId?.startsWith("${current.id}:") != true) return
        main.post { if (speech === current) stopSpeech("playback-failed") }
      }
    })
    for ((index, chunk) in current.chunks.withIndex()) {
      if (tts.speak(chunk, TextToSpeech.QUEUE_ADD, null, "${current.id}:$index") != TextToSpeech.SUCCESS) {
        stopSpeech("playback-failed")
        return
      }
    }
  }

  @ReactMethod
  fun stopSpeaking() { main.post { stopSpeech() } }

  private fun stopSpeech(error: String? = null) {
    val current = speech ?: return
    speech = null
    if (engineReady) engine?.stop()
    if (error != null) current.result.reject(error, error) else current.result.resolve(null)
  }

  private fun releaseEngine() {
    engineGeneration++
    engineReady = false
    engine?.shutdown()
    engine = null
  }

  override fun onHostResume() = Unit
  override fun onHostPause() { main.post { completeRecognition(); stopSpeech() } }
  override fun onHostDestroy() { main.post { completeRecognition(); stopSpeech(); releaseEngine() } }
  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    onHostDestroy()
    super.invalidate()
  }
}
