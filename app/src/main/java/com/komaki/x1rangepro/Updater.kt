package com.komaki.x1rangepro

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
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
    private const val API = "https://api.github.com/repos/$REPO/releases/tags/latest"

    private fun open(u: String): HttpURLConnection {
        val c = URL(u).openConnection() as HttpURLConnection
        c.connectTimeout = 12_000; c.readTimeout = 30_000; c.instanceFollowRedirects = true
        c.setRequestProperty("User-Agent", "KomakiX1RangePro-Updater")
        return c
    }

    fun installedBuild(act: MainActivity): Int =
        act.packageManager.getPackageInfo(act.packageName, 0).versionCode

    /** Returns JSON: {ok, newer, build, current, notes, url, size} or {ok:false, err}. */
    fun check(act: MainActivity): String = try {
        val c = open(API); c.setRequestProperty("Accept", "application/vnd.github+json")
        if (c.responseCode !in 200..299) throw Exception("HTTP ${c.responseCode}")
        val j = JSONObject(c.inputStream.bufferedReader().use { it.readText() }); c.disconnect()
        val body = j.optString("body")
        val build = Regex("build:(\\d+)").find(body)?.groupValues?.get(1)?.toInt() ?: 0
        val assets = j.optJSONArray("assets")
        var url = ""; var size = 0L
        if (assets != null) for (i in 0 until assets.length()) {
            val a = assets.getJSONObject(i)
            if (a.optString("name").endsWith(".apk")) { url = a.optString("browser_download_url"); size = a.optLong("size") }
        }
        val cur = installedBuild(act)
        JSONObject().put("ok", true).put("newer", build > cur && url.isNotEmpty()).put("build", build).put("current", cur)
            .put("url", url).put("size", size)
            .put("notes", Regex("notes:(.*)").find(body)?.groupValues?.get(1)?.trim() ?: "").toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("err", e.message ?: "failed").toString()
    }

    /** Downloads the APK into the app cache, reporting percent. Returns the file. */
    fun download(act: MainActivity, url: String, progress: (Int) -> Unit): File {
        val dir = File(act.cacheDir, "updates"); dir.mkdirs(); dir.listFiles()?.forEach { it.delete() }
        val out = File(dir, "update.apk")
        val c = open(url)
        if (c.responseCode !in 200..299) throw Exception("Download failed: HTTP ${c.responseCode}")
        val total = c.contentLengthLong
        c.inputStream.use { i -> out.outputStream().use { o ->
            val buf = ByteArray(64 * 1024); var done = 0L; var last = -1
            while (true) {
                val n = i.read(buf); if (n < 0) break
                o.write(buf, 0, n); done += n
                if (total > 0) { val p = (done * 100 / total).toInt(); if (p != last) { last = p; progress(p) } }
            }
        } }
        c.disconnect()
        if (out.length() < 100_000) throw Exception("Downloaded file is too small")
        return out
    }

    /** Opens Android's installer. If "install unknown apps" is not yet allowed, opens that switch instead. Returns false in that case. */
    fun install(act: MainActivity, apk: File): Boolean {
        if (!act.packageManager.canRequestPackageInstalls()) {
            act.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${act.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return false
        }
        val uri = FileProvider.getUriForFile(act, act.packageName + ".fileprovider", apk)
        act.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }
}
