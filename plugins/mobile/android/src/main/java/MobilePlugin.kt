package ai.qiaomu.subcast.mobileplugin

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Looper
import android.print.PrintAttributes
import android.print.PrintManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Patterns
import android.view.HapticFeedbackConstants
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.ActivityResult
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction

@InvokeArg
class ShareArgs {
    var text: String? = null
    var path: String? = null
    var mime: String? = null
    var title: String? = null
}

@InvokeArg
class ExportPdfArgs {
    var title: String = ""
    var html: String = ""
}

@InvokeArg
class SavePhotoArgs {
    var path: String = ""
    var title: String? = null
}

@InvokeArg
class AppearanceArgs {
    var mode: String = "auto"
}

@InvokeArg
class ReadTextFileArgs {
    var url: String = ""
}

@InvokeArg
class NowPlayingArgs {
    var episodeId: String? = null
    var title: String = ""
    var artist: String? = null
    var artwork: String? = null
    var duration: Double? = null
    var position: Double? = null
    var rate: Double? = null
    var playing: Boolean = false
    var skipForward: Double? = null
    var skipBackward: Double? = null
}

@InvokeArg
class PodcastAudioArgs {
    var session: String = ""
    var action: String = ""
    var episodeId: String? = null
    var url: String? = null
    var value: Double? = null
    var rate: Double? = null
    var video: Boolean? = null
    var revision: Int? = null
}

/** Background audio (a media-playback foreground service), native MediaPlayer, the media notification and the share sheet. */
@TauriPlugin
class MobilePlugin(private val activity: Activity) : Plugin(activity) {
    private var askedNotifications = false
    private var pluginWebView: WebView? = null
    private var pdfWebView: WebView? = null
    private val podcast by lazy { PodcastAudio(activity.applicationContext) }
    private val youtubeAccess by lazy { YouTubeSession(activity) }

    companion object {
        private val pendingUrls = mutableListOf<String>()
        @Volatile
        private var listenerReady = false
        @Volatile
        var instance: MobilePlugin? = null

        @JvmStatic
        fun pushIncomingUrl(url: String) {
            val trimmed = url.trim()
            if (trimmed.isEmpty()) return
            val plugin = instance
            if (plugin != null && listenerReady) {
                val payload = JSObject().apply {
                    put("urls", org.json.JSONArray(listOf(trimmed)))
                }
                plugin.trigger("open-url", payload)
            } else {
                synchronized(pendingUrls) {
                    pendingUrls.add(trimmed)
                }
            }
        }
    }

    override fun load(webView: WebView) {
        instance = this
        listenerReady = false
        pluginWebView = webView
        PlaybackService.nativeAudio = podcast
        podcast.onNowPlayingRefresh = { playing, pos, dur ->
            PlaybackService.syncTransport(activity.applicationContext, playing, pos, dur)
        }
        podcast.notify = { data ->
            trigger("podcast", data)
        }
        // Media buttons in the notification / on a headset come back to the page as the `remote` event (WebView fallback).
        PlaybackService.onRemote = { action, position ->
            wakeWebViewAndTriggerRemote(action, position)
        }
        // A web view keeps playing in the background only if its timers and media are not paused with the activity.
        webView.settings.mediaPlaybackRequiresUserGesture = false
        // Edge-to-edge: Android's web view reports no env(safe-area-inset-*), so the page gets the status bar and
        // gesture bar heights as CSS variables (in CSS pixels).
        ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val d = v.resources.displayMetrics.density
            safeTop = bars.top / d
            safeBottom = bars.bottom / d
            safeLeft = bars.left / d
            safeRight = bars.right / d
            val imeBottom = maxOf(0f, (ime.bottom - bars.bottom) / d)
            v.post {
                webView.evaluateJavascript(
                    "document.documentElement.style.setProperty('--safe-top','${safeTop}px');" +
                        "document.documentElement.style.setProperty('--safe-bottom','${safeBottom}px');" +
                        "document.documentElement.style.setProperty('--safe-left','${safeLeft}px');" +
                        "document.documentElement.style.setProperty('--safe-right','${safeRight}px');" +
                        "document.documentElement.style.setProperty('--ime-bottom','${imeBottom}px');" +
                        "window.dispatchEvent(new CustomEvent('subcast-ime',{detail:{bottom:${imeBottom}}}));",
                    null,
                )
            }
            insets
        }
        webView.requestApplyInsets()
    }

    private var safeTop = 0f
    private var safeBottom = 0f
    private var safeLeft = 0f
    private var safeRight = 0f

    private fun runOnMain(work: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            work()
        } else {
            val wv = pluginWebView
            if (wv != null) wv.post(work) else activity.runOnUiThread(work)
        }
    }

    private fun wakeWebViewAndTriggerRemote(action: String, position: Double? = null) {
        runOnMain {
            pluginWebView?.onResume()
            pluginWebView?.resumeTimers()
            val data = JSObject()
            data.put("action", action)
            if (position != null) data.put("position", position)
            trigger("remote", data)
        }
    }

    fun prepareWebViewBackgroundTransition() {
        runOnMain {
            val data = JSObject()
            data.put("action", "background-prepare")
            trigger("remote", data)
        }
    }

    fun resumeWebViewAfterBackground() {
        wakeWebViewAndTriggerRemote("background-resume", null)
    }

    /** The bar heights, for a page that loaded after the insets arrived. */
    @Command
    fun insets(invoke: Invoke) {
        val r = JSObject()
        r.put("top", safeTop.toDouble())
        r.put("bottom", safeBottom.toDouble())
        r.put("left", safeLeft.toDouble())
        r.put("right", safeRight.toDouble())
        invoke.resolve(r)
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onPause() {
        podcast.saveCheckpoint(force = true)
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onStop() {
        podcast.saveCheckpoint(force = true)
    }

    @Command
    fun youtubeSession(invoke: Invoke) {
        val args = invoke.parseArgs(YouTubeSessionArgs::class.java)
        runOnMain {
            youtubeAccess.execute(invoke, args)
        }
    }

    @Command
    fun podcastAudio(invoke: Invoke) {
        val args = invoke.parseArgs(PodcastAudioArgs::class.java)
        if (args.action == "checkpoint") {
            val cp = podcast.readCheckpoint()
            if (cp != null) invoke.resolve(cp) else invoke.resolve()
            return
        }
        if (args.video == true) {
            invoke.reject("Native video is unavailable on Android")
            return
        }
        podcast.apply(
            action = args.action,
            commandSession = args.session,
            episodeId = args.episodeId,
            url = args.url,
            value = args.value,
            commandRate = args.rate,
            commandRevision = args.revision,
        )
        invoke.resolve()
    }

    @Command
    fun nowPlaying(invoke: Invoke) {
        val args = invoke.parseArgs(NowPlayingArgs::class.java)
        val sameEpisode = args.episodeId == null || args.episodeId == podcast.currentEpisodeId
        val useNative = podcast.hasActivePlayer && sameEpisode
        val effectivePlaying = if (useNative) podcast.isPlayingOrWantsPlay else args.playing
        val effectivePosition = if (useNative) podcast.currentTimeSeconds else (args.position ?: 0.0)
        val effectiveDuration = if (useNative && (args.duration ?: 0.0) <= 0.0) podcast.durationSeconds else (args.duration ?: 0.0)
        if (effectivePlaying && !askedNotifications && Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            askedNotifications = true
            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7301)
        }
        PlaybackService.update(
            activity,
            PlaybackService.Info(
                title = args.title,
                artist = args.artist,
                artwork = args.artwork,
                duration = effectiveDuration,
                position = effectivePosition,
                rate = args.rate ?: 1.0,
                playing = effectivePlaying,
                skipForward = (args.skipForward ?: 30.0).toInt(),
                skipBackward = (args.skipBackward ?: 15.0).toInt(),
                episodeId = args.episodeId,
            ),
        )
        invoke.resolve()
    }

    @Command
    fun clearNowPlaying(invoke: Invoke) {
        PlaybackService.stop(activity)
        invoke.resolve()
    }

    @Command
    fun selectionFeedback(invoke: Invoke) {
        val target = pluginWebView ?: activity.window?.decorView
        target?.post { target.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK) }
        invoke.resolve()
    }

    /** Latest Android release from subcast.qiaomu.ai: {version, notes, size}. Network work runs off the main thread. */
    @Command
    fun checkUpdate(invoke: Invoke) {
        Thread {
            try {
                val r = AppUpdater.manifest()
                invoke.resolve(JSObject().apply {
                    put("version", r.version)
                    put("notes", r.notes)
                    put("size", r.size)
                })
            } catch (e: Exception) {
                invoke.reject(e.message ?: "update check failed")
            }
        }.start()
    }

    /** Downloads the latest APK (event `update-progress`), checks its sha256, then opens the system installer. */
    @Command
    fun installUpdate(invoke: Invoke) {
        Thread {
            try {
                val release = AppUpdater.manifest()
                val apk = AppUpdater.download(activity, release) { received, total ->
                    runOnMain { trigger("update-progress", JSObject().apply { put("received", received); put("total", total) }) }
                }
                runOnMain {
                    try {
                        activity.startActivity(AppUpdater.installIntent(activity, apk))
                        invoke.resolve()
                    } catch (e: Exception) {
                        invoke.reject(e.message ?: "cannot open the installer")
                    }
                }
            } catch (e: Exception) {
                invoke.reject(e.message ?: "update failed")
            }
        }.start()
    }

    @Command
    fun share(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        val intent = Intent(Intent.ACTION_SEND)
        var file: File? = args.path?.let { File(it) }
        val text = args.text
        val titleName = args.title?.trim()
        val looksLikeFile = titleName != null && Regex("\\.(md|markdown|opml|srt|txt|json)$", RegexOption.IGNORE_CASE).containsMatchIn(titleName)
        if (file == null && text != null && titleName != null && (text.length > 2000 || looksLikeFile)) {
            // Long text or named export files (.md / .opml / .srt) go as a file for Obsidian / Notion / Feishu.
            val safeName = titleName
                .replace(Regex("[/\\\\:*?\"<>|\\r\\n]+"), "_")
                .take(100)
                .ifEmpty { "SubCast-export.txt" }
            file = File(activity.cacheDir, safeName).apply { writeText(text) }
        }
        if (file != null) {
            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".subcast.files", file)
            val inferredMime = when {
                file.name.endsWith(".png", ignoreCase = true) -> "image/png"
                file.name.endsWith(".jpg", ignoreCase = true) || file.name.endsWith(".jpeg", ignoreCase = true) -> "image/jpeg"
                file.name.endsWith(".md", ignoreCase = true) || file.name.endsWith(".markdown", ignoreCase = true) -> "text/markdown"
                file.name.endsWith(".opml", ignoreCase = true) || file.name.endsWith(".xml", ignoreCase = true) -> "text/xml"
                else -> "text/plain"
            }
            intent.type = args.mime ?: inferredMime
            intent.putExtra(Intent.EXTRA_STREAM, uri)
            intent.clipData = ClipData.newRawUri(args.title ?: file.name, uri)
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } else if (text != null) {
            intent.type = "text/plain"
            intent.putExtra(Intent.EXTRA_TEXT, text)
        } else {
            invoke.reject("nothing to share"); return
        }
        args.title?.let { intent.putExtra(Intent.EXTRA_SUBJECT, it) }
        val chooser = Intent.createChooser(intent, args.title)
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(chooser)
        invoke.resolve()
    }

    /** Renders an A4 HTML document into Android's native PDF print/save flow. */
    @Command
    fun exportPdf(invoke: Invoke) {
        val args = invoke.parseArgs(ExportPdfArgs::class.java)
        runOnMain {
            pdfWebView?.destroy()
            pdfWebView = null

            val wv = WebView(activity)
            wv.settings.apply {
                javaScriptEnabled = false
                allowFileAccess = false
                allowContentAccess = false
                defaultTextEncodingName = "utf-8"
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            pdfWebView = wv

            var finished = false
            wv.webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String?) {
                    if (finished) return
                    finished = true
                    val jobName = args.title.trim()
                        .replace(Regex("[/\\\\:*?\"<>|\\r\\n]+"), "_")
                        .take(80)
                        .ifEmpty { "SubCast" }
                    val printManager = activity.getSystemService(Context.PRINT_SERVICE) as? PrintManager
                    if (printManager == null) {
                        view.destroy()
                        if (pdfWebView === view) pdfWebView = null
                        invoke.reject("PDF export unavailable")
                        return
                    }
                    try {
                        val adapter = view.createPrintDocumentAdapter(jobName)
                        val attrs = PrintAttributes.Builder()
                            .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                            .setResolution(PrintAttributes.Resolution("pdf", "pdf", 300, 300))
                            .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                            .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
                            .build()
                        printManager.print(jobName, adapter, attrs)
                        invoke.resolve(JSObject().apply { put("ok", true) })
                    } catch (e: Exception) {
                        view.destroy()
                        if (pdfWebView === view) pdfWebView = null
                        invoke.reject(e.message ?: "PDF export failed")
                    }
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (finished || !request.isForMainFrame) return
                    finished = true
                    view.destroy()
                    if (pdfWebView === view) pdfWebView = null
                    invoke.reject(error.description?.toString() ?: "PDF export failed")
                }
            }
            wv.loadDataWithBaseURL("https://subcast.local/", args.html, "text/html", "UTF-8", null)
        }
    }

    @Command
    fun pickTextFile(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        startActivityForResult(invoke, intent, "onPickTextFileResult")
    }

    @ActivityCallback
    fun onPickTextFileResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) {
            invoke.resolve(null)
            return
        }
        val uri = result.data?.data
        if (uri == null) {
            invoke.resolve(null)
            return
        }
        try {
            invoke.resolve(readTextPayload(uri))
        } catch (e: Exception) {
            invoke.reject(e.message ?: "无法读取所选文件")
        }
    }

    @Command
    fun readTextFile(invoke: Invoke) {
        val args = invoke.parseArgs(ReadTextFileArgs::class.java)
        val raw = args.url.trim()
        if (raw.isEmpty()) {
            invoke.resolve(null)
            return
        }
        val uri = if (raw.startsWith("/")) Uri.fromFile(File(raw)) else Uri.parse(raw)
        try {
            invoke.resolve(readTextPayload(uri))
        } catch (e: Exception) {
            invoke.reject(e.message ?: "无法读取所选文件")
        }
    }

    @Command
    fun detectClipboardUrl(invoke: Invoke) {
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val text = clipboard?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(activity)?.toString()?.trim() ?: ""
        val hasUrl = text.isNotEmpty() && (Patterns.WEB_URL.matcher(text).find() || Regex("^(https?|feed|podcast)://", RegexOption.IGNORE_CASE).containsMatchIn(text))
        invoke.resolve(JSObject().apply { put("hasUrl", hasUrl) })
    }

    @Command
    fun readClipboardText(invoke: Invoke) {
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val text = clipboard?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(activity)?.toString()
        invoke.resolve(JSObject().apply { put("text", text) })
    }

    @Command
    fun takePendingUrls(invoke: Invoke) {
        listenerReady = true
        val items = synchronized(pendingUrls) {
            val copy = pendingUrls.toList()
            pendingUrls.clear()
            copy
        }
        invoke.resolve(JSObject().apply {
            put("urls", org.json.JSONArray(items))
        })
    }

    private fun readTextPayload(uri: Uri): JSObject {
        val name = queryDisplayName(uri) ?: uri.lastPathSegment ?: "subscriptions.opml"
        val bytes = activity.contentResolver.openInputStream(uri)?.use { input ->
            val maxBytes = 20 * 1024 * 1024
            val buf = ByteArray(8192)
            val out = ByteArrayOutputStream()
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                if (out.size() + n > maxBytes) {
                    throw IllegalArgumentException("文件过大，请选择 20 MB 以内的订阅文件")
                }
                out.write(buf, 0, n)
            }
            out.toByteArray()
        } ?: throw IllegalStateException("无法读取所选文件")
        val content = decodeTextBytes(bytes)
        return JSObject().apply {
            put("name", name)
            put("content", content)
        }
    }

    @Command
    fun savePhoto(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            invoke.resolve(JSObject().apply { put("saved", false) })
            return
        }
        val args = invoke.parseArgs(SavePhotoArgs::class.java)
        val file = File(args.path)
        if (!file.exists()) {
            invoke.reject("无法读取海报图片文件")
            return
        }
        val base = (args.title?.trim()?.takeIf { it.isNotEmpty() } ?: file.nameWithoutExtension)
            .replace(Regex("[/\\\\:*?\"<>|]"), "_")
            .take(60)
            .ifEmpty { "SubCast" }
        val displayName = if (base.endsWith(".png", ignoreCase = true)) base else "$base.png"
        val resolver = activity.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, displayName)
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
            put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/SubCast")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
        if (uri == null) {
            invoke.resolve(JSObject().apply { put("saved", false) })
            return
        }
        try {
            resolver.openOutputStream(uri)?.use { out ->
                file.inputStream().use { input -> input.copyTo(out) }
            } ?: run {
                resolver.delete(uri, null, null)
                invoke.resolve(JSObject().apply { put("saved", false) })
                return
            }
            values.clear()
            values.put(MediaStore.Images.Media.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            invoke.resolve(JSObject().apply { put("saved", true) })
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            invoke.reject(e.message ?: "无法保存到相册")
        }
    }

    @Command
    fun setAppearance(invoke: Invoke) {
        val mode = try { invoke.parseArgs(AppearanceArgs::class.java).mode } catch (_: Exception) { "auto" }
        val isDark = when (mode) {
            "dark" -> true
            "light" -> false
            else -> (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        }
        activity.runOnUiThread {
            activity.window.decorView.setBackgroundColor(Color.parseColor(if (isDark) "#191411" else "#FAF7F1"))
            val controller = WindowInsetsControllerCompat(activity.window, activity.window.decorView)
            controller.isAppearanceLightStatusBars = !isDark
            controller.isAppearanceLightNavigationBars = !isDark
            invoke.resolve()
        }
    }

    private fun queryDisplayName(uri: Uri): String? {
        return activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (index >= 0) cursor.getString(index) else null
            } else null
        }
    }

    private fun decodeTextBytes(bytes: ByteArray): String {
        if (bytes.size >= 2) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            if ((b0 == 0xFE && b1 == 0xFF) || (b0 == 0xFF && b1 == 0xFE)) {
                return String(bytes, Charsets.UTF_16)
            }
        }
        return try {
            Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString()
        } catch (_: Exception) {
            try {
                String(bytes, Charset.forName("GB18030"))
            } catch (_: Exception) {
                String(bytes, Charsets.UTF_8)
            }
        }
    }
}
