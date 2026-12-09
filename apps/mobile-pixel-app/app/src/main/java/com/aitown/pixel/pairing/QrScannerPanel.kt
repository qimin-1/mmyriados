package com.aitown.pixel.pairing

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

/**
 * Pairing by scanning the console's QR code.
 *
 * The panel previously offered only two text fields, so pairing meant typing a
 * LAN address and eight characters on a phone keyboard — and the address is the
 * one thing an operator cannot guess. The console now renders a real QR
 * (`<origin>/pair?code=…&device=…`), so the phone can read both values from it.
 *
 * Decoding runs on a single background executor with the camera's YUV planes
 * handed straight to ZXing: no bitmap allocation per frame, and only one frame
 * is in flight at a time.
 */
sealed interface ScanResult {
    data class Payload(val serverUrl: String, val pairingCode: String) : ScanResult
    data class Failed(val reason: String) : ScanResult
}

/**
 * Reads a pairing payload out of a scanned string.
 *
 * Accepts the QR the console produces (`http://host:port/pair?code=ABC&device=X`)
 * and a bare `code` as a convenience for a hand-written QR. Anything else is
 * refused rather than guessed at, because a wrong host sends a device secret to
 * a stranger.
 */
fun parsePairingPayload(raw: String): ScanResult {
    val text = raw.trim()
    if (text.isEmpty()) return ScanResult.Failed("二维码内容为空")

    val uri = runCatching { java.net.URI(text) }.getOrNull()
    if (uri != null && uri.scheme != null && uri.rawQuery != null) {
        val params = uri.rawQuery.split("&").mapNotNull { pair ->
            val idx = pair.indexOf('=')
            if (idx <= 0) null else pair.substring(0, idx) to pair.substring(idx + 1)
        }.toMap()
        val code = params["code"]?.trim().orEmpty()
        if (code.length < 4) {
            return ScanResult.Failed("二维码里没有配对码")
        }
        if (uri.scheme != "http" && uri.scheme != "https") {
            return ScanResult.Failed("只支持 http(s) 地址：${uri.scheme}")
        }
        // The origin, not the path: the pair endpoint is <origin>/pair.
        val origin = java.net.URI(uri.scheme, null, uri.host, uri.port, null, null, null).toString()
        return ScanResult.Payload(origin, code)
    }

    if (text.length in 4..32 && text.all { it.isLetterOrDigit() }) {
        return ScanResult.Failed("二维码只含配对码，还需填写服务器地址")
    }
    return ScanResult.Failed("这不是配对二维码")
}

/** Opens the camera permission prompt result; true when granted. */
fun hasCameraPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
        PackageManager.PERMISSION_GRANTED

@Composable
fun QrScannerPanel(
    onScanned: (ScanResult) -> Unit,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var lastError by remember { mutableStateOf<String?>(null) }
    val executor = remember { Executors.newSingleThreadExecutor() }
    val previewView = remember { PreviewView(context).apply { scaleType = PreviewView.ScaleType.FILL_CENTER } }

    DisposableEffect(Unit) {
        onDispose { executor.shutdown() }
    }

    LaunchedEffect(Unit) {
        if (!hasCameraPermission(context)) {
            onScanned(ScanResult.Failed("需要相机权限：请在系统设置中授予后重试"))
            return@LaunchedEffect
        }
        val providerFuture = ProcessCameraProvider.getInstance(context)
        providerFuture.addListener({
            val provider = providerFuture.get()
            val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
            analysis.setAnalyzer(executor) { image ->
                try {
                    val result = decodeFrame(image)
                    if (result != null) {
                        onScanned(result)
                    }
                } catch (err: Throwable) {
                    lastError = err.message ?: "解码失败"
                } finally {
                    image.close()
                }
            }
            runCatching {
                provider.unbindAll()
                provider.bindToLifecycle(
                    lifecycleOwner,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    preview,
                    analysis,
                )
            }.onFailure { lastError = it.message ?: "相机启动失败" }
        }, ContextCompat.getMainExecutor(context))
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
            Text(
                "对准控制台生成的配对二维码",
                color = Color(0xFFE2E8F0),
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.align(Alignment.TopCenter).padding(16.dp),
            )
        }
        lastError?.let { Text(it, color = Color(0xFFF87171), modifier = Modifier.padding(12.dp)) }
        Column(
            modifier = Modifier.fillMaxWidth().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedButton(onClick = onCancel, modifier = Modifier.fillMaxWidth()) {
                Text("改用手输配对码")
            }
        }
    }
}

/**
 * Decodes one camera frame.
 *
 * YUV planes are rotated in place by the sensor orientation before ZXing sees
 * them; without that, a QR is unreadable in portrait on every phone whose sensor
 * is mounted landscape.
 */
private fun decodeFrame(image: ImageProxy): ScanResult? {
    val width = image.width
    val height = image.height
    val yPlane = image.planes[0]
    val yBuffer = yPlane.buffer
    val bytes = ByteArray(yBuffer.remaining())
    yBuffer.get(bytes)

    val rotation = image.imageInfo.rotationDegrees
    val rotated = rotateY(bytes, width, height, rotation)
    val source = PlanarYUVLuminanceSource(
        rotated.data,
        rotated.width,
        rotated.height,
        0,
        0,
        rotated.width,
        rotated.height,
        false,
    )
    val bitmap = BinaryBitmap(HybridBinarizer(source))
    val hints = mapOf<DecodeHintType, Any>(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE))
    val text = runCatching { MultiFormatReader().apply { setHints(hints) }.decode(bitmap).text }
        .getOrNull() ?: return null
    return parsePairingPayload(text)
}

private class Rotated(val data: ByteArray, val width: Int, val height: Int)

/** Rotates a Y-plane buffer by 0/90/180/270 degrees. */
private fun rotateY(src: ByteArray, width: Int, height: Int, degrees: Int): Rotated {
    return when (degrees % 360) {
        90 -> Rotated(ByteArray(src.size).also { out ->
            for (y in 0 until height) for (x in 0 until width) {
                // (x, y) -> (y, height - 1 - x) in the rotated frame.
                out[(height - 1 - x) * height + y] = src[y * width + x]
            }
        }, height, width)
        180 -> Rotated(ByteArray(src.size).also { out ->
            for (i in src.indices) out[src.size - 1 - i] = src[i]
        }, width, height)
        270 -> Rotated(ByteArray(src.size).also { out ->
            for (y in 0 until height) for (x in 0 until width) {
                out[x * height + (width - 1 - y)] = src[y * width + x]
            }
        }, height, width)
        else -> Rotated(src, width, height)
    }
}
