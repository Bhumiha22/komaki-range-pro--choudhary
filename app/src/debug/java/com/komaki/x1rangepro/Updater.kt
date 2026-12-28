package com.komaki.x1rangepro

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Self-update from this app's own GitHub release ("latest").
 * The new APK is signed with the same key, so Android installs it OVER the old app and all app data is kept.
 */
object Updater {
    private const val REPO = "Bhumiha22/komaki-range-pro--choudhary"
    private const val VERSION_URL = "https://github.com/$REPO/releases/download/latest/version.json"
    private const val API_URL = "https://api.github.com/repos/$REPO/releases/tags/latest"

    private fun open(u: String): HttpURLConnection {
        val c = URL(u).openConnection() as HttpURLConnection
        c.connectTimeout = 12_000
        c.readTimeout = 30_000
        c.instanceFollowRedirects = true
        c.useCaches = false
        c.setRequestProperty("Cache-Control", "no-cache")
        c.setRequestProperty("User-Agent", "KomakiX1RangePro-Updater")
        return c
    }

    private fun fetchJson(url: String, accept: String? = null): JSONObject {
        val c = open(url)
        try {
            if (accept != null) c.setRequestProperty("Accept", accept)
            if (c.responseCode !in 200..299) throw Exception("HTTP ${c.responseCode}")
            return JSONObject(c.inputStream.bufferedReader().use { it.readText() })
        } finally {
            c.disconnect()
        }
    }

    private fun installedBuild(act: MainActivity): Long =
        PackageInfoCompat.getLongVersionCode(act.packageManager.getPackageInfo(act.packageName, 0))

    /** Fast path: static release asset (no GitHub API 60/hr rate limit). Falls back to the GitHub API. */
    private fun fetchMeta(): Triple<Long, String, Pair<String, Long>> {
        try {
            val j = fetchJson(VERSION_URL)
            val build = j.optLong("build", 0L)
            val url = j.optString("url")
            val size = j.optLong("size", 0L)
            val notes = j.optString("notes").trim()
            if (build > 0 && url.startsWith("https://github.com/")) {
                return Triple(build, notes, url to size)
            }
        } catch (_: Exception) {
            // Fall through to the GitHub API (handles older releases without version.json).
        }
        val j = fetchJson(API_URL, "application/vnd.github+json")
        val body = j.optString("body")
        val build = Regex("build:(\\d+)").find(body)?.groupValues?.get(1)?.toLong() ?: 0L
        val notes = Regex("notes:(.*)").find(body)?.groupValues?.get(1)?.trim() ?: ""
        var url = ""
        var size = 0L
        val assets = j.optJSONArray("assets")
        if (assets != null) for (i in 0 until assets.length()) {
            val a = assets.getJSONObject(i)
            if (a.optString("name").endsWith(".apk")) {
                url = a.optString("browser_download_url")
                size = a.optLong("size")
            }
        }
        return Triple(build, notes, url to size)
    }

    /** Returns JSON: {ok, newer, build, current, notes, url, size} or {ok:false, err}. */
    fun check(act: MainActivity): String = try {
        val (build, notes, asset) = fetchMeta()
        val (url, size) = asset
        val cur = installedBuild(act)
        val validUrl = url.startsWith("https://github.com/")
        JSONObject()
            .put("ok", true)
            .put("newer", build > cur && validUrl)
            .put("build", build)
            .put("current", cur)
            .put("url", if (validUrl) url else "")
            .put("size", size)
            .put("notes", notes)
            .toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("err", e.message ?: "failed").toString()
    }

    /** Downloads the APK into the app cache, reporting percent. Returns the file. */
    fun download(act: MainActivity, url: String, progress: (Int) -> Unit): File {
        val dir = File(act.cacheDir, "updates"); dir.mkdirs(); dir.listFiles()?.forEach { it.delete() }
        val out = File(dir, "update.apk")
        val c = open(url)
        try {
            if (c.responseCode !in 200..299) throw Exception("Download failed: HTTP ${c.responseCode}")
            val total = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) c.contentLengthLong else c.contentLength.toLong()
            c.inputStream.use { i ->
                out.outputStream().use { o ->
                    val buf = ByteArray(64 * 1024); var done = 0L; var last = -1
                    while (true) {
                        val n = i.read(buf); if (n < 0) break
                        o.write(buf, 0, n); done += n
                        if (total > 0) {
                            val p = (done * 100 / total).toInt()
                            if (p != last) { last = p; progress(p) }
                        }
                    }
                }
            }
        } finally {
            c.disconnect()
        }
        if (out.length() < 100_000) throw Exception("Downloaded file is too small")
        return out
    }

    /** Opens Android's installer. If "install unknown apps" is not yet allowed (API 26+), opens that switch instead. Returns false in that case. */
    fun install(act: MainActivity, apk: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !act.packageManager.canRequestPackageInstalls()) {
            act.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${act.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            return false
        }
        val intent = Intent(Intent.ACTION_VIEW).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            val uri = FileProvider.getUriForFile(act, act.packageName + ".fileprovider", apk)
            intent.setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } else {
            // Android 5.0–6.0 PackageInstaller requires a readable file:// URI rather than content://.
            val extDir = File(act.externalCacheDir ?: act.cacheDir, "updates").apply { mkdirs() }
            val extApk = File(extDir, "update.apk")
            if (extApk.canonicalPath != apk.canonicalPath) {
                apk.copyTo(extApk, overwrite = true)
            }
            extApk.setReadable(true, false)
            intent.setDataAndType(Uri.fromFile(extApk), "application/vnd.android.package-archive")
        }
        act.startActivity(intent)
        return true
    }
}
