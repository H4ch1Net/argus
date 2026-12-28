package net.h4ch1.argus

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.AssetManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.system.Os
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URL
import java.security.SecureRandom

/** JNI entry into nodejs-mobile (src/main/cpp/native-lib.cpp). */
object NodeBridge {
    init {
        System.loadLibrary("node")
        System.loadLibrary("native-lib")
    }

    /** Runs Node with these arguments on the calling thread; returns its exit code. */
    external fun startNodeWithArguments(arguments: Array<String>): Int
}

/** Where the app keeps its private files. Keys never leave app-private storage. */
class ArgusPaths(context: Context) {
    val root = File(context.filesDir, "argus")
    val keysFile = File(root, ".env")
    val logFile = File(root, "proxy.log")
    val portFile = File(root, "proxy.port")
    val configHome = File(root, "config")
    val project = File(context.filesDir, NodeProject.ASSET_ROOT)
}

/** Small settings shared by the phone UI, the car and the runtime. */
class Prefs(context: Context) {
    private val sp = context.applicationContext.getSharedPreferences("argus", Context.MODE_PRIVATE)

    var port: Int
        get() = sp.getInt("port", NodeRuntime.DEFAULT_PORT)
        set(v) = sp.edit().putInt("port", v).apply()

    /** Serve the proxy on the LAN too (off: loopback only, the default). */
    var lan: Boolean
        get() = sp.getBoolean("lan", false)
        set(v) = sp.edit().putBoolean("lan", v).apply()

    /** Hide the system bars (full screen), on by default. */
    var immersive: Boolean
        get() = sp.getBoolean("immersive", true)
        set(v) = sp.edit().putBoolean("immersive", v).apply()

    /**
     * The car's last layers: the start for a first run with no phone session
     * (the car shows the phone's layers once there is one; shell-car).
     */
    var carLayers: Set<String>
        get() = sp.getStringSet("carLayers", null)?.toSet() ?: CAR_DEFAULT_LAYERS
        set(v) = sp.edit().putStringSet("carLayers", v.toSet()).apply()

    /**
     * The car map's camera: "auto" (tilted, heading up, zoom by speed and the
     * next turn), "2d" (flat, heading up) or "north" (flat, north up). An
     * earlier build's "3d" reads as "auto".
     */
    var carView: String
        get() = sp.getString("carView", null)?.takeIf { it in CAR_VIEWS } ?: CAR_VIEWS.first()
        set(v) = sp.edit().putString("carView", v).apply()

    /** The car map's speed readout (SPEED in the car's LAYERS list), on by default. */
    var carSpeedo: Boolean
        get() = sp.getBoolean("carSpeedo", true)
        set(v) = sp.edit().putBoolean("carSpeedo", v).apply()

    /** The car's recent destinations, newest first: a JSON array of places (car/CarNav.kt). */
    var carRecents: String
        get() = sp.getString("carRecents", null) ?: "[]"
        set(v) = sp.edit().putString("carRecents", v).apply()

    /** Plan car routes without highways and freeways (the route preview's toggle). */
    var carAvoidHighways: Boolean
        get() = sp.getBoolean("carAvoidHighways", false)
        set(v) = sp.edit().putBoolean("carAvoidHighways", v).apply()

    /** A destination set on the phone, waiting for the car (car/CarLink.kt): JSON, or null. */
    var carWaiting: String?
        get() = sp.getString("carWaiting", null)
        set(v) = sp.edit().putString("carWaiting", v).apply()

    /** The layers HIDE took off the car map, for SHOW to bring back. */
    var carHidden: Set<String>
        get() = sp.getStringSet("carHidden", null)?.toSet() ?: emptySet()
        set(v) = sp.edit().putStringSet("carHidden", v.toSet()).apply()

    /** How often each layer was switched on in the car: the quick list's order. */
    fun carLayerUses(key: String): Int = sp.getInt("carUse.$key", 0)

    fun countCarLayer(key: String) = sp.edit().putInt("carUse.$key", carLayerUses(key) + 1).apply()

    /** Whether the car session has asked for the car data permissions (asked once). */
    var carDataAsked: Boolean
        get() = sp.getBoolean("carDataAsked", false)
        set(v) = sp.edit().putBoolean("carDataAsked", v).apply()

    /** The car's fuel tank in litres, 0 when not set (Settings, VEHICLE). */
    var tankLitres: Float
        get() = sp.getFloat("tankLitres", 0f)
        set(v) = sp.edit().putFloat("tankLitres", v).apply()

    /** Settings shows the tank in US gallons instead of litres. */
    var tankGallons: Boolean
        get() = sp.getBoolean("tankGallons", false)
        set(v) = sp.edit().putBoolean("tankGallons", v).apply()

    /** The car screen's VEHICLE strip (fuel and range while parked), on by default. */
    var carVehicleInfo: Boolean
        get() = sp.getBoolean("carVehicleInfo", true)
        set(v) = sp.edit().putBoolean("carVehicleInfo", v).apply()

    /**
     * Fuel level (percent) and odometer (metres) at the last fill-up the car
     * app saw: the start of the average consumption. -1 when none yet.
     */
    var fuelBaselinePct: Float
        get() = sp.getFloat("fuelBaselinePct", -1f)
        set(v) = sp.edit().putFloat("fuelBaselinePct", v).apply()

    var fuelBaselineOdoM: Long
        get() = sp.getLong("fuelBaselineOdoM", -1L)
        set(v) = sp.edit().putLong("fuelBaselineOdoM", v).apply()

    companion object {
        /** The DRIVE preset: what matters on the road (shell-car, CarLayers). */
        val CAR_DEFAULT_LAYERS = setOf("incidents", "chp", "trafficcams", "surveillance")

        /** The car's camera modes, in the camera button's order (shell-car/model.js VIEW_ORDER). */
        val CAR_VIEWS = listOf("auto", "2d", "north")
    }
}

/**
 * Unpacks the Node project (the built globe, the proxy and its runtime
 * dependencies, staged by scripts/android-bundle.mjs) from the APK's assets to
 * app-private storage, on first run and after every install or update. The
 * staging script writes argus-manifest.json with every file, so no slow
 * directory listing of the assets is needed.
 */
object NodeProject {
    const val ASSET_ROOT = "nodejs-project"
    private const val MANIFEST = "argus-manifest.json"

    fun ensure(context: Context, progress: (Int) -> Unit): File {
        val target = File(context.filesDir, ASSET_ROOT)
        val stamp = File(context.filesDir, "$ASSET_ROOT.stamp")
        val manifest = context.assets.open("$ASSET_ROOT/$MANIFEST").bufferedReader().use {
            JSONObject(it.readText())
        }
        @Suppress("DEPRECATION")
        val pkg = context.packageManager.getPackageInfo(context.packageName, 0)
        val want = "${manifest.optString("build")}:${pkg.lastUpdateTime}"
        if (File(target, "main.js").isFile && stamp.isFile && stamp.readText() == want) {
            return target
        }

        val files = manifest.getJSONArray("files")
        val tmp = File(context.filesDir, "$ASSET_ROOT.tmp")
        tmp.deleteRecursively()
        tmp.mkdirs()
        val buf = ByteArray(256 * 1024)
        var shown = -1
        for (i in 0 until files.length()) {
            val rel = files.getString(i)
            val parts = rel.split('/')
            if (rel.startsWith("/") || parts.any { it.isEmpty() || it == "." || it == ".." }) {
                throw IOException("bad path in $MANIFEST: $rel")
            }
            val out = File(tmp, rel)
            out.parentFile?.mkdirs()
            context.assets.open("$ASSET_ROOT/$rel", AssetManager.ACCESS_STREAMING).use { input ->
                FileOutputStream(out).use { output ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                    }
                }
            }
            val pct = (i + 1) * 100 / files.length()
            if (pct != shown) {
                shown = pct
                progress(pct)
            }
        }
        target.deleteRecursively()
        if (!tmp.renameTo(target)) throw IOException("could not move $tmp to $target")
        stamp.writeText(want)
        return target
    }
}

/**
 * The proxy, running on this phone: Node (nodejs-mobile) on a background
 * thread, serving the globe and every feed on http://127.0.0.1:<port>. Node
 * can start only once per process, so this is a process-wide singleton shared
 * by the phone activity and the Android Auto session. Restarting it (after new
 * keys, or the LAN switch) restarts the app process.
 */
object NodeRuntime {
    const val DEFAULT_PORT = 8787
    private const val TAG = "ArgusNode"
    private const val PORT_TRIES = 20
    private const val READY_TIMEOUT_MS = 120_000L

    sealed interface State {
        data class Starting(val step: String) : State
        data class Ready(val port: Int) : State
        data class Failed(val reason: String) : State
    }

    /**
     * The secret the proxy asks for before it changes or exports keys
     * (proxy/lib/setup.js), new at every start: any app on the phone can reach
     * the loopback port, only Argus's own page gets this (MainActivity's
     * ArgusAndroid.setupToken).
     */
    val setupToken: String by lazy {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        bytes.joinToString("") { "%02x".format(it) }
    }

    private val main = Handler(Looper.getMainLooper())
    private val listeners = LinkedHashSet<(State) -> Unit>()

    @Volatile
    var state: State = State.Starting("BOOT")
        private set

    @Volatile
    private var started = false

    @Volatile
    private var nodeExited = false

    /** Start the proxy once for this process (safe to call from anywhere). */
    fun start(context: Context) {
        val app = context.applicationContext
        synchronized(this) {
            if (started) return
            started = true
        }
        // V8 wants a deep stack; give Node's thread plenty.
        Thread(null, { boot(app) }, "argus-node", 16L * 1024 * 1024).start()
    }

    /**
     * Follow the runtime state on the main thread. Call on the main thread; the
     * listener gets the current state at once. Returns an unsubscribe.
     */
    fun observe(listener: (State) -> Unit): () -> Unit {
        listeners += listener
        listener(state)
        return { listeners -= listener }
    }

    /** The proxy's base URL once it is up, else null. */
    fun baseUrl(): String? = (state as? State.Ready)?.let { "http://127.0.0.1:${it.port}" }

    private fun publish(next: State) {
        state = next
        main.post { listeners.toList().forEach { it(next) } }
    }

    private fun boot(app: Context) {
        val paths = ArgusPaths(app)
        try {
            publish(State.Starting("UNPACK"))
            val project = NodeProject.ensure(app) { pct -> publish(State.Starting("UNPACK $pct%")) }
            paths.root.mkdirs()
            paths.configHome.mkdirs()
            paths.portFile.delete()

            val prefs = Prefs(app)
            val port = pickPort(prefs.port)
            // Node reads its settings from the environment (proxy/lib/config.js,
            // proxy/lib/env.js). Real environment values win over the keys file.
            setenv("HOME", app.filesDir.absolutePath)
            setenv("TMPDIR", app.cacheDir.absolutePath)
            setenv("XDG_CONFIG_HOME", paths.configHome.absolutePath)
            setenv("ARGUS_ENV_FILE", paths.keysFile.absolutePath)
            setenv("ARGUS_KEYS_FILE", paths.keysFile.absolutePath)
            setenv("ARGUS_PORT_FILE", paths.portFile.absolutePath)
            setenv("ARGUS_LOG_FILE", paths.logFile.absolutePath)
            setenv("PROXY_PORT", port.toString())
            setenv("PROXY_HOST", if (prefs.lan) "0.0.0.0" else "127.0.0.1")
            setenv("ARGUS_PLATFORM", "android-app")
            setenv("ARGUS_SETUP_TOKEN", setupToken)

            publish(State.Starting("PROXY_START"))
            Thread({ awaitHealth(app, paths) }, "argus-health").start()
            val entry = File(project, "main.js").absolutePath
            val code = NodeBridge.startNodeWithArguments(arrayOf("node", entry))
            nodeExited = true
            publish(State.Failed("Node stopped (exit code $code).\n\n${tail(paths.logFile)}"))
        } catch (t: Throwable) {
            Log.e(TAG, "proxy failed to start", t)
            nodeExited = true
            publish(State.Failed("${t.javaClass.simpleName}: ${t.message}\n\n${tail(paths.logFile)}"))
        }
    }

    private fun setenv(name: String, value: String) = Os.setenv(name, value, true)

    /** The preferred port when free, else the next free one from 8787 up (0: let Node choose). */
    private fun pickPort(preferred: Int): Int {
        val candidates = LinkedHashSet<Int>()
        candidates += preferred
        for (p in DEFAULT_PORT until DEFAULT_PORT + PORT_TRIES) candidates += p
        return candidates.firstOrNull { portFree(it) } ?: 0
    }

    private fun portFree(port: Int): Boolean =
        try {
            ServerSocket().use {
                it.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port))
            }
            true
        } catch (_: IOException) {
            false
        }

    private fun awaitHealth(app: Context, paths: ArgusPaths) {
        val deadline = SystemClock.elapsedRealtime() + READY_TIMEOUT_MS
        while (!nodeExited && SystemClock.elapsedRealtime() < deadline) {
            // Node writes this file while it starts: a read can race it (and
            // an exception on this thread would end the process).
            val port = try {
                paths.portFile.takeIf { it.isFile }?.readText()?.trim()?.toIntOrNull()
            } catch (_: IOException) {
                null
            }
            if (port != null && healthy(port)) {
                Prefs(app).port = port
                publish(State.Ready(port))
                return
            }
            Thread.sleep(200)
        }
        if (!nodeExited) {
            publish(State.Failed("The proxy did not answer /health.\n\n${tail(paths.logFile)}"))
        }
    }

    /** True when our proxy answers /health on this port. */
    fun healthy(port: Int): Boolean =
        try {
            val c = URL("http://127.0.0.1:$port/health").openConnection() as HttpURLConnection
            c.connectTimeout = 1000
            c.readTimeout = 3000
            c.useCaches = false
            try {
                c.responseCode == 200 &&
                    c.inputStream.bufferedReader().use { it.readText() }.contains("argus-proxy")
            } finally {
                c.disconnect()
            }
        } catch (_: IOException) {
            false
        }

    /**
     * The last lines of the proxy log, for error screens. Only the end of the
     * file is read: a log that has grown for weeks must not stall the screen
     * that shows it.
     */
    fun tail(file: File, lines: Int = 40): String =
        try {
            if (!file.isFile) {
                ""
            } else {
                RandomAccessFile(file, "r").use { f ->
                    val start = (f.length() - TAIL_BYTES).coerceAtLeast(0L)
                    val buf = ByteArray((f.length() - start).toInt())
                    f.seek(start)
                    f.readFully(buf)
                    val text = String(buf, Charsets.UTF_8)
                    // Starting mid-file: drop the partial first line.
                    val whole = if (start > 0) text.substringAfter('\n') else text
                    whole.lines().takeLast(lines).joinToString("\n")
                }
            }
        } catch (_: IOException) {
            ""
        }

    private const val TAIL_BYTES = 64L * 1024

    /**
     * Restart the app process (Node cannot be restarted in place): new keys and
     * the LAN switch take effect on the next start.
     */
    fun restartApp(context: Context) {
        val intent = Intent.makeRestartActivityTask(ComponentName(context, MainActivity::class.java))
        context.startActivity(intent)
        Runtime.getRuntime().exit(0)
    }
}
