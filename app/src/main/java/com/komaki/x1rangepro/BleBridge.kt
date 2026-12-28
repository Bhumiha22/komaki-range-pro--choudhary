package com.komaki.x1rangepro

import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.location.LocationManager
import android.content.ContentValues
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.annotation.RequiresApi
import androidx.core.location.LocationManagerCompat
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume

/**
 * Native side of the Web Bluetooth shim (assets/ble-polyfill.js).
 * JS calls call(id, method, argsJson); the result comes back through window.__bleResult.
 * Android allows one GATT operation at a time per connection, so each Link serialises them.
 */
@SuppressLint("MissingPermission")
@Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
class BleBridge(private val act: MainActivity, private val web: WebView) {

    private class Err(val kind: String, msg: String) : Exception(msg)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val adapter: BluetoothAdapter? = (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
    private val prefs = act.getSharedPreferences("ble", Context.MODE_PRIVATE)
    private val links = ConcurrentHashMap<String, Link>()
    private val cccd: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    // ---------------------------------------------------------------- JS entry points

    @JavascriptInterface
    fun call(id: Int, method: String, args: String) {
        scope.launch {
            try {
                reply(id, true, handle(method, JSONObject(args)) ?: "")
            } catch (e: TimeoutCancellationException) {
                reply(id, false, "NetworkError:Timed out")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Err) {
                reply(id, false, "${e.kind}:${e.message}")
            } catch (e: Throwable) {
                reply(id, false, "NetworkError:${e.message}")
            }
        }
    }

    /** Latest battery level and range from the page, shown on the home-screen widget. */
    @JavascriptInterface
    fun saveStatus(soc: Int, rangeKm: Int, charging: Boolean, etaMin: Int) {
        StatusWidget.save(act.applicationContext, soc, rangeKm, charging, etaMin)
    }

    // ---- voice guidance & scooter assistant: pre-warmed local female TTS (zero connect delay) ----
    @RequiresApi(Build.VERSION_CODES.O)
    private object Api26Audio {
        fun build(attrs: AudioAttributes): AudioFocusRequest =
            AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(attrs).build()
        fun request(a: AudioManager, req: Any) = a.requestAudioFocus(req as AudioFocusRequest)
        fun abandon(a: AudioManager, req: Any) = a.abandonAudioFocusRequest(req as AudioFocusRequest)
    }

    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private val pendingSay = mutableListOf<Pair<String, Int>>()
    private val navAttrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focusReq: Any? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Api26Audio.build(navAttrs) else null
    private val audio: AudioManager? = act.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private fun requestFocus() {
        val a = audio ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusReq != null) {
            Api26Audio.request(a, focusReq)
        } else {
            a.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
        }
    }

    private fun abandonFocus() {
        val a = audio ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusReq != null) {
            Api26Audio.abandon(a, focusReq)
        } else {
            a.abandonAudioFocus(null)
        }
    }

    private fun pickFemaleVoice(e: TextToSpeech): android.speech.tts.Voice? = try {
        val femaleHints = listOf("-ena", "-enc", "-ene", "-sfg", "-tpf", "-tpc", "-iob", "-gba", "-gbc", "-gbg")
        val maleHints = listOf("-enb", "-end", "-iom", "-iol", "-tpd", "-gbb", "-gbd", "-rjs")
        val maleWord = Regex("(^|[^a-z])male([^a-z]|$)")
        val enVoices = e.voices?.filter { it.locale?.language.equals("en", ignoreCase = true) }.orEmpty()
        // Strictly prefer offline/local voices so speech starts instantly with no network delay or breakup.
        val pool = enVoices.filter { !it.isNetworkConnectionRequired }.ifEmpty { enVoices }
        pool.maxByOrNull { v ->
            val n = v.name.lowercase(Locale.ROOT)
            val country = v.locale.country.uppercase(Locale.ROOT)
            var score = 0
            if (country == "IN") score += 100
            else if (country == "US" || country == "GB") score += 40
            if (n.contains("female") || femaleHints.any { n.contains(it) }) score += 60
            if (!n.contains("female") && (maleWord.containsMatchIn(n) || maleHints.any { n.contains(it) })) score -= 80
            if (v.quality >= android.speech.tts.Voice.QUALITY_VERY_HIGH) score += 40
            else if (v.quality >= android.speech.tts.Voice.QUALITY_HIGH) score += 25
            score
        }
    } catch (_: Throwable) {
        null
    }

    private var activeUtterances = java.util.concurrent.atomic.AtomicInteger(0)

    private fun speakNow(text: String, mode: Int) {
        val e = tts ?: return
        if (mode == TextToSpeech.QUEUE_FLUSH) activeUtterances.set(0)
        if (activeUtterances.getAndIncrement() == 0) requestFocus()
        e.speak(text, mode, null, "v_${System.nanoTime()}")
    }

    private fun releaseFocusIfDone(id: String?) {
        if (id == "warm") return
        if (activeUtterances.decrementAndGet() <= 0) {
            activeUtterances.set(0)
            abandonFocus()
        }
    }

    private fun ensureTts() {
        if (tts != null) return
        tts = TextToSpeech(act.applicationContext) { status ->
            val e = tts
            if (status == TextToSpeech.SUCCESS && e != null) {
                val r = e.setLanguage(Locale("en", "IN"))
                if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) e.setLanguage(Locale.US)
                pickFemaleVoice(e)?.let { runCatching { e.voice = it } }
                e.setSpeechRate(1.0f)
                e.setPitch(1.0f)
                e.setAudioAttributes(navAttrs)
                e.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String?) {}
                    override fun onDone(id: String?) = releaseFocusIfDone(id)
                    override fun onError(id: String?) = releaseFocusIfDone(id)
                })
                ttsReady = true
                if (pendingSay.isNotEmpty()) {
                    pendingSay.toList().forEach { (t, m) -> speakNow(t, m) }
                    pendingSay.clear()
                } else {
                    // Silent warm-up loads the voice model into RAM ahead of scooter connect (no audio focus duck).
                    runCatching { e.playSilentUtterance(10, TextToSpeech.QUEUE_ADD, "warm") }
                }
            }
        }
    }

    init {
        act.runOnUiThread { ensureTts() }
    }

    private fun enqueueSpeech(text: String, mode: Int) {
        act.runOnUiThread {
            if (tts == null) {
                if (mode == TextToSpeech.QUEUE_FLUSH) pendingSay.clear()
                pendingSay.add(text to mode)
                ensureTts()
            } else if (ttsReady) {
                speakNow(text, mode)
            } else {
                if (mode == TextToSpeech.QUEUE_FLUSH) pendingSay.clear()
                pendingSay.add(text to mode)
            }
        }
    }

    @JavascriptInterface
    fun speak(text: String) = enqueueSpeech(text, TextToSpeech.QUEUE_FLUSH)

    @JavascriptInterface
    fun speakQueued(text: String) = enqueueSpeech(text, TextToSpeech.QUEUE_ADD)

    @JavascriptInterface
    fun stopSpeak() {
        act.runOnUiThread {
            pendingSay.clear()
            activeUtterances.set(0)
            tts?.stop()
            abandonFocus()
        }
    }

    @JavascriptInterface
    fun setKeepOn(on: Boolean) { act.runOnUiThread { act.setKeepOn(on) } }

    @JavascriptInterface
    fun setBackIntercept(on: Boolean) { act.backIntercept = on }

    @JavascriptInterface
    fun appVersion(): String = try {
        act.packageManager.getPackageInfo(act.packageName, 0).versionName ?: ""
    } catch (e: Exception) { "" }

    // ---- self-update (see Updater.kt) ----
    @JavascriptInterface
    fun canUpdate(): Boolean = BuildConfig.SELF_UPDATE

    @Volatile private var updApk: java.io.File? = null

    @JavascriptInterface
    fun checkUpdate() { if (!BuildConfig.SELF_UPDATE) return; scope.launch { val r = Updater.check(act); emit("window.__upd&&window.__upd(${JSONObject.quote(r)})") } }

    @JavascriptInterface
    fun downloadUpdate(url: String) {
        if (!BuildConfig.SELF_UPDATE) return
        if (!url.startsWith("https://github.com/")) {
            emit("window.__updErr&&window.__updErr(${JSONObject.quote("Invalid update URL")})")
            return
        }
        scope.launch {
            try {
                val f = Updater.download(act, url) { p -> emit("window.__updProg&&window.__updProg($p)") }
                updApk = f
                emit("window.__updProg&&window.__updProg(100)")
                installUpdate()
            } catch (e: Throwable) { emit("window.__updErr&&window.__updErr(${JSONObject.quote(e.message ?: "failed")})") }
        }
    }

    @JavascriptInterface
    fun installUpdate() {
        val f = updApk ?: return
        act.runOnUiThread {
            try { val ok = Updater.install(act, f); emit("window.__updReady&&window.__updReady($ok)") }
            catch (e: Throwable) { emit("window.__updErr&&window.__updErr(${JSONObject.quote(e.message ?: "install failed")})") }
        }
    }

    @JavascriptInterface
    fun setLightBars(light: Boolean) { act.runOnUiThread { act.setBarsLight(light) } }

    @JavascriptInterface
    fun keepAwake(on: Boolean) {
        act.runOnUiThread {
            if (on) act.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else act.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    @JavascriptInterface
    fun saveFile(name: String, mime: String, b64: String) {
        val safeName = File(name).name.ifEmpty { "komaki-backup.json" }
        scope.launch {
            try {
                val bytes = Base64.decode(b64, Base64.DEFAULT)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val cv = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, mime)
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    }
                    val uri = act.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv)
                        ?: throw Exception("Could not create download entry")
                    act.contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
                    toast("Saved to Downloads: $safeName")
                } else {
                    val ok = suspendCancellableCoroutine<Boolean> { c ->
                        act.runOnUiThread { act.requestStoragePermission { if (c.isActive) c.resume(it) } }
                    }
                    val dir = if (ok) {
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    } else {
                        act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: act.filesDir
                    }
                    dir.mkdirs()
                    val out = File(dir, safeName)
                    out.writeBytes(bytes)
                    if (ok) {
                        android.media.MediaScannerConnection.scanFile(act, arrayOf(out.absolutePath), arrayOf(mime), null)
                        toast("Saved to Downloads: $safeName")
                    } else {
                        toast("Saved to app folder: ${out.name}")
                    }
                }
            } catch (e: Throwable) {
                toast("Save failed: ${e.message}")
            }
        }
    }

    fun shutdown() {
        try { tts?.shutdown() } catch (e: Exception) {}
        scope.cancel()
        links.values.forEach { it.gatt?.close() }
        links.clear()
    }

    // ---------------------------------------------------------------- dispatch

    private suspend fun handle(method: String, a: JSONObject): String? = when (method) {
        "requestDevice" -> {
            ensureReady()
            val d = pick()
            prefs.edit().putString("addr", d.addr).putString("name", d.name ?: "").apply()
            JSONObject().put("id", d.addr).put("name", d.name ?: JSONObject.NULL).toString()
        }
        "getDevices" -> {
            val addr = prefs.getString("addr", null)
            val arr = JSONArray()
            if (addr != null && act.hasBlePermissions())
                arr.put(JSONObject().put("id", addr).put("name", prefs.getString("name", "")))
            arr.toString()
        }
        "http" -> httpGet(a.getString("url"))
        "connect" -> { ensureReady(); connect(a.getString("id")); null }
        "disconnect" -> { links[a.getString("id")]?.gatt?.disconnect(); null }
        "getService" -> {
            val l = link(a)
            if (l.gatt?.getService(UUID.fromString(a.getString("svc"))) == null) throw Err("NotFoundError", "Service not found")
            null
        }
        "getCharacteristic" -> {
            val p = chr(a).second.properties
            JSONObject()
                .put("read", p and BluetoothGattCharacteristic.PROPERTY_READ != 0)
                .put("write", p and BluetoothGattCharacteristic.PROPERTY_WRITE != 0)
                .put("writeWithoutResponse", p and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0)
                .put("notify", p and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0)
                .put("indicate", p and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0)
                .toString()
        }
        "startNotifications" -> { setNotify(a, true); null }
        "stopNotifications" -> { setNotify(a, false); null }
        "read" -> {
            val (l, c) = chr(a)
            l.exec { l.gatt!!.readCharacteristic(c) }
            JSONObject().put("v", Base64.encodeToString(l.readVal ?: ByteArray(0), Base64.NO_WRAP)).toString()
        }
        "write" -> {
            val (l, c) = chr(a)
            val bytes = Base64.decode(a.getString("v"), Base64.DEFAULT)
            val type = if (a.optBoolean("resp", true) && c.properties and BluetoothGattCharacteristic.PROPERTY_WRITE != 0)
                BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT else BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            l.exec {
                val g = l.gatt!!
                if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(c, bytes, type) == BluetoothStatusCodes.SUCCESS
                else { c.writeType = type; c.value = bytes; g.writeCharacteristic(c) }
            }
            null
        }
        else -> throw Err("NotSupportedError", "Unknown method $method")
    }

    private val allowedHosts = setOf(
        "photon.komoot.io",
        "nominatim.openstreetmap.org",
        "router.project-osrm.org",
        "routing.openstreetmap.de"
    )

    /** HTTPS GET for place search and routing, with an app User-Agent as the OpenStreetMap services require. */
    private suspend fun httpGet(url: String): String = withContext(Dispatchers.IO) {
        val u = java.net.URL(url)
        if (u.protocol != "https" || u.host !in allowedHosts) throw Err("SecurityError", "Host not allowed")
        val c = u.openConnection() as java.net.HttpURLConnection
        try {
            c.connectTimeout = 10_000; c.readTimeout = 20_000
            c.setRequestProperty("User-Agent", "KomakiX1RangePro/1.0 (Android scooter range app)")
            c.setRequestProperty("Accept", "application/json")
            c.setRequestProperty("Accept-Language", "en-IN,en")
            val code = c.responseCode
            if (code !in 200..299) throw Err("NetworkError", "HTTP $code")
            c.inputStream.bufferedReader().use { it.readText() }
        } finally {
            c.disconnect()
        }
    }

    private fun reply(id: Int, ok: Boolean, payload: String) {
        act.runOnUiThread {
            web.evaluateJavascript("__bleResult($id,$ok,${JSONObject.quote(payload)})", null)
        }
    }

    private fun emit(js: String) = act.runOnUiThread { web.evaluateJavascript(js, null) }
    private fun toast(m: String) = act.runOnUiThread { Toast.makeText(act, m, Toast.LENGTH_LONG).show() }

    // ---------------------------------------------------------------- permissions, scanning

    private suspend fun ensureReady() {
        val ok = suspendCancellableCoroutine<Boolean> { c ->
            act.runOnUiThread { act.requestBlePermissions { if (c.isActive) c.resume(it) } }
        }
        if (!ok) throw Err("SecurityError", "Bluetooth permission denied")
        if (adapter == null || !adapter.isEnabled) throw Err("NetworkError", "Bluetooth is off. Turn it on and try again.")
    }

    /** Shows a bottom sheet fed by a live BLE scan; returns the device the user taps. */
    private suspend fun pick(): Found {
        val scanner = adapter?.bluetoothLeScanner ?: throw Err("NetworkError", "BLE scanner unavailable")
        val result = CompletableDeferred<Found?>()
        val found = LinkedHashMap<String, Found>()
        var sheet: ScanSheet? = null
        val svc = UUID.fromString("0000ff00-0000-1000-8000-00805f9b34fb")
        val cb = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, r: ScanResult) {
                val addr = r.device.address
                val name = r.scanRecord?.deviceName ?: r.device.name
                val likely = r.scanRecord?.serviceUuids?.any { it.uuid == svc } == true ||
                    (name ?: "").let { n -> listOf("komaki", "jbd", "bms", "xiaoxiang").any { n.contains(it, true) } }
                val f = found.getOrPut(addr) { Found(addr, name, r.rssi) }
                f.rssi = r.rssi
                if (name != null) f.name = name
                if (likely) f.likely = true
                sheet?.submit(found.values)
            }

            override fun onScanFailed(errorCode: Int) {
                result.completeExceptionally(Err("NetworkError", "Scan failed ($errorCode)"))
            }
        }
        act.runOnUiThread {
            sheet = ScanSheet(act, { result.complete(it) }, { result.complete(null) }).also { it.show() }
            scanner.startScan(null, ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), cb)
            val lm = act.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            if (lm != null && !LocationManagerCompat.isLocationEnabled(lm)) toast("Location is OFF. Turn it on, or the scan may find nothing.")
        }
        try {
            return result.await() ?: throw Err("NotFoundError", "No device selected")
        } finally {
            act.runOnUiThread { runCatching { scanner.stopScan(cb) }; sheet?.dismiss() }
        }
    }

    // ---------------------------------------------------------------- GATT

    private fun link(a: JSONObject): Link =
        links[a.getString("id")]?.takeIf { it.up } ?: throw Err("NetworkError", "GATT server not connected")

    private fun chr(a: JSONObject): Pair<Link, BluetoothGattCharacteristic> {
        val l = link(a)
        val s = l.gatt?.getService(UUID.fromString(a.getString("svc"))) ?: throw Err("NotFoundError", "Service not found")
        val c = s.getCharacteristic(UUID.fromString(a.getString("ch"))) ?: throw Err("NotFoundError", "Characteristic not found")
        return l to c
    }

    private suspend fun connect(addr: String) {
        links[addr]?.let {
            if (it.up) return
            it.gatt?.close(); links.remove(addr, it)
        }
        val link = Link(addr)
        links[addr] = link
        val dev = adapter!!.getRemoteDevice(addr)
        link.gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            dev.connectGatt(act, false, link, BluetoothDevice.TRANSPORT_LE)
        } else {
            dev.connectGatt(act, false, link)
        }
        try {
            withTimeout(15_000) { link.ready.await() }
        } catch (e: Throwable) {
            link.gatt?.close(); link.gatt = null; links.remove(addr, link)
            throw if (e is TimeoutCancellationException) Err("NetworkError", "Connection timed out") else e
        }
    }

    private suspend fun setNotify(a: JSONObject, on: Boolean) {
        val (l, c) = chr(a)
        val g = l.gatt!!
        val desc = c.getDescriptor(cccd) ?: throw Err("NotSupportedError", "Characteristic has no CCCD")
        val value = when {
            !on -> BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
            c.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0 -> BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            else -> BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
        }
        g.setCharacteristicNotification(c, on)
        l.exec {
            if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(desc, value) == BluetoothStatusCodes.SUCCESS
            else { desc.value = value; g.writeDescriptor(desc) }
        }
    }

    private inner class Link(val addr: String) : BluetoothGattCallback() {
        @Volatile var gatt: BluetoothGatt? = null
        @Volatile var up = false
        @Volatile var op: CompletableDeferred<Int>? = null
        @Volatile var readVal: ByteArray? = null
        val ready = CompletableDeferred<Unit>()
        private val lock = Mutex()

        suspend fun exec(start: () -> Boolean) {
            lock.withLock {
                val d = CompletableDeferred<Int>()
                op = d
                try {
                    if (!start()) throw Err("NetworkError", "GATT operation rejected")
                    val s = withTimeout(8_000) { d.await() }
                    if (s == -1) throw Err("NetworkError", "Disconnected")
                    if (s != BluetoothGatt.GATT_SUCCESS) throw Err("NetworkError", "GATT error $s")
                } finally {
                    op = null
                }
            }
        }

        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            gatt = g
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH) // short connection interval = faster data
                g.discoverServices()
            } else {
                val wasUp = up
                up = false
                ready.completeExceptionally(Err("NetworkError", "Disconnected (status $status)"))
                op?.complete(-1)
                g.close()
                gatt = null
                if (links.remove(addr, this) && wasUp) emit("__bleDisc(${JSONObject.quote(addr)})")
            }
        }

        private fun finish() { if (!ready.isCompleted) { up = true; ready.complete(Unit) } }

        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) = finish()

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            if (status == BluetoothGatt.GATT_SUCCESS) {
                // A larger MTU lets the scooter send a whole reading in one packet. Do not wait long for it.
                if (g.requestMtu(247)) scope.launch { delay(1500); finish() } else finish()
            } else {
                ready.completeExceptionally(Err("NetworkError", "Service discovery failed ($status)"))
                g.disconnect()
            }
        }

        override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            if (Build.VERSION.SDK_INT < 33) { readVal = c.value; op?.complete(status) }
        }

        override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray, status: Int) {
            readVal = value; op?.complete(status)
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            op?.complete(status)
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            op?.complete(status)
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            if (Build.VERSION.SDK_INT < 33) notifyJs(c, c.value)
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) {
            notifyJs(c, value)
        }

        private fun notifyJs(c: BluetoothGattCharacteristic, v: ByteArray) {
            val b64 = Base64.encodeToString(v, Base64.NO_WRAP)
            emit("__bleNotify(${JSONObject.quote(addr)},${JSONObject.quote(c.service.uuid.toString())}," +
                "${JSONObject.quote(c.uuid.toString())},${JSONObject.quote(b64)})")
        }
    }
}
