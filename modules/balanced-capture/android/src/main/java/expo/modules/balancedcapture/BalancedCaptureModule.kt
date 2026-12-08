package expo.modules.balancedcapture

import android.net.Uri
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class BalancedCaptureModule : Module() {
  private val geminiNano = GeminiNano()

  override fun definition() = ModuleDefinition {
    Name("BalancedCapture")

    // Gemini Nano is checked separately because that check is asynchronous.
    Function("getCapabilities") {
      mapOf("textRecognition" to true)
    }

    // Runs off the main thread, so waiting on ML Kit here is fine.
    AsyncFunction("recognizeTextAsync") { uri: String ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      val parsed = Uri.parse(uri)
      val source = if (parsed.scheme == null) Uri.parse("file://$uri") else parsed
      try {
        mapOf("text" to TextRecognizer.recognize(context, source))
      } catch (error: Exception) {
        throw CodedException(
          "ERR_TEXT_RECOGNITION",
          "Couldn't read that image: ${error.message}",
          error
        )
      }
    }

    AsyncFunction("getOnDeviceModelStatusAsync") Coroutine { ->
      geminiNano.status()
    }

    AsyncFunction("generateTextAsync") Coroutine { prompt: String ->
      geminiNano.generate(prompt)
    }

    OnDestroy {
      geminiNano.close()
    }
  }
}
