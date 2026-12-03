package ai.qiaomu.subcast.mobile

import ai.qiaomu.subcast.mobileplugin.MobilePlugin
import ai.qiaomu.subcast.mobileplugin.PlaybackService
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var videoFullscreen = false
  @Volatile private var editingText = false
  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingBackgroundResume = false
  private var backgroundResumeRunnable: Runnable? = null

  // App handles in-page back navigation (sheets, dialogs, episode/show history) instead of WebView history.
  override val handleBackNavigation: Boolean = false

  private inner class AndroidBridge {
    @JavascriptInterface
    fun setFullscreen(on: Boolean) {
      runOnUiThread { setVideoFullscreen(on) }
    }

    @JavascriptInterface
    fun setEditing(on: Boolean) {
      editingText = on
    }
  }

  /** Suppress Android's floating Copy/Translate/Search toolbar during reading selection while keeping drag handles intact. */
  private fun wrapReadingActionMode(callback: ActionMode.Callback?): ActionMode.Callback? {
    if (callback == null || editingText) return callback
    if (callback is ActionMode.Callback2) {
      return object : ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
          val ok = callback.onCreateActionMode(mode, menu)
          if (!editingText) menu.clear()
          return ok
        }
        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
          val ok = callback.onPrepareActionMode(mode, menu)
          if (!editingText) menu.clear()
          return ok
        }
        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean =
          callback.onActionItemClicked(mode, item)
        override fun onDestroyActionMode(mode: ActionMode) =
          callback.onDestroyActionMode(mode)
        override fun onGetContentRect(mode: ActionMode, view: View?, outRect: Rect) =
          callback.onGetContentRect(mode, view, outRect)
      }
    }
    return object : ActionMode.Callback {
      override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        val ok = callback.onCreateActionMode(mode, menu)
        if (!editingText) menu.clear()
        return ok
      }
      override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
        val ok = callback.onPrepareActionMode(mode, menu)
        if (!editingText) menu.clear()
        return ok
      }
      override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean =
        callback.onActionItemClicked(mode, item)
      override fun onDestroyActionMode(mode: ActionMode) =
        callback.onDestroyActionMode(mode)
    }
  }

  override fun onWindowStartingActionMode(callback: ActionMode.Callback?): ActionMode? =
    super.onWindowStartingActionMode(wrapReadingActionMode(callback))

  override fun onWindowStartingActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? =
    super.onWindowStartingActionMode(wrapReadingActionMode(callback), type)

  /** Switches between immersive landscape video full screen (with SubCast bilingual subtitles) and normal portrait. */
  fun setVideoFullscreen(on: Boolean) {
    if (videoFullscreen == on) return
    videoFullscreen = on
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    if (on) {
      window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.systemBars())
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
      controller.show(WindowInsetsCompat.Type.systemBars())
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT)
    )
    super.onCreate(savedInstanceState)
    PlaybackService.onCancelBackgroundResume = { cancelBackgroundWebViewResume() }
    handleIncomingIntent(intent)

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (videoFullscreen) {
          setVideoFullscreen(false)
          appWebView?.evaluateJavascript("window.__subcastTheater && window.__subcastTheater(false)", null)
          return
        }
        val wv = appWebView
        if (wv == null) {
          moveTaskToBack(true)
          return
        }
        wv.evaluateJavascript("window.__subcastBack ? window.__subcastBack() : false") { result ->
          if (result != "true") {
            // Keep background podcast playback alive instead of finishing the activity.
            moveTaskToBack(true)
          }
        }
      }
    })
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    when (intent.action) {
      Intent.ACTION_VIEW -> {
        intent.data?.toString()?.let { MobilePlugin.pushIncomingUrl(it) }
      }
      Intent.ACTION_SEND -> {
        val stream = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        }
        if (stream != null) {
          MobilePlugin.pushIncomingUrl(stream.toString())
          return
        }
        val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim() ?: return
        val match = Regex("(https?|feed|feeds|itpc|pcast|podcast|podcasts|subcast)://\\S+", RegexOption.IGNORE_CASE).find(sharedText)
        val rawUrl = (match?.value ?: sharedText)
          .trimEnd('。', '，', '、', '；', '：', '！', '？', '）', '】', '》', '」', '』', ')', ']', '}', ',', '.', ';', '"', '\'')
        if (rawUrl.isNotEmpty()) {
          MobilePlugin.pushIncomingUrl(rawUrl)
        }
      }
    }
  }

  private fun cancelBackgroundWebViewResume() {
    pendingBackgroundResume = false
    backgroundResumeRunnable?.let { mainHandler.removeCallbacks(it) }
    backgroundResumeRunnable = null
  }

  private fun scheduleBackgroundWebViewResume(delayMs: Long) {
    backgroundResumeRunnable?.let { mainHandler.removeCallbacks(it) }
    val runnable = Runnable {
      backgroundResumeRunnable = null
      if (!pendingBackgroundResume) return@Runnable
      pendingBackgroundResume = false
      appWebView?.onResume()
      appWebView?.resumeTimers()
      MobilePlugin.instance?.resumeWebViewAfterBackground()
    }
    backgroundResumeRunnable = runnable
    mainHandler.postDelayed(runnable, delayMs)
  }

  override fun onPause() {
    val keepWebView = PlaybackService.shouldKeepWebViewActive()
    if (keepWebView) {
      pendingBackgroundResume = true
      PlaybackService.beginBackgroundTransition(3_500L)
      MobilePlugin.instance?.prepareWebViewBackgroundTransition()
    } else {
      cancelBackgroundWebViewResume()
    }
    super.onPause()
    if (pendingBackgroundResume) {
      scheduleBackgroundWebViewResume(450L)
    }
  }

  override fun onStop() {
    super.onStop()
    if (pendingBackgroundResume) {
      scheduleBackgroundWebViewResume(250L)
    }
  }

  override fun onResume() {
    val shouldResume = pendingBackgroundResume
    cancelBackgroundWebViewResume()
    PlaybackService.endBackgroundTransition()
    super.onResume()
    appWebView?.resumeTimers()
    if (shouldResume) {
      MobilePlugin.instance?.resumeWebViewAfterBackground()
    }
  }

  override fun onDestroy() {
    cancelBackgroundWebViewResume()
    PlaybackService.onCancelBackgroundResume = null
    super.onDestroy()
  }

  override fun onWebViewCreate(webView: WebView) {
    appWebView = webView
    webView.setBackgroundColor(Color.TRANSPARENT)
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    webView.addJavascriptInterface(AndroidBridge(), "SubcastAndroid")
    // Intercept YouTube's built-in fullscreen button (onShowCustomView) and route it to SubCast's landscape theater
    // mode so bilingual subtitles remain rendered on top of the full-screen video.
    val delegate = webView.webChromeClient
    webView.webChromeClient = object : WebChromeClient() {
      override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
        // Release YouTube's opaque custom view and expand SubCast's own theater container in landscape instead.
        callback?.onCustomViewHidden()
        runOnUiThread {
          val next = !videoFullscreen
          setVideoFullscreen(next)
          webView.evaluateJavascript("window.__subcastTheater && window.__subcastTheater($next)", null)
        }
      }

      override fun onHideCustomView() {
        runOnUiThread {
          if (videoFullscreen) {
            setVideoFullscreen(false)
            webView.evaluateJavascript("window.__subcastTheater && window.__subcastTheater(false)", null)
          }
        }
      }

      override fun getDefaultVideoPoster(): Bitmap? = delegate?.defaultVideoPoster ?: super.getDefaultVideoPoster()
      override fun onPermissionRequest(request: PermissionRequest?) { if (delegate != null) delegate.onPermissionRequest(request) else super.onPermissionRequest(request) }
      override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback?) { if (delegate != null) delegate.onGeolocationPermissionsShowPrompt(origin, callback) else super.onGeolocationPermissionsShowPrompt(origin, callback) }
      override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean = delegate?.onJsAlert(view, url, message, result) ?: super.onJsAlert(view, url, message, result)
      override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean = delegate?.onJsConfirm(view, url, message, result) ?: super.onJsConfirm(view, url, message, result)
      override fun onJsPrompt(view: WebView?, url: String?, message: String?, defaultValue: String?, result: JsPromptResult?): Boolean = delegate?.onJsPrompt(view, url, message, defaultValue, result) ?: super.onJsPrompt(view, url, message, defaultValue, result)
      override fun onShowFileChooser(wv: WebView?, filePathCallback: ValueCallback<Array<Uri>>?, fileChooserParams: FileChooserParams?): Boolean = delegate?.onShowFileChooser(wv, filePathCallback, fileChooserParams) ?: super.onShowFileChooser(wv, filePathCallback, fileChooserParams)
      override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean = delegate?.onConsoleMessage(consoleMessage) ?: super.onConsoleMessage(consoleMessage)
      override fun onReceivedTitle(view: WebView?, title: String?) { if (delegate != null) delegate.onReceivedTitle(view, title) else super.onReceivedTitle(view, title) }
    }
  }
}
