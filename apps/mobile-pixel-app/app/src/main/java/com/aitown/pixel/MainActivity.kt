package com.aitown.pixel

import android.Manifest
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import com.aitown.pixel.sensor.EdgeUploaderService
import com.aitown.pixel.ui.PixelTownScreen

/**
 * Single-activity host.
 *
 * It owns the two things that must happen at the Activity level: requesting the
 * SMS runtime permission and starting the edge uploader once a credential
 * exists. Everything else lives in composables.
 */
class MainActivity : ComponentActivity() {

    private val requestSms =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            // The result is not stored anywhere: the permission tab re-reads the
            // real state on ON_RESUME, so a cached flag would only go stale.
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestSms.launch(Manifest.permission.POST_NOTIFICATIONS)
        }

        setContent {
            PixelTownScreen()
        }

        // Start the uploader only when paired; the service itself also checks,
        // this just avoids spinning one up on a fresh install.
        val store = com.aitown.pixel.pairing.CredentialStore(this)
        if (store.isPaired) {
            EdgeUploaderService.start(this)
        }
    }
}
