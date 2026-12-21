package com.clocks.share

import android.Manifest
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.clocks.share.databinding.ActivityMainBinding
import com.google.mlkit.common.MlKitException
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import com.google.zxing.DecodeHintType
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    /** Android's own "Start recording or casting?" consent dialog. */
    private val projectionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val link = (ShareSession.state.value as? ShareState.Ready)?.link
            val data = result.data
            if (result.resultCode == RESULT_OK && data != null && link != null) {
                ShareSession.start(this, link, data)
            }
            // Declined: stay on the consent screen so the user can retry or cancel.
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            // Sharing works either way; the permission only makes the notification visible.
            requestScreenCapture()
        }

    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        result.contents?.let(::handleLinkText)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.shareButton.setOnClickListener { onShareClicked() }
        binding.cancelButton.setOnClickListener { ShareSession.cancel() }
        binding.stopButton.setOnClickListener { ShareSession.stop() }
        binding.scanButton.setOnClickListener { startScan() }
        binding.pasteButton.setOnClickListener { pasteLink() }

        if (savedInstanceState == null) handleIntent(intent)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                ShareSession.state.collect(::render)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        intent?.data?.toString()?.let(::handleLinkText)
    }

    private fun handleLinkText(text: String) {
        val link = JoinLink.parse(text)
        if (link == null) {
            toast(getString(R.string.invalid_link))
            return
        }
        if (!ShareSession.offer(this, link)) toast(getString(R.string.already_sharing))
    }

    private fun onShareClicked() {
        val needsNotificationPermission =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
        if (needsNotificationPermission) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            requestScreenCapture()
        }
    }

    private fun requestScreenCapture() {
        val manager = getSystemService(MediaProjectionManager::class.java)
        projectionLauncher.launch(manager.createScreenCaptureIntent())
    }

    /** Google's scanner (needs Play services; no camera permission for this app). */
    private fun startScan() {
        val options = GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .enableAutoZoom()
            .build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { barcode -> barcode.rawValue?.let(::handleLinkText) }
            .addOnFailureListener { e ->
                val cancelled = e is MlKitException &&
                    e.errorCode == MlKitException.CODE_SCANNER_CANCELLED
                // Not available on this phone (no Play services, module not
                // downloadable): use the built-in scanner instead.
                if (!cancelled) startFallbackScan()
            }
    }

    private fun startFallbackScan() {
        scanLauncher.launch(
            ScanOptions()
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt(getString(R.string.scan_prompt))
                .setBeepEnabled(false)
                .setOrientationLocked(false)
                // Slower per frame, but finds dense codes such as our join links.
                .addExtra(DecodeHintType.TRY_HARDER.name, true),
        )
    }

    private fun pasteLink() {
        val clipboard = getSystemService(ClipboardManager::class.java)
        val text = clipboard.primaryClip
            ?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)
            ?.coerceToText(this)
            ?.toString()
        if (text.isNullOrBlank()) toast(getString(R.string.clipboard_empty)) else handleLinkText(text)
    }

    private fun render(state: ShareState) {
        val (title, detail) = when (state) {
            ShareState.Idle -> getString(R.string.idle_title) to getString(R.string.idle_detail)
            is ShareState.Ready ->
                getString(R.string.consent_title) to
                    getString(R.string.consent_detail, state.link.serverHost)
            ShareState.Connecting -> getString(R.string.connecting_title) to ""
            ShareState.Sharing -> getString(R.string.sharing_title) to getString(R.string.sharing_detail)
            is ShareState.Ended -> getString(R.string.ended_title) to state.message
        }
        binding.titleText.text = title
        binding.detailText.text = detail
        binding.detailText.visibility = if (detail.isEmpty()) View.GONE else View.VISIBLE

        val ready = state is ShareState.Ready
        val active = state is ShareState.Connecting || state is ShareState.Sharing
        binding.shareButton.visibility = visibleIf(ready)
        binding.cancelButton.visibility = visibleIf(ready)
        binding.stopButton.visibility = visibleIf(active)
        binding.scanButton.visibility = visibleIf(!ready && !active)
        binding.pasteButton.visibility = visibleIf(!ready && !active)
    }

    private fun visibleIf(condition: Boolean) = if (condition) View.VISIBLE else View.GONE

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()
}
