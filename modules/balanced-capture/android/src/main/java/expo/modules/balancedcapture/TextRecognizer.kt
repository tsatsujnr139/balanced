package expo.modules.balancedcapture

import android.content.Context
import android.net.Uri
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions

object TextRecognizer {
  /** Lines this close vertically (as a share of image height) are one row. */
  private const val ROW_TOLERANCE = 0.005

  /**
   * Recognised lines in reading order (top to bottom, then left to right), the
   * order the iOS module returns and the pattern parser expects.
   */
  fun recognize(context: Context, uri: Uri): String {
    val image = InputImage.fromFilePath(context, uri)
    val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
    try {
      val result = Tasks.await(recognizer.process(image))
      return inReadingOrder(result, image.height * ROW_TOLERANCE)
    } finally {
      recognizer.close()
    }
  }

  private fun inReadingOrder(result: Text, tolerance: Double): String {
    val lines = result.textBlocks
      .flatMap { it.lines }
      .sortedBy { it.boundingBox?.top ?: 0 }

    // Grouped into rows first: a "close enough" comparator isn't a valid sort order.
    val rows = mutableListOf<MutableList<Text.Line>>()
    for (line in lines) {
      val rowTop = rows.lastOrNull()?.first()?.boundingBox?.top
      val top = line.boundingBox?.top ?: 0
      if (rowTop != null && top - rowTop <= tolerance) {
        rows.last().add(line)
      } else {
        rows.add(mutableListOf(line))
      }
    }

    return rows
      .flatMap { row -> row.sortedBy { it.boundingBox?.left ?: 0 } }
      .joinToString("\n") { it.text }
  }
}
