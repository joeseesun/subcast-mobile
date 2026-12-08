package ai.qiaomu.subcast.mobileplugin

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future

@InvokeArg
class YouTubeSessionArgs {
    var action: String = ""
    var videoId: String? = null
    var url: String? = null
    var cookieHeader: String = ""
    var proxy: String = ""
    var script: String = ""
    var destination: String? = null
    var requestId: String? = null
}

/**
 * Hidden WebView + native HTTP/file bridge for youtube-session.js on Android (full sideload builds),
 * plus an in-app WebView sign-in dialog so Android users can connect their YouTube login session.
 */
class YouTubeSession(private val activity: Activity) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newCachedThreadPool()
    private val nonce = UUID.randomUUID().toString()
    private val requests = ConcurrentHashMap<Int, Future<*>>()
    private val connections = ConcurrentHashMap<Int, HttpURLConnection>()
    private val awakeReasons = mutableSetOf<String>()
    private val diagnosticEvents = mutableListOf<JSONObject>()

    private var browser: WebView? = null
    private var pending: Invoke? = null
    private var arguments: YouTubeSessionArgs? = null
    private var watchdog: Runnable? = null
    private var loaded = false
    private var activeProxy: String? = null
    private var audioStream: FileOutputStream? = null
    private var audioBytes: Long = 0

    companion object {
        private const val TAG = "SubCastYouTube"
        private val VALID_DIAG_RE = Regex("^[A-Za-z_ -]{1,64}$")
        private val ALLOWED_YT_PATHS = setOf("/", "/sw.js_data", "/iframe_api", "/api/timedtext", "/api/jnn/v1/GenerateIT")
        private val ALLOWED_WAA_PATHS = setOf("/\$rpc/google.internal.waa.v1.Waa/Create", "/\$rpc/google.internal.waa.v1.Waa/GenerateIT")
    }

    fun execute(invoke: Invoke, args: YouTubeSessionArgs) {
        when (args.action) {
            "workBegin", "workEnd" -> {
                val id = args.requestId
                if (id.isNullOrEmpty()) {
                    invoke.reject("YouTube 访问任务正在进行")
                    return
                }
                keepAwake(id, args.action == "workBegin")
                invoke.resolve(JSObject().apply { put("updated", true) })
                return
            }
            "cancel" -> {
                if (arguments?.requestId == args.requestId && !args.requestId.isNullOrEmpty()) {
                    fail("已取消", reset = true)
                }
                invoke.resolve(JSObject().apply { put("cancelled", true) })
                return
            }
            "clear" -> {
                if (pending != null) fail("YouTube 会话已移除", reset = true)
                else resetBrowser()
                activeProxy = null
                invoke.resolve(JSObject().apply { put("cleared", true) })
                return
            }
            "settings" -> {
                invoke.reject("Safari 扩展仅支持 iOS，请在 Android 上使用「登录 YouTube」或「导入 Cookie 文件」")
                return
            }
            "signIn" -> {
                presentSignInDialog(invoke)
                return
            }
        }

        if (pending != null) {
            invoke.reject("YouTube 访问任务正在进行")
            return
        }
        pending = invoke
        arguments = args
        diagnosticEvents.clear()
        audioBytes = 0
        keepAwake("youtube.request", true)
        record("execute", JSONObject().apply {
            put("action", args.action)
            put("connected", args.cookieHeader.isNotEmpty())
        })

        if (args.action == "download") {
            val path = args.destination
            if (path.isNullOrEmpty()) {
                fail("YouTube 音频保存路径缺失")
                return
            }
            val dest = File(path).canonicalFile
            val allowedRoots = listOfNotNull(
                activity.filesDir?.canonicalPath,
                activity.cacheDir?.canonicalPath,
                activity.dataDir?.canonicalPath,
            )
            if (allowedRoots.none { root -> dest.path.startsWith("$root/") }) {
                fail("YouTube 音频保存路径无效")
                return
            }
            try {
                dest.parentFile?.mkdirs()
                audioStream = FileOutputStream(dest, false)
            } catch (_: Exception) {
                fail("YouTube 音频文件无法创建")
                return
            }
        }

        val timeoutMs = if (args.action == "download") 900_000L else 75_000L
        val timeout = Runnable { fail("YouTube 访问超时，请检查网络或代理", reset = true) }
        watchdog = timeout
        mainHandler.postDelayed(timeout, timeoutMs)

        if (activeProxy != args.proxy) {
            resetBrowser()
            activeProxy = args.proxy
        }
        try {
            parseProxy(args.proxy)
            if (browser == null) prepare()
            if (loaded) runScript()
        } catch (_: Exception) {
            fail("YouTube 代理配置无效", reset = true)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun prepare() {
        val webView = WebView(activity)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            blockNetworkLoads = true
            mediaPlaybackRequiresUserGesture = true
            userAgentString = cleanMobileUserAgent(userAgentString)
        }
        webView.alpha = 0.01f
        webView.isFocusable = false
        webView.isClickable = false
        webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        webView.addJavascriptInterface(JsBridge(), "subcastYouTubeAndroid")
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String?) {
                val args = arguments ?: return
                val script = "window.__subcastNonce = ${JSONObject.quote(nonce)};\n${args.script}"
                view.evaluateJavascript(script) {
                    loaded = true
                    runScript()
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    fail("YouTube 浏览器模块加载失败", reset = true)
                }
            }
        }
        val root = activity.window?.decorView?.findViewById<ViewGroup>(android.R.id.content)
        root?.addView(webView, 0, FrameLayout.LayoutParams(1, 1))
        browser = webView
        webView.loadDataWithBaseURL(
            "https://www.youtube.com/",
            "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
            "text/html",
            "utf-8",
            null,
        )
    }

    private fun runScript() {
        val args = arguments ?: return
        val command = JSONObject().apply {
            put("action", args.action)
            put("videoId", args.videoId ?: "")
            put("url", args.url ?: "")
            put("cookieHeader", args.cookieHeader)
        }
        browser?.evaluateJavascript("window.__subcastYouTubeRun($command);", null)
    }

    private inner class JsBridge {
        @JavascriptInterface
        fun postMessage(raw: String) {
            mainHandler.post { handleMessage(raw) }
        }
    }

    private fun handleMessage(raw: String) {
        val body = try { JSONObject(raw) } catch (_: Exception) { return }
        if (body.optString("nonce") != nonce) return
        when (body.optString("kind")) {
            "fetch" -> handleFetch(body)
            "cancel" -> {
                val id = body.optInt("id", -1)
                if (id >= 0) {
                    connections.remove(id)?.disconnect()
                    requests.remove(id)?.cancel(true)
                }
            }
            "audioChunk" -> handleAudioChunk(body)
            "diagnostic" -> recordJavaScript(body)
            "done" -> {
                val invoke = pending
                val result = body.optJSONObject("result") ?: JSONObject()
                if (arguments?.action == "download") {
                    try {
                        audioStream?.flush()
                    } catch (_: Exception) {
                        fail("YouTube 音频写入失败", reset = true)
                        return
                    }
                    result.put("writtenBytes", audioBytes)
                }
                val diagnostics = JSONArray(diagnosticEvents)
                result.put("_diagnostics", diagnostics)
                finish()
                invoke?.resolve(toJSObject(result))
            }
            "error" -> {
                val msg = body.optString("message", "YouTube 访问失败")
                fail(msg, reset = false)
            }
        }
    }

    private fun handleFetch(body: JSONObject) {
        val id = body.optInt("id", -1)
        val urlText = body.optString("url", "")
        val method = body.optString("method", "GET")
        val headersObj = body.optJSONObject("headers")
        val encodedBody = body.optString("body", "")
        if (id < 0 || urlText.isEmpty()) return

        val parsed = try { URI(urlText) } catch (_: Exception) {
            respondHttp(JSONObject().apply { put("id", id); put("error", "YouTube 请求不在允许范围内") })
            return
        }
        if (!allowed(parsed)) {
            respondHttp(JSONObject().apply { put("id", id); put("error", "YouTube 请求不在允许范围内") })
            return
        }
        val cookieHeader = arguments?.cookieHeader.orEmpty()
        val proxySpec = arguments?.proxy.orEmpty()

        val future = executor.submit {
            executeHttp(id, parsed, method, headersObj, encodedBody, cookieHeader, proxySpec)
        }
        requests[id] = future
    }

    private fun executeHttp(
        id: Int,
        initialUri: URI,
        method: String,
        headersObj: JSONObject?,
        encodedBody: String,
        cookieHeader: String,
        proxySpec: String,
    ) {
        var conn: HttpURLConnection? = null
        try {
            val proxy = parseProxy(proxySpec)
            var currentUri = initialUri
            var redirects = 0
            while (true) {
                if (!allowed(currentUri)) {
                    throw SecurityException("YouTube 请求不在允许范围内")
                }
                val url = URL(currentUri.toString())
                conn = (if (proxy != null) url.openConnection(proxy) else url.openConnection()) as HttpURLConnection
                connections[id] = conn
                conn.instanceFollowRedirects = false
                conn.requestMethod = method
                conn.connectTimeout = 25_000
                conn.readTimeout = if (currentUri.host?.endsWith(".googlevideo.com") == true) 120_000 else 30_000
                conn.useCaches = false

                if (headersObj != null) {
                    val keys = headersObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val lower = k.lowercase()
                        if (lower == "cookie" || lower == "host" || lower == "content-length") continue
                        conn.setRequestProperty(k, headersObj.optString(k))
                    }
                }
                if (cookieHeader.isNotEmpty() && (currentUri.host == "www.youtube.com" || currentUri.host == "youtubei.googleapis.com")) {
                    conn.setRequestProperty("Cookie", cookieHeader)
                }
                if (encodedBody.isNotEmpty() && redirects == 0) {
                    val payload = Base64.decode(encodedBody, Base64.DEFAULT)
                    conn.doOutput = true
                    conn.outputStream.use { it.write(payload) }
                }

                val status = conn.responseCode
                if (status in listOf(301, 302, 303, 307, 308) && redirects < 5) {
                    val location = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (location.isNullOrEmpty()) break
                    currentUri = currentUri.resolve(location)
                    redirects++
                    continue
                }

                val limit = if (currentUri.host?.endsWith(".googlevideo.com") == true) 64 * 1024 * 1024 else 8 * 1024 * 1024
                val input = if (status >= 400) conn.errorStream else conn.inputStream
                val out = ByteArrayOutputStream()
                if (input != null) {
                    input.use { stream ->
                        val buf = ByteArray(16384)
                        while (true) {
                            val read = stream.read(buf)
                            if (read < 0) break
                            if (out.size() + read > limit) {
                                throw IllegalStateException("YouTube 响应过大或格式无效")
                            }
                            out.write(buf, 0, read)
                        }
                    }
                }
                val respHeaders = JSONObject()
                conn.headerFields?.forEach { (k, values) ->
                    if (k != null && !values.isNullOrEmpty()) {
                        val lower = k.lowercase()
                        if (lower != "set-cookie" && lower != "content-encoding") {
                            respHeaders.put(k, values.joinToString(", "))
                        }
                    }
                }
                val bodyB64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
                mainHandler.post {
                    record("http_completed", JSONObject().apply {
                        put("id", id)
                        put("path", currentUri.path ?: "")
                        put("statusCode", status)
                        put("bytes", out.size())
                    })
                    respondHttp(JSONObject().apply {
                        put("id", id)
                        put("status", status)
                        put("headers", respHeaders)
                        put("body", bodyB64)
                    })
                }
                break
            }
        } catch (e: Exception) {
            val msg = if (e is SecurityException || e is IllegalStateException) {
                e.message ?: "网络请求失败"
            } else {
                "网络请求失败（${e.javaClass.simpleName}）"
            }
            Log.w(TAG, "http error id=$id: ${e.message}")
            mainHandler.post {
                record("http_error", JSONObject().apply { put("id", id); put("reason", e.javaClass.simpleName) })
                respondHttp(JSONObject().apply { put("id", id); put("error", msg) })
            }
        } finally {
            connections.remove(id)
            requests.remove(id)
            conn?.disconnect()
        }
    }

    private fun handleAudioChunk(body: JSONObject) {
        val id = body.optInt("id", -1)
        val encoded = body.optString("body", "")
        val stream = audioStream
        if (id < 0 || encoded.isEmpty() || stream == null) {
            fail("YouTube 音频片段无效", reset = true)
            return
        }
        try {
            val data = Base64.decode(encoded, Base64.DEFAULT)
            if (data.size > 2 * 1024 * 1024) {
                fail("YouTube 音频片段无效", reset = true)
                return
            }
            stream.write(data)
            audioBytes += data.size
            val ack = JSONObject().apply { put("id", id) }
            browser?.evaluateJavascript("window.__subcastSaved($ack);", null)
        } catch (_: Exception) {
            fail("YouTube 音频写入失败", reset = true)
        }
    }

    private fun respondHttp(value: JSONObject) {
        browser?.evaluateJavascript("window.__subcastHTTP($value);", null)
    }

    private fun allowed(uri: URI): Boolean {
        if (uri.scheme != "https") return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        if (uri.port != -1 && uri.port != 443) return false
        val host = uri.host ?: return false
        val path = uri.path ?: ""
        if (host == "www.youtube.com") {
            return path in ALLOWED_YT_PATHS || path.startsWith("/youtubei/v1/") || path.startsWith("/s/player/")
        }
        if (host == "youtubei.googleapis.com") return path.startsWith("/youtubei/v1/")
        if (host.endsWith(".googlevideo.com")) return path == "/videoplayback"
        return host == "jnn-pa.googleapis.com" && path in ALLOWED_WAA_PATHS
    }

    private fun parseProxy(value: String): Proxy? {
        val trimmed = value.trim()
        if (trimmed.isEmpty()) return null
        val uri = URI(trimmed)
        val scheme = uri.scheme?.lowercase() ?: throw IllegalArgumentException("missing scheme")
        val host = uri.host ?: throw IllegalArgumentException("missing host")
        if (scheme !in setOf("http", "https", "socks5", "socks5h")) {
            throw IllegalArgumentException("unsupported scheme")
        }
        val port = if (uri.port > 0) uri.port else if (scheme == "https") 443 else 8080
        val type = if (scheme.startsWith("socks")) Proxy.Type.SOCKS else Proxy.Type.HTTP
        return Proxy(type, InetSocketAddress.createUnresolved(host, port))
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun presentSignInDialog(invoke: Invoke) {
        val isDark = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val bg = if (isDark) Color.parseColor("#191411") else Color.parseColor("#FAF7F1")
        val fg = if (isDark) Color.parseColor("#F5EFE6") else Color.parseColor("#1F1A17")
        val muted = if (isDark) Color.parseColor("#A89F95") else Color.parseColor("#6E655D")
        val accent = Color.parseColor("#C85A32")
        val dp = { v: Int -> TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), activity.resources.displayMetrics).toInt() }

        val dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar_Fullscreen)
        var settled = false
        val resolveOnce: (JSObject) -> Unit = { payload ->
            if (!settled) {
                settled = true
                dialog.dismiss()
                invoke.resolve(payload)
            }
        }

        val root = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(bg)
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        }

        val bar = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(12), dp(12), dp(12))
            setBackgroundColor(bg)
        }

        val cancelBtn = TextView(activity).apply {
            text = "取消"
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setPadding(dp(8), dp(6), dp(8), dp(6))
            setOnClickListener {
                resolveOnce(JSObject().apply { put("_error", "已取消") })
            }
        }

        val titleView = TextView(activity).apply {
            text = "登录 YouTube"
            setTextColor(fg)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val connectBtn = TextView(activity).apply {
            text = "连接 SubCast"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            background = GradientDrawable().apply {
                setColor(accent)
                cornerRadius = dp(18).toFloat()
            }
            setOnClickListener {
                val cm = CookieManager.getInstance()
                cm.flush()
                val merged = mergeCookies(
                    cm.getCookie("https://www.youtube.com"),
                    cm.getCookie("https://m.youtube.com"),
                )
                resolveOnce(JSObject().apply { put("cookieHeader", merged) })
            }
        }

        bar.addView(cancelBtn)
        bar.addView(titleView)
        bar.addView(connectBtn)

        val loginWebView = WebView(activity).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.userAgentString = cleanMobileUserAgent(settings.userAgentString)
            webChromeClient = WebChromeClient()
            webViewClient = WebViewClient()
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(loginWebView, true)
        loginWebView.loadUrl("https://m.youtube.com/")

        root.addView(bar)
        root.addView(loginWebView)
        dialog.setContentView(root)
        dialog.setOnDismissListener {
            loginWebView.stopLoading()
            loginWebView.destroy()
            if (!settled) {
                settled = true
                invoke.resolve(JSObject().apply { put("_error", "已取消") })
            }
        }
        dialog.show()
    }

    private fun mergeCookies(vararg headers: String?): String {
        val map = LinkedHashMap<String, String>()
        for (header in headers) {
            if (header.isNullOrBlank()) continue
            for (part in header.split(";")) {
                val idx = part.indexOf('=')
                if (idx <= 0) continue
                val name = part.substring(0, idx).trim()
                val value = part.substring(idx + 1).trim()
                if (name.isNotEmpty() && value.isNotEmpty()) {
                    map[name] = value
                }
            }
        }
        return map.entries.joinToString("; ") { "${it.key}=${it.value}" }
    }

    private fun cleanMobileUserAgent(raw: String?): String {
        val base = raw ?: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
        return base.replace("; wv", "").replace("Version/4.0 ", "")
    }

    private fun record(stage: String, fields: JSONObject = JSONObject()) {
        if (diagnosticEvents.size >= 200) return
        fields.put("stage", stage)
        fields.put("timestamp", System.currentTimeMillis() / 1000.0)
        diagnosticEvents.add(fields)
    }

    private fun recordJavaScript(body: JSONObject) {
        val fields = JSONObject()
        for (key in listOf("phase", "status", "reason", "errorName", "client")) {
            val v = body.optString(key, "")
            if (v.isNotEmpty() && VALID_DIAG_RE.matches(v)) fields.put(key, v)
        }
        for (key in listOf("loggedIn", "tracks", "formats", "audioFormats", "directAudio", "cipherAudio", "sabr")) {
            if (body.has(key)) fields.put(key, body.get(key))
        }
        record("javascript", fields)
    }

    private fun finish() {
        watchdog?.let { mainHandler.removeCallbacks(it) }
        watchdog = null
        connections.values.forEach { runCatching { it.disconnect() } }
        connections.clear()
        requests.values.forEach { it.cancel(true) }
        requests.clear()
        pending = null
        arguments = null
        runCatching { audioStream?.close() }
        audioStream = null
        keepAwake("youtube.request", false)
    }

    private fun fail(message: String, reset: Boolean = false) {
        val invoke = pending
        record("failed", JSONObject().apply {
            put("reason", "ANDROID_SESSION_FAILURE")
            put("audioBytes", audioBytes)
        })
        val diagnostics = JSONArray(diagnosticEvents)
        finish()
        if (reset) resetBrowser()
        Log.w(TAG, "failed=$message")
        invoke?.resolve(JSObject().apply {
            put("_error", message)
            put("_diagnostics", toJSArray(diagnostics))
        })
    }

    private fun resetBrowser() {
        browser?.let { wv ->
            wv.stopLoading()
            wv.removeJavascriptInterface("subcastYouTubeAndroid")
            (wv.parent as? ViewGroup)?.removeView(wv)
            wv.destroy()
        }
        browser = null
        loaded = false
    }

    private fun keepAwake(reason: String, active: Boolean) {
        if (active) {
            if (awakeReasons.isEmpty()) {
                activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
            awakeReasons.add(reason)
        } else {
            awakeReasons.remove(reason)
            if (awakeReasons.isEmpty()) {
                activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    private fun toJSObject(src: JSONObject): JSObject {
        val out = JSObject()
        val keys = src.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            when (val v = src.get(k)) {
                JSONObject.NULL -> out.put(k, JSONObject.NULL)
                is JSONObject -> out.put(k, toJSObject(v))
                is JSONArray -> out.put(k, toJSArray(v))
                else -> out.put(k, v)
            }
        }
        return out
    }

    private fun toJSArray(src: JSONArray): JSArray {
        val out = JSArray()
        for (i in 0 until src.length()) {
            when (val v = src.get(i)) {
                JSONObject.NULL -> out.put(JSONObject.NULL)
                is JSONObject -> out.put(toJSObject(v))
                is JSONArray -> out.put(toJSArray(v))
                else -> out.put(v)
            }
        }
        return out
    }
}
