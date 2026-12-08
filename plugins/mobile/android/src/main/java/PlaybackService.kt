package ai.qiaomu.subcast.mobileplugin

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.net.URL
import java.util.Locale
import kotlin.concurrent.thread

/**
 * Keeps SubCast alive while it plays (Android stops background apps otherwise), pauses on headphone disconnect,
 * and shows the media notification. Native podcast audio (PodcastAudio) owns MediaPlayer + AudioFocus directly;
 * WebView fallback audio/video still routes remote actions through onRemote.
 */
class PlaybackService : Service() {
    data class Info(
        val title: String,
        val artist: String?,
        val artwork: String?,
        val duration: Double,
        val position: Double,
        val rate: Double,
        val playing: Boolean,
        val skipForward: Int = 30,
        val skipBackward: Int = 15,
        val episodeId: String? = null,
    )

    companion object {
        private const val CHANNEL = "subcast-playback"
        private const val ID = 7300
        private const val ACTION = "ai.qiaomu.subcast.ACTION"
        private const val EXTRA_FROM_FGS = "ai.qiaomu.subcast.FROM_FGS"
        private const val BROADCAST_ACTION = "ai.qiaomu.subcast.MEDIA_ACTION"
        private const val CUSTOM_ACTION_SNIP = "ai.qiaomu.subcast.SNIP"
        var onRemote: ((String, Double?) -> Unit)? = null
        var onCancelBackgroundResume: (() -> Unit)? = null
        var nativeAudio: PodcastAudio? = null
        @Volatile private var info: Info? = null
        @Volatile private var instance: PlaybackService? = null
        @Volatile private var running = false
        @Volatile private var backgroundGraceUntilMs: Long = 0L
        @Volatile private var pendingPausedInfo: Info? = null
        private val mainHandler = Handler(Looper.getMainLooper())
        private var graceExpireRunnable: Runnable? = null
        private var art: Pair<String, Bitmap>? = null

        private fun isReadAloud(target: Info? = info): Boolean {
            return target?.episodeId?.startsWith("readaloud:") == true
        }

        fun shouldKeepWebViewActive(): Boolean {
            return info?.playing == true && (isReadAloud() || nativeAudio?.hasActivePlayer != true)
        }

        fun beginBackgroundTransition(durationMs: Long = 3_500L) {
            backgroundGraceUntilMs = SystemClock.elapsedRealtime() + durationMs
            graceExpireRunnable?.let { mainHandler.removeCallbacks(it) }
            val runnable = Runnable {
                graceExpireRunnable = null
                if (backgroundGraceUntilMs > 0L && SystemClock.elapsedRealtime() >= backgroundGraceUntilMs) {
                    backgroundGraceUntilMs = 0L
                    val deferred = pendingPausedInfo
                    pendingPausedInfo = null
                    if (deferred != null && !deferred.playing) {
                        info = deferred
                        val svc = instance
                        if (svc != null && running) {
                            svc.applyState(deferred, forceStartForeground = false)
                        }
                    }
                }
            }
            graceExpireRunnable = runnable
            mainHandler.postDelayed(runnable, durationMs + 50L)
        }

        fun endBackgroundTransition() {
            backgroundGraceUntilMs = 0L
            pendingPausedInfo = null
            graceExpireRunnable?.let { mainHandler.removeCallbacks(it) }
            graceExpireRunnable = null
        }

        fun update(ctx: Context, i: Info) {
            if (i.playing) {
                endBackgroundTransition()
            } else if ((isReadAloud(i) || nativeAudio?.hasActivePlayer != true) && SystemClock.elapsedRealtime() < backgroundGraceUntilMs) {
                pendingPausedInfo = i
                return
            }
            info = i
            val svc = instance
            if (svc != null && running) {
                mainHandler.post {
                    if (instance === svc && running) {
                        svc.applyState(i, forceStartForeground = false)
                    }
                }
                return
            }
            if (i.playing) {
                val intent = Intent(ctx, PlaybackService::class.java).putExtra(EXTRA_FROM_FGS, true)
                try {
                    ContextCompat.startForegroundService(ctx, intent)
                } catch (_: Exception) {}
            }
        }

        fun syncTransport(ctx: Context, playing: Boolean, position: Double, duration: Double) {
            val cur = info ?: return
            val updated = cur.copy(
                playing = playing,
                position = position,
                duration = if (duration > 0.0) duration else cur.duration,
            )
            update(ctx, updated)
        }

        fun stop(ctx: Context) {
            endBackgroundTransition()
            info = null
            if (running) ctx.stopService(Intent(ctx, PlaybackService::class.java))
        }
    }

    private lateinit var session: MediaSessionCompat
    private var inForeground = false
    private var noisyRegistered = false
    private var actionRegistered = false
    private var wake: PowerManager.WakeLock? = null

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                dispatchAction("interruption", null)
            }
        }
    }

    private val actionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != BROADCAST_ACTION) return
            val action = intent.getStringExtra(ACTION) ?: return
            dispatchAction(action, null)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        running = true
        ensureChannel()
        session = MediaSessionCompat(this, "SubCast")
        session.setCallback(object : MediaSessionCompat.Callback() {
            override fun onPlay() { dispatchAction("play", null) }
            override fun onPause() { dispatchAction("pause", null) }
            override fun onFastForward() { dispatchAction("forward", null) }
            override fun onRewind() { dispatchAction("back", null) }
            override fun onSkipToNext() { dispatchAction("forward", null) }
            override fun onSkipToPrevious() { dispatchAction("back", null) }
            override fun onSeekTo(pos: Long) { dispatchAction("seek", pos / 1000.0) }
            override fun onCustomAction(action: String?, extras: Bundle?) {
                if (action == CUSTOM_ACTION_SNIP) dispatchAction("snip", null)
            }
            override fun onStop() { dispatchAction("pause", null) }
        })
        session.isActive = true
        ContextCompat.registerReceiver(
            this,
            actionReceiver,
            IntentFilter(BROADCAST_ACTION),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        actionRegistered = true
        wake = (getSystemService(POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SubCast:playback")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val fromFgs = intent?.getBooleanExtra(EXTRA_FROM_FGS, false) == true
        val act = intent?.getStringExtra(ACTION)
        val cur = info
        if (cur == null) {
            if (fromFgs && !inForeground) {
                satisfyForegroundAndStop()
            } else {
                stopSelf()
            }
            return START_NOT_STICKY
        }
        if (act != null) {
            if (fromFgs && !inForeground) {
                val optimistic = if (act == "play") cur.copy(playing = true) else cur
                applyState(optimistic, forceStartForeground = true)
            }
            dispatchAction(act, null)
            return START_NOT_STICKY
        }
        applyState(cur, forceStartForeground = fromFgs)
        return START_NOT_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val zh = Locale.getDefault().language == "zh"
            val ch = NotificationChannel(CHANNEL, if (zh) "播客播放" else "Playback", NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(ch)
        }
    }

    private fun satisfyForegroundAndStop() {
        ensureChannel()
        val placeholder = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_subcast)
            .setContentTitle("SubCast")
            .build()
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        try {
            ServiceCompat.startForeground(this, ID, placeholder, type)
            inForeground = true
        } catch (_: Exception) {}
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        inForeground = false
        stopSelf()
    }

    private fun dispatchAction(action: String, position: Double?) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { dispatchAction(action, position) }
            return
        }
        val native = if (isReadAloud()) null else nativeAudio?.takeIf { it.hasActivePlayer }
        if (action == "snip") {
            onRemote?.invoke("snip", native?.currentTimeSeconds ?: position)
            return
        }
        if (native != null) {
            if (action == "play") {
                info?.let {
                    val next = it.copy(playing = true)
                    info = next
                    applyState(next, forceStartForeground = true)
                }
            }
            when (action) {
                "play" -> native.nativePlay()
                "pause" -> native.nativePause()
                "interruption" -> native.nativeInterruption()
                "toggle" -> native.nativeToggle()
                "forward" -> native.nativeSkip((info?.skipForward ?: 30).toDouble())
                "back" -> native.nativeSkip(-(info?.skipBackward ?: 15).toDouble())
                "seek" -> if (position != null) native.nativeSeek(position)
            }
            return
        }
        val intendsPlay = action == "play" || (action == "toggle" && info?.playing != true)
        val intendsPause = action == "pause" || action == "interruption" || (action == "toggle" && info?.playing == true)
        if (intendsPlay) {
            endBackgroundTransition()
            info?.let {
                val next = it.copy(playing = true)
                info = next
                applyState(next, forceStartForeground = true)
            }
        } else if (intendsPause) {
            endBackgroundTransition()
            onCancelBackgroundResume?.invoke()
            info?.let {
                val next = it.copy(playing = false)
                info = next
                applyState(next, forceStartForeground = false)
            }
        }
        onRemote?.invoke(action, position)
    }

    private fun setNoisyListening(listen: Boolean) {
        if (listen && !noisyRegistered) {
            ContextCompat.registerReceiver(this, noisyReceiver, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED)
            noisyRegistered = true
        } else if (!listen && noisyRegistered) {
            try { unregisterReceiver(noisyReceiver) } catch (_: Exception) {}
            noisyRegistered = false
        }
    }

    private fun button(icon: Int, title: String, action: String): NotificationCompat.Action {
        val pi = if (action in setOf("play", "back", "forward")) {
            val svcIntent = Intent(this, PlaybackService::class.java)
                .putExtra(ACTION, action)
                .putExtra(EXTRA_FROM_FGS, true)
            if (Build.VERSION.SDK_INT >= 26) {
                PendingIntent.getForegroundService(this, action.hashCode(), svcIntent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            } else {
                PendingIntent.getService(this, action.hashCode(), svcIntent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            }
        } else {
            val bIntent = Intent(BROADCAST_ACTION)
                .setPackage(packageName)
                .putExtra(ACTION, action)
            PendingIntent.getBroadcast(this, action.hashCode(), bIntent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        return NotificationCompat.Action(icon, title, pi)
    }

    private fun applyState(i: Info, forceStartForeground: Boolean) {
        val meta = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, i.title)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, i.artist ?: "")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, (i.duration * 1000).toLong())
        val bitmap = art?.takeIf { it.first == i.artwork }?.second
        if (bitmap != null) meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, bitmap)
        else if (i.artwork != null) loadArt(i.artwork)
        session.setMetadata(meta.build())
        val zh = Locale.getDefault().language == "zh"
        session.setPlaybackState(PlaybackStateCompat.Builder()
            .setActions(PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or PlaybackStateCompat.ACTION_PLAY_PAUSE or
                PlaybackStateCompat.ACTION_SEEK_TO or PlaybackStateCompat.ACTION_FAST_FORWARD or PlaybackStateCompat.ACTION_REWIND or
                PlaybackStateCompat.ACTION_SKIP_TO_NEXT or PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS)
            .setState(if (i.playing) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED, (i.position * 1000).toLong(), if (i.playing) i.rate.toFloat() else 0f)
            .addCustomAction(PlaybackStateCompat.CustomAction.Builder(CUSTOM_ACTION_SNIP, if (zh) "抓金句" else "Snip", R.drawable.ic_stat_snip).build())
            .build())

        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_subcast)
            .setContentTitle(i.title)
            .setContentText(i.artist ?: "")
            .setLargeIcon(bitmap)
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(i.playing)
            .addAction(button(android.R.drawable.ic_media_rew, if (zh) "后退 ${i.skipBackward} 秒" else "-${i.skipBackward}s", "back"))
            .addAction(if (i.playing) button(android.R.drawable.ic_media_pause, if (zh) "暂停" else "Pause", "pause") else button(android.R.drawable.ic_media_play, if (zh) "播放" else "Play", "play"))
            .addAction(button(android.R.drawable.ic_media_ff, if (zh) "前进 ${i.skipForward} 秒" else "+${i.skipForward}s", "forward"))
            .addAction(button(R.drawable.ic_stat_snip, if (zh) "抓金句" else "Snip", "snip"))
            .setStyle(MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(0, 1, 2))
            .build()
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (i.playing) {
            try {
                ServiceCompat.startForeground(this, ID, n, type)
                inForeground = true
            } catch (_: Exception) {
                nm.notify(ID, n)
            }
            setNoisyListening(true)
            if (wake?.isHeld == false) wake?.acquire(6 * 60 * 60 * 1000L)
        } else {
            if (forceStartForeground && !inForeground) {
                try {
                    ServiceCompat.startForeground(this, ID, n, type)
                    inForeground = true
                } catch (_: Exception) {}
            }
            setNoisyListening(false)
            if (wake?.isHeld == true) wake?.release()
            if (inForeground) {
                // Paused: the notification stays (to resume) but can be swiped away.
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
                inForeground = false
            }
            nm.notify(ID, n)
        }
    }

    private fun loadArt(url: String) {
        thread {
            try {
                val bmp = URL(url).openStream().use { BitmapFactory.decodeStream(it) } ?: return@thread
                val scaled = Bitmap.createScaledBitmap(bmp, 256, 256 * bmp.height / maxOf(1, bmp.width), true)
                art = url to scaled
                info?.let { i ->
                    if (i.artwork == url) {
                        mainHandler.post {
                            if (running && instance === this) applyState(i, forceStartForeground = false)
                        }
                    }
                }
            } catch (_: Exception) {}
        }
    }

    override fun onDestroy() {
        instance = null
        running = false
        inForeground = false
        if (actionRegistered) {
            try { unregisterReceiver(actionReceiver) } catch (_: Exception) {}
            actionRegistered = false
        }
        setNoisyListening(false)
        if (wake?.isHeld == true) wake?.release()
        session.isActive = false
        session.release()
        super.onDestroy()
    }
}
