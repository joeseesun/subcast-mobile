/**
 * [INPUT]: depends on the release manifest that scripts/release-android.sh publishes (MANIFEST_URL), the plugin's
 *          SubcastFileProvider (cache-path) and the REQUEST_INSTALL_PACKAGES permission in the plugin manifest.
 * [OUTPUT]: exports AppUpdater: manifest() reads the latest Android release; download() fetches its APK and checks
 *           the sha256; installIntent() builds the system installer intent for that file.
 * [POS]: the sideload update path of the Android edition, called by MobilePlugin.checkUpdate / installUpdate.
 *        The URL is fixed here, never taken from the page. Android also refuses an APK signed by another key,
 *        so a tampered manifest cannot replace the app.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
package ai.qiaomu.subcast.mobileplugin

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

object AppUpdater {
    private const val MANIFEST_URL = "https://subcast.qiaomu.ai/download/mobile.json"
    private const val ALLOWED_HOST = "subcast.qiaomu.ai"

    data class Release(val version: String, val notes: String, val url: String, val sha256: String, val size: Long)

    private fun open(url: String): HttpURLConnection {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.setRequestProperty("Cache-Control", "no-cache")
        conn.instanceFollowRedirects = true
        return conn
    }

    /** Blocking: call off the main thread. */
    fun manifest(): Release {
        val conn = open(MANIFEST_URL)
        try {
            if (conn.responseCode != 200) throw IllegalStateException("manifest HTTP ${conn.responseCode}")
            val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val apk = json.getJSONObject("downloads").getJSONObject("android")
            val url = apk.getString("url")
            if (URL(url).host != ALLOWED_HOST || !url.startsWith("https://")) throw IllegalStateException("unexpected APK host")
            return Release(
                version = json.getString("version"),
                notes = json.optString("notes", ""),
                url = url,
                sha256 = apk.getString("sha256").lowercase(),
                size = apk.optLong("size", 0),
            )
        } finally {
            conn.disconnect()
        }
    }

    /** Blocking: downloads to cache/updates/, reuses a finished file with the right hash, reports (received, total). */
    fun download(context: Context, release: Release, progress: (Long, Long) -> Unit): File {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val target = File(dir, "SubCast-${release.version}.apk")
        if (target.exists() && sha256(target) == release.sha256) return target
        // Older update files are no longer useful.
        dir.listFiles()?.forEach { it.delete() }
        val part = File(dir, target.name + ".part")
        val conn = open(release.url)
        try {
            if (conn.responseCode != 200) throw IllegalStateException("APK HTTP ${conn.responseCode}")
            val total = conn.contentLengthLong.takeIf { it > 0 } ?: release.size
            var received = 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        received += n
                        val now = System.currentTimeMillis()
                        if (now - lastReport > 200) { lastReport = now; progress(received, total) }
                    }
                }
            }
            progress(received, total)
        } finally {
            conn.disconnect()
        }
        if (sha256(part) != release.sha256) {
            part.delete()
            throw IllegalStateException("checksum mismatch")
        }
        if (!part.renameTo(target)) throw IllegalStateException("cannot save the update")
        return target
    }

    fun installIntent(context: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(context, context.packageName + ".subcast.files", apk)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}
