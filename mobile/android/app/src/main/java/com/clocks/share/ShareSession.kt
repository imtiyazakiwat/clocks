package com.clocks.share

import android.content.Context
import android.content.Intent
import android.util.DisplayMetrics
import android.view.WindowManager
import io.livekit.android.AudioOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.NoAudioHandler
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.VideoTrackPublishDefaults
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoEncoding
import io.livekit.android.room.track.screencapture.ScreenCaptureParams
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

sealed interface ShareState {
    /** No link yet. */
    data object Idle : ShareState

    /** A link was opened; waiting for the user to agree to share. */
    data class Ready(val link: JoinLink) : ShareState

    data object Connecting : ShareState

    data object Sharing : ShareState

    data class Ended(val message: String) : ShareState
}

private class LinkInactiveException :
    Exception("This link is no longer active. Generate a new one in Clocks.")

/**
 * Process-wide screen share session, so it survives activity recreation while
 * LiveKit's foreground service keeps the capture running in the background.
 *
 * To make the picture appear quickly, the room connection starts as soon as a
 * link is opened (while the user reads the consent screen), so only publishing
 * is left once they accept. Nothing is captured before they accept.
 */
object ShareSession {
    /** Must match DESKTOP_IDENTITY in src-tauri/src/mobile_share.rs. */
    private const val DESKTOP_IDENTITY = "clocks-desktop"

    /** Longest side of the captured picture. Sharp enough for text, light to encode. */
    private const val MAX_LONG_SIDE = 1280
    private const val MAX_FPS = 15
    private const val MAX_BITRATE = 2_000_000

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow<ShareState>(ShareState.Idle)
    val state: StateFlow<ShareState> = mutableState.asStateFlow()

    private var room: Room? = null
    private var roomLink: JoinLink? = null
    /** Completes once [room] is connected and the desktop is in it. */
    private var connected: Deferred<Unit>? = null
    private val jobs = mutableListOf<Job>()

    private val isActive: Boolean
        get() = state.value is ShareState.Connecting || state.value is ShareState.Sharing

    /**
     * Shows the consent screen for [link] and starts connecting in the
     * background. Returns false while already sharing.
     */
    fun offer(context: Context, link: JoinLink): Boolean {
        if (isActive) return false
        teardown()
        mutableState.value = ShareState.Ready(link)
        connect(context, link)
        return true
    }

    fun cancel() {
        if (state.value !is ShareState.Ready) return
        teardown()
        mutableState.value = ShareState.Idle
    }

    /** Starts sharing. [projectionData] is the result of the system consent dialog. */
    fun start(context: Context, link: JoinLink, projectionData: Intent) {
        if (isActive) return
        // Normally already connecting since offer(); reconnect if the process was restarted.
        if (room == null || roomLink != link) {
            teardown()
            connect(context, link)
        }
        val room = room ?: return
        val connected = connected ?: return
        mutableState.value = ShareState.Connecting

        jobs += scope.launch {
            try {
                connected.await()
                val started = withContext(Dispatchers.IO) {
                    room.localParticipant.setScreenShareEnabled(
                        true,
                        ScreenCaptureParams(
                            mediaProjectionPermissionResultData = projectionData,
                            // Called when the system stops the capture, e.g. from the status bar.
                            onStop = { scope.launch { stop("Screen sharing was stopped.") } },
                        ),
                    )
                }
                if (!started) {
                    stop("Could not start screen capture.")
                    return@launch
                }
                mutableState.value = ShareState.Sharing
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                stop(e.message ?: "Could not connect.")
            }
        }
    }

    /** Stops capture and leaves the room. Safe to call more than once. */
    fun stop(message: String = "You stopped sharing.") {
        if (room == null) return
        teardown()
        mutableState.value = ShareState.Ended(message)
    }

    private fun connect(context: Context, link: JoinLink) {
        val room = LiveKit.create(
            appContext = context.applicationContext,
            options = RoomOptions(
                screenShareTrackCaptureDefaults = LocalVideoTrackOptions(
                    isScreencast = true,
                    captureParams = captureParams(context),
                ),
                // One full-quality stream. With the SDK's default simulcast, the
                // viewer first gets a half-size 3 fps copy until bandwidth ramps up.
                screenShareTrackPublishDefaults = VideoTrackPublishDefaults(
                    videoEncoding = VideoEncoding(MAX_BITRATE, MAX_FPS),
                    simulcast = false,
                ),
            ),
            // Video only: leave the phone's audio routing alone.
            overrides = LiveKitOverrides(audioOptions = AudioOptions(audioHandler = NoAudioHandler())),
        )
        this.room = room
        roomLink = link

        jobs += scope.launch {
            room.events.collect { event ->
                when (event) {
                    is RoomEvent.ParticipantDisconnected ->
                        if (event.participant.identity?.value == DESKTOP_IDENTITY) {
                            stop("The computer ended the session.")
                        }
                    is RoomEvent.Disconnected -> stop("Disconnected from the session.")
                    else -> Unit
                }
            }
        }

        val connected = scope.async {
            room.connect(link.serverUrl, link.token)
            // Don't share into a room the desktop has already left.
            val desktopPresent = room.remoteParticipants.values.any {
                it.identity?.value == DESKTOP_IDENTITY
            }
            if (!desktopPresent) throw LinkInactiveException()
        }
        this.connected = connected
        jobs += connected
        // Report a dead link right away instead of after the user consents.
        jobs += scope.launch {
            try {
                connected.await()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                stop(e.message ?: "Could not connect.")
            }
        }
    }

    /** Scales the display down so its longest side is at most [MAX_LONG_SIDE]. */
    private fun captureParams(context: Context): VideoCaptureParameter {
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        context.getSystemService(WindowManager::class.java).defaultDisplay.getRealMetrics(metrics)
        val long = max(metrics.widthPixels, metrics.heightPixels)
        val short = min(metrics.widthPixels, metrics.heightPixels)
        val scale = min(1.0, MAX_LONG_SIDE / long.toDouble())
        fun even(v: Double) = max(2, (v.roundToInt() / 2) * 2)
        // The SDK reads width as the longest side and height as the shortest.
        return VideoCaptureParameter(even(long * scale), even(short * scale), MAX_FPS)
    }

    private fun teardown() {
        val room = room
        this.room = null
        roomLink = null
        connected = null
        jobs.forEach { it.cancel() }
        jobs.clear()
        room ?: return
        scope.launch {
            runCatching {
                withContext(Dispatchers.IO) {
                    room.localParticipant.setScreenShareEnabled(false)
                }
            }
            room.release()
        }
    }
}
