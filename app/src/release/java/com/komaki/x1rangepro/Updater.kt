package com.komaki.x1rangepro

import java.io.File

/** No-op stub for Google Play release builds (self-update is disabled and installer code is excluded). */
object Updater {
    fun check(act: MainActivity): String = """{"ok":false,"err":"disabled"}"""
    fun download(act: MainActivity, url: String, progress: (Int) -> Unit): File =
        throw UnsupportedOperationException("Self-update is disabled in release builds")
    fun install(act: MainActivity, apk: File): Boolean = false
}
