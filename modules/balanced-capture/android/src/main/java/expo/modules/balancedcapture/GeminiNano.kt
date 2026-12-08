package expo.modules.balancedcapture

import android.os.Build
import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.prompt.Candidate
import com.google.mlkit.genai.prompt.Generation
import com.google.mlkit.genai.prompt.TextPart
import com.google.mlkit.genai.prompt.generateContentRequest
import expo.modules.kotlin.exception.CodedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

private const val MAX_OUTPUT_TOKENS = 2048

/** The model built into Android (AICore), reached through ML Kit's Prompt API. */
class GeminiNano {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val model by lazy { Generation.getClient() }
  private var download: Job? = null

  /** One of the status names in the module's `OnDeviceModelStatus` type. */
  suspend fun status(): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return "unsupportedOS"
    }
    return try {
      when (model.checkStatus()) {
        FeatureStatus.AVAILABLE -> "available"
        FeatureStatus.DOWNLOADABLE, FeatureStatus.DOWNLOADING -> {
          startDownload()
          "modelNotReady"
        }
        else -> "deviceNotEligible"
      }
    } catch (error: Exception) {
      "unavailable"
    }
  }

  /** The model's reply to `prompt`, as raw text. */
  suspend fun generate(prompt: String): String {
    val status = status()
    if (status != "available") {
      throw CodedException(
        "ERR_MODEL_UNAVAILABLE",
        "The on-device model is unavailable: $status",
        null
      )
    }

    val request = generateContentRequest(TextPart(prompt)) {
      // As close to deterministic as the model allows: this is copying, not writing.
      temperature = 0f
      topK = 1
      maxOutputTokens = MAX_OUTPUT_TOKENS
    }
    val candidate = try {
      model.generateContent(request).candidates.firstOrNull()
    } catch (error: Exception) {
      throw extractionFailed(error.message, error)
    } ?: throw extractionFailed("no reply", null)

    if (candidate.finishReason == Candidate.FinishReason.MAX_TOKENS) {
      throw CodedException(
        "ERR_INPUT_TOO_LONG",
        "The text is too long for the on-device model",
        null
      )
    }
    return candidate.text
  }

  fun close() {
    scope.cancel()
  }

  /** Fetches the model in the background so a later capture can use it. */
  @Synchronized
  private fun startDownload() {
    if (download?.isActive == true) {
      return
    }
    download = scope.launch {
      try {
        model.download().collect()
      } catch (error: Exception) {
        // The next status check tries again.
      }
    }
  }

  private fun extractionFailed(reason: String?, cause: Throwable?) = CodedException(
    "ERR_EXTRACTION_FAILED",
    "The on-device model could not extract transactions: $reason",
    cause
  )
}
