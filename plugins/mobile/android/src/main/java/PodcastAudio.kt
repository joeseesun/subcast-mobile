package ai.qiaomu.subcast.mobileplugin

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import app.tauri.plugin.JSObject
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import kotlin.math.max
import kotlin.math.min

/**
 * Native Android podcast audio player backed by MediaPlayer + AudioFocusRequest.
 * Mirrors iOS PodcastAudio.swift so background playback and notification controls work
 * independently of WebView's lifecycle.
 */
class PodcastAudio(context: Context) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var session: String = ""
        private set
    var currentEpisodeId: String? = null
        private set

    val hasActivePlayer: Boolean
        get() = player != null
    val isPlayingOrWantsPlay: Boolean
        get() = wantsPlay || isActuallyPlaying()
    val currentTimeSeconds: Double
        get() = currentPosition()
    val durationSeconds: Double
        get() = currentDuration()

    var onNowPlayingRefresh: ((playing: Boolean, position: Double, duration: Double) -> Unit)? = null
    var notify: ((JSObject) -> Unit)? = null

    private var player: MediaPlayer? = null
    private var ready = false
    private var wantsPlay = false
    private var wasPlayingBeforeFocusLoss = false
    private var buffering = false
    private var seeking = false
    private var muted = false
    private var ducked = false
    private var rate: Float = 1f
    private var appliedSpeed: Float = 1f
    private var position: Double = 0.0
    private var durationSec: Double = 0.0
    private var bufferSec: Double = 0.0
    private var revision: Int = 0
    private var lastCheckpointAtMs: Long = 0L
    private var focusGranted = false
    private var focusRequest: AudioFocusRequest? = null
    private var prepareTimeoutRunnable: Runnable? = null
    private var tickerRunning = false

    private val speechAttributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        runOnMain {
            val mp = player ?: return@runOnMain
            when (change) {
                AudioManager.AUDIOFOCUS_LOSS -> {
                    wasPlayingBeforeFocusLoss = false
                    wantsPlay = false
                    ducked = false
                    pauseInternal()
                    abandonFocus()
                    saveCheckpoint(force = true)
                    onNowPlayingRefresh?.invoke(false, currentPosition(), currentDuration())
                    publish("interrupted")
                }
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                    val active = wantsPlay || isActuallyPlaying()
                    wasPlayingBeforeFocusLoss = active
                    wantsPlay = false
                    ducked = false
                    pauseInternal()
                    saveCheckpoint(force = true)
                    onNowPlayingRefresh?.invoke(false, currentPosition(), currentDuration())
                    publish("interrupted")
                }
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                    ducked = true
                    applyVolume()
                }
                AudioManager.AUDIOFOCUS_GAIN -> {
                    focusGranted = true
                    ducked = false
                    applyVolume()
                    if (wasPlayingBeforeFocusLoss) {
                        wasPlayingBeforeFocusLoss = false
                        wantsPlay = true
                        if (ready && player === mp) startInternal()
                        onNowPlayingRefresh?.invoke(true, currentPosition(), currentDuration())
                        publish("resumed")
                    }
                }
            }
        }
    }

    private val tickerRunnable = object : Runnable {
        override fun run() {
            if (!tickerRunning || player == null) return
            if (!wantsPlay && !isActuallyPlaying()) {
                tickerRunning = false
                return
            }
            saveCheckpoint(force = false)
            publish()
            mainHandler.postDelayed(this, 500L)
        }
    }

    fun readCheckpoint(): JSObject? {
        val raw = prefs.getString(CHECKPOINT_KEY, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            val episodeId = obj.optString("episodeId", "")
            val time = obj.optDouble("time", Double.NaN)
            val updatedAt = obj.optDouble("updatedAt", 0.0)
            if (episodeId.isEmpty() || !time.isFinite()) return null
            JSObject().apply {
                put("episodeId", episodeId)
                put("time", max(0.0, time))
                put("updatedAt", updatedAt)
            }
        } catch (_: Exception) {
            null
        }
    }

    fun saveCheckpoint(force: Boolean = false) {
        val episodeId = currentEpisodeId ?: return
        if (episodeId.isEmpty() || player == null) return
        val nowMs = System.currentTimeMillis()
        if (!force && nowMs - lastCheckpointAtMs < 5000L) return
        val t = currentPosition()
        if (!force && t <= 0.0) return
        lastCheckpointAtMs = nowMs
        val payload = JSONObject().apply {
            put("episodeId", episodeId)
            put("time", t)
            put("updatedAt", nowMs.toDouble())
        }.toString()
        prefs.edit().putString(CHECKPOINT_KEY, payload).apply()
    }

    fun nativePlay() {
        runOnMain {
            if (player == null) return@runOnMain
            wasPlayingBeforeFocusLoss = false
            wantsPlay = true
            if (ready) startInternal()
            val t = currentPosition()
            saveCheckpoint(force = true)
            onNowPlayingRefresh?.invoke(true, t, currentDuration())
            publish("remote")
        }
    }

    fun nativePause() {
        runOnMain {
            if (player == null) return@runOnMain
            wasPlayingBeforeFocusLoss = false
            wantsPlay = false
            pauseInternal()
            abandonFocus()
            val t = currentPosition()
            saveCheckpoint(force = true)
            onNowPlayingRefresh?.invoke(false, t, currentDuration())
            publish("remote")
        }
    }

    fun nativeInterruption() {
        runOnMain {
            if (player == null) return@runOnMain
            wasPlayingBeforeFocusLoss = false
            wantsPlay = false
            pauseInternal()
            abandonFocus()
            val t = currentPosition()
            saveCheckpoint(force = true)
            onNowPlayingRefresh?.invoke(false, t, currentDuration())
            publish("interrupted")
        }
    }

    fun nativeToggle() {
        runOnMain {
            if (player == null) return@runOnMain
            if (wantsPlay || isActuallyPlaying()) {
                nativePause()
            } else {
                nativePlay()
            }
        }
    }

    fun nativeSkip(deltaSeconds: Double) {
        runOnMain {
            if (player == null) return@runOnMain
            nativeSeek(currentPosition() + deltaSeconds)
        }
    }

    fun nativeSeek(seconds: Double) {
        runOnMain {
            val mp = player ?: return@runOnMain
            val dur = currentDuration()
            var target = max(0.0, seconds)
            if (dur > 0.0) target = min(target, dur)
            position = target
            val keepPlaying = wantsPlay || isActuallyPlaying()
            if (ready) {
                seekInternal(target)
                if (wantsPlay && player === mp && !isActuallyPlaying()) {
                    startInternal()
                }
            }
            saveCheckpoint(force = true)
            onNowPlayingRefresh?.invoke(keepPlaying, target, dur)
            publish("remote")
        }
    }

    fun apply(
        action: String,
        commandSession: String,
        episodeId: String?,
        url: String?,
        value: Double?,
        commandRate: Double?,
        commandRevision: Int?,
    ) {
        runOnMain {
            if (action == "reset") {
                stop()
                session = ""
                return@runOnMain
            }
            if (action == "status") {
                publish()
                return@runOnMain
            }
            if (action == "prepare") {
                val raw = url ?: return@runOnMain
                val scheme = Uri.parse(raw).scheme?.lowercase() ?: ""
                if (scheme !in setOf("http", "https", "file")) return@runOnMain
                stop()
                session = commandSession
                currentEpisodeId = episodeId
                position = max(0.0, value ?: 0.0)
                rate = (commandRate ?: 1.0).toFloat().coerceIn(0.5f, 3.0f)
                appliedSpeed = 1f
                muted = false
                ducked = false
                buffering = false
                seeking = false

                val mp = MediaPlayer()
                player = mp
                mp.setAudioAttributes(speechAttributes)
                mp.setWakeMode(appContext, PowerManager.PARTIAL_WAKE_LOCK)

                val sourceOk = try {
                    if (scheme == "file") {
                        val file = resolveLocalFile(raw)
                        if (file == null || !file.exists() || !file.isFile) {
                            false
                        } else {
                            FileInputStream(file).use { fis ->
                                mp.setDataSource(fis.fd)
                            }
                            true
                        }
                    } else {
                        mp.setDataSource(
                            appContext,
                            Uri.parse(raw),
                            mapOf("User-Agent" to "SubCast/1.0 (Android)"),
                        )
                        true
                    }
                } catch (_: Exception) {
                    false
                }

                if (!sourceOk) {
                    stopOnPrepareFailure(mp)
                    return@runOnMain
                }

                mp.setOnPreparedListener { prepared ->
                    if (player !== prepared) return@setOnPreparedListener
                    cancelPrepareTimeout()
                    ready = true
                    val dur = prepared.duration / 1000.0
                    durationSec = if (dur.isFinite() && dur > 0.0) dur else 0.0
                    if (scheme == "file") bufferSec = durationSec
                    if (durationSec > 0.0 && position >= durationSec - 1.0) position = 0.0
                    applyVolume()
                    if (position > 0.0) {
                        seekInternal(position)
                    }
                    if (wantsPlay) {
                        startInternal()
                    }
                    publish()
                }

                mp.setOnBufferingUpdateListener { bufferedMp, percent ->
                    if (player !== bufferedMp) return@setOnBufferingUpdateListener
                    if (durationSec > 0.0 && percent in 0..100) {
                        val nextBuf = durationSec * (percent / 100.0)
                        if (nextBuf != bufferSec) {
                            bufferSec = nextBuf
                            publish()
                        }
                    }
                }

                mp.setOnInfoListener { infoMp, what, _ ->
                    if (player !== infoMp) return@setOnInfoListener false
                    when (what) {
                        MediaPlayer.MEDIA_INFO_BUFFERING_START -> {
                            buffering = true
                            publish()
                        }
                        MediaPlayer.MEDIA_INFO_BUFFERING_END -> {
                            buffering = false
                            publish()
                        }
                    }
                    false
                }

                mp.setOnSeekCompleteListener { seekMp ->
                    if (player !== seekMp) return@setOnSeekCompleteListener
                    seeking = false
                    if (ready) {
                        val cur = seekMp.currentPosition / 1000.0
                        if (cur.isFinite() && cur >= 0.0) position = cur
                    }
                    if (wantsPlay && ready && !isActuallyPlaying()) {
                        startInternal()
                    }
                    publish()
                }

                mp.setOnCompletionListener { completedMp ->
                    if (player !== completedMp) return@setOnCompletionListener
                    wasPlayingBeforeFocusLoss = false
                    wantsPlay = false
                    buffering = false
                    seeking = false
                    stopTicker()
                    abandonFocus()
                    if (durationSec > 0.0) position = durationSec
                    saveCheckpoint(force = true)
                    onNowPlayingRefresh?.invoke(false, currentPosition(), durationSec)
                    publish("ended")
                }

                mp.setOnErrorListener { errMp, _, _ ->
                    if (player !== errMp) return@setOnErrorListener true
                    stopOnPrepareFailure(errMp)
                    true
                }

                schedulePrepareTimeout(mp)
                try {
                    mp.prepareAsync()
                } catch (_: Exception) {
                    stopOnPrepareFailure(mp)
                }
                return@runOnMain
            }

            if (commandSession != session || player == null) return@runOnMain
            if (commandRevision != null) revision = commandRevision

            when (action) {
                "dispose" -> {
                    stop()
                    return@runOnMain
                }
                "pause" -> {
                    wasPlayingBeforeFocusLoss = false
                    wantsPlay = false
                    pauseInternal()
                    abandonFocus()
                    saveCheckpoint(force = true)
                    onNowPlayingRefresh?.invoke(false, currentPosition(), currentDuration())
                }
                "toggle" -> {
                    if (wantsPlay || isActuallyPlaying()) {
                        wasPlayingBeforeFocusLoss = false
                        wantsPlay = false
                        pauseInternal()
                        abandonFocus()
                        saveCheckpoint(force = true)
                        onNowPlayingRefresh?.invoke(false, currentPosition(), currentDuration())
                    } else {
                        wasPlayingBeforeFocusLoss = false
                        wantsPlay = true
                        if (ready) startInternal()
                        onNowPlayingRefresh?.invoke(true, currentPosition(), currentDuration())
                    }
                }
                "play" -> {
                    wasPlayingBeforeFocusLoss = false
                    wantsPlay = true
                    if (ready) startInternal()
                    onNowPlayingRefresh?.invoke(true, currentPosition(), currentDuration())
                }
                "seek" -> {
                    val dur = currentDuration()
                    var target = max(0.0, value ?: 0.0)
                    if (dur > 0.0) target = min(target, dur)
                    position = target
                    wantsPlay = true
                    if (ready) {
                        seekInternal(target)
                        startInternal()
                    }
                    saveCheckpoint(force = true)
                    onNowPlayingRefresh?.invoke(true, target, dur)
                }
                "rate" -> {
                    rate = (value ?: 1.0).toFloat().coerceIn(0.5f, 3.0f)
                    if (ready && isActuallyPlaying()) {
                        applySpeed()
                    }
                }
                "mute" -> {
                    muted = (value ?: 0.0) != 0.0
                    applyVolume()
                    return@runOnMain
                }
                else -> return@runOnMain
            }
            publish()
        }
    }

    private fun stopOnPrepareFailure(mp: MediaPlayer) {
        cancelPrepareTimeout()
        stopTicker()
        ready = false
        wantsPlay = false
        buffering = false
        seeking = false
        abandonFocus()
        if (player === mp) {
            publish("failed")
            try { mp.release() } catch (_: Exception) {}
            player = null
            currentEpisodeId = null
        }
    }

    private fun resolveLocalFile(raw: String): File? {
        val stripped = raw.removePrefix("file://")
        val candidates = listOfNotNull(
            Uri.parse(raw).path,
            Uri.decode(stripped),
            stripped,
        )
        return candidates.asSequence().map { File(it) }.firstOrNull { it.exists() }
    }

    private fun schedulePrepareTimeout(mp: MediaPlayer) {
        cancelPrepareTimeout()
        val runnable = Runnable {
            if (player === mp && !ready) {
                stopOnPrepareFailure(mp)
            }
        }
        prepareTimeoutRunnable = runnable
        mainHandler.postDelayed(runnable, 25_000L)
    }

    private fun cancelPrepareTimeout() {
        prepareTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        prepareTimeoutRunnable = null
    }

    private fun seekInternal(targetSeconds: Double) {
        val mp = player ?: return
        seeking = true
        val ms = max(0L, (targetSeconds * 1000.0).toLong())
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                mp.seekTo(ms, MediaPlayer.SEEK_CLOSEST)
            } else {
                mp.seekTo(ms.toInt())
            }
        } catch (_: Exception) {
            seeking = false
        }
    }

    private fun startInternal() {
        val mp = player ?: return
        if (!ready) return
        val focusState = requestFocus()
        if (focusState == AudioManager.AUDIOFOCUS_REQUEST_FAILED) {
            wantsPlay = false
            onNowPlayingRefresh?.invoke(false, currentPosition(), currentDuration())
            return
        }
        if (focusState == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
            wasPlayingBeforeFocusLoss = true
            return
        }
        if (durationSec > 0.0 && currentPosition() >= durationSec - 0.1) {
            position = 0.0
            seekInternal(0.0)
        }
        applyVolume()
        applySpeed()
        try {
            if (!mp.isPlaying) mp.start()
            startTicker()
        } catch (_: Exception) {
            stopOnPrepareFailure(mp)
        }
    }

    private fun pauseInternal() {
        val mp = player ?: return
        position = currentPosition()
        try {
            if (mp.isPlaying) mp.pause()
        } catch (_: Exception) {}
        stopTicker()
    }

    private fun applySpeed() {
        val mp = player ?: return
        if (rate == 1f && appliedSpeed == 1f) return
        try {
            mp.playbackParams = mp.playbackParams.setSpeed(rate)
            appliedSpeed = rate
        } catch (_: Exception) {}
    }

    private fun applyVolume() {
        val mp = player ?: return
        val vol = when {
            muted -> 0f
            ducked -> 0.25f
            else -> 1f
        }
        try {
            mp.setVolume(vol, vol)
        } catch (_: Exception) {}
    }

    private fun requestFocus(): Int {
        if (focusGranted) return AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val req = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(speechAttributes)
                .setAcceptsDelayedFocusGain(true)
                .setWillPauseWhenDucked(false)
                .setOnAudioFocusChangeListener(focusListener, mainHandler)
                .build()
                .also { focusRequest = it }
            audioManager.requestAudioFocus(req)
        } else {
            @Suppress("DEPRECATION")
            audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
        }
        focusGranted = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        return result
    }

    private fun abandonFocus() {
        focusGranted = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            audioManager.abandonAudioFocus(focusListener)
        }
    }

    private fun startTicker() {
        if (tickerRunning) return
        tickerRunning = true
        mainHandler.removeCallbacks(tickerRunnable)
        mainHandler.postDelayed(tickerRunnable, 500L)
    }

    private fun stopTicker() {
        tickerRunning = false
        mainHandler.removeCallbacks(tickerRunnable)
    }

    private fun isActuallyPlaying(): Boolean {
        val mp = player ?: return false
        return try {
            ready && mp.isPlaying
        } catch (_: Exception) {
            false
        }
    }

    private fun currentPosition(): Double {
        val mp = player ?: return max(0.0, position)
        if (!ready || seeking) return max(0.0, position)
        return try {
            val sec = mp.currentPosition / 1000.0
            if (sec.isFinite() && sec >= 0.0) sec else max(0.0, position)
        } catch (_: Exception) {
            max(0.0, position)
        }
    }

    private fun currentDuration(): Double {
        if (durationSec.isFinite() && durationSec > 0.0) return durationSec
        val mp = player ?: return 0.0
        if (!ready) return 0.0
        return try {
            val sec = mp.duration / 1000.0
            if (sec.isFinite() && sec > 0.0) sec else 0.0
        } catch (_: Exception) {
            0.0
        }
    }

    private fun publish(event: String = "") {
        if (player == null) return
        val t = currentPosition()
        val d = currentDuration()
        val playing = isActuallyPlaying()
        val waiting = wantsPlay && (!ready || buffering || seeking || !playing)
        val buf = if (ready && bufferSec < t && playing) t else bufferSec
        val data = JSObject().apply {
            put("session", session)
            put("event", event)
            put("time", if (t.isFinite()) t else 0.0)
            put("duration", if (d.isFinite()) d else 0.0)
            put("buffer", if (buf.isFinite()) buf else 0.0)
            put("playing", playing)
            put("waiting", waiting)
            put("revision", revision)
        }
        notify?.invoke(data)
    }

    private fun stop() {
        saveCheckpoint(force = true)
        cancelPrepareTimeout()
        stopTicker()
        abandonFocus()
        val mp = player
        player = null
        if (mp != null) {
            mp.setOnPreparedListener(null)
            mp.setOnBufferingUpdateListener(null)
            mp.setOnInfoListener(null)
            mp.setOnCompletionListener(null)
            mp.setOnErrorListener(null)
            mp.setOnSeekCompleteListener(null)
            try { if (mp.isPlaying) mp.stop() } catch (_: Exception) {}
            try { mp.release() } catch (_: Exception) {}
        }
        currentEpisodeId = null
        ready = false
        wantsPlay = false
        wasPlayingBeforeFocusLoss = false
        buffering = false
        seeking = false
        muted = false
        ducked = false
        appliedSpeed = 1f
        durationSec = 0.0
        bufferSec = 0.0
        position = 0.0
        revision = 0
    }

    private fun runOnMain(work: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            work()
        } else {
            mainHandler.post(work)
        }
    }

    companion object {
        private const val PREFS_NAME = "subcast_playback"
        private const val CHECKPOINT_KEY = "last_playback"
    }
}
