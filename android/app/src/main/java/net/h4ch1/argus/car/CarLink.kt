package net.h4ch1.argus.car

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import net.h4ch1.argus.Prefs
import org.json.JSONException
import org.json.JSONObject

/**
 * The phone app and the car screen, joined: both run in this one process, so
 * a destination set on the phone goes straight to the car (CarNav.receive),
 * and the phone shows where the car is driving (core/nav/carLink.js). With no
 * car session the destination waits in Prefs for the next one, for WAIT_MS.
 *
 * send() and state are called from the phone page's WebView thread; the rest
 * runs on the main thread.
 */
object CarLink {
    private const val TAG = "ArgusCar"
    private const val MAX_JSON = 4_000
    private const val WAIT_MS = 6 * 60 * 60 * 1000L

    /** A destination this fresh is driven to at once; an older one is only shown. */
    private const val START_MS = 30 * 60 * 1000L
    private const val PUSH_MS = 5_000L

    private val main = Handler(Looper.getMainLooper())
    private val listeners = LinkedHashSet<(String) -> Unit>()

    @Volatile
    private var car: CarNav? = null
    private var navJson: String? = null
    private var navKey = ""
    private var waiting: String? = null
    private var pushedAt = 0L

    /** {"connected":bool,"waiting":name|null,"nav":{...}|null} for the phone page. */
    @Volatile
    var state: String = """{"connected":false}"""
        private set

    data class Waiting(val place: CarPlace, val avoidHighways: Boolean, val start: Boolean)

    // ------------------------------------------------------- phone's side

    /** From the phone page: {"place":{...},"avoidHighways":bool}. "car", "saved" or null. */
    fun send(context: Context, json: String?): String? {
        val body = json?.takeIf { it.length <= MAX_JSON } ?: return null
        val msg = try {
            JSONObject(body)
        } catch (e: JSONException) {
            Log.w(TAG, "bad destination from the phone", e)
            return null
        }
        val place = CarPlace.parse(msg.optJSONObject("place")) ?: return null
        val avoid = msg.optBoolean("avoidHighways", false)
        val app = context.applicationContext
        val live = car != null
        main.post {
            val nav = car
            if (nav == null || !nav.receive(place, avoid, autoStart = true)) keep(app, place, avoid)
        }
        return if (live) "car" else "saved"
    }

    /** The phone's END: the car's route ends, or the waiting destination is forgotten. */
    fun end(context: Context) {
        val app = context.applicationContext
        main.post {
            val nav = car
            if (nav != null && nav.navigating) nav.stop() else forget(app)
        }
    }

    /** Follow the state (the phone page, while it is in front). Returns an unsubscribe. */
    fun observe(context: Context, fn: (String) -> Unit): () -> Unit {
        load(context.applicationContext)
        rebuild()
        listeners += fn
        fn(state)
        return { listeners -= fn }
    }

    // --------------------------------------------------------- car's side

    fun attach(nav: CarNav) {
        car = nav
        navJson = null
        rebuild()
        push()
    }

    fun detach(nav: CarNav) {
        if (car !== nav) return // a newer session took over
        car = null
        navJson = null
        rebuild()
        push()
    }

    /** The car's progress: at once when it changes what it is doing, else every few seconds. */
    fun onNav(nav: CarNav, info: NavInfo?, json: String?) {
        if (car !== nav) return
        navJson = json
        rebuild()
        val key = "${info?.status}|${info?.destinationName}|${info?.routeId}"
        if (key != navKey || SystemClock.elapsedRealtime() - pushedAt >= PUSH_MS) {
            navKey = key
            push()
        }
    }

    /** The destination the phone left for this drive, once. */
    fun take(context: Context): Waiting? {
        val o = read(context) ?: return null
        forget(context)
        val place = CarPlace.parse(o.optJSONObject("place")) ?: return null
        val age = System.currentTimeMillis() - o.optLong("at", 0L)
        return Waiting(place, o.optBoolean("avoidHighways", false), start = age in 0..START_MS)
    }

    // ------------------------------------------------------------- waiting

    private fun keep(context: Context, place: CarPlace, avoid: Boolean) {
        Prefs(context).carWaiting = JSONObject()
            .put("place", place.toJson())
            .put("avoidHighways", avoid)
            .put("at", System.currentTimeMillis())
            .toString()
        waiting = place.name
        rebuild()
        push()
    }

    private fun forget(context: Context) {
        Prefs(context).carWaiting = null
        waiting = null
        rebuild()
        push()
    }

    private fun load(context: Context) {
        waiting = read(context)?.optJSONObject("place")?.optString("name")
    }

    private fun read(context: Context): JSONObject? {
        val json = Prefs(context).carWaiting ?: return null
        return try {
            JSONObject(json).takeIf { System.currentTimeMillis() - it.optLong("at", 0L) in 0..WAIT_MS }
        } catch (e: JSONException) {
            Log.w(TAG, "bad waiting destination", e)
            null
        }
    }

    private fun rebuild() {
        val name = waiting?.let { JSONObject.quote(it) } ?: "null"
        state = """{"connected":${car != null},"waiting":$name,"nav":${navJson ?: "null"}}"""
    }

    private fun push() {
        pushedAt = SystemClock.elapsedRealtime()
        val now = state
        listeners.toList().forEach { it(now) }
    }
}
