package net.h4ch1.argus.car

import android.Manifest
import android.annotation.SuppressLint
import android.app.Presentation
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.location.Location
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.Display
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.car.app.AppManager
import androidx.car.app.CarContext
import androidx.car.app.SurfaceCallback
import androidx.car.app.SurfaceContainer
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import net.h4ch1.argus.Ink
import net.h4ch1.argus.NodeRuntime
import net.h4ch1.argus.Prefs
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Draws the globe on the car display. Android Auto hands a navigation app a
 * Surface; a private VirtualDisplay renders onto it, and a Presentation on
 * that display hosts a WebView on the car shell
 * (http://127.0.0.1:<port>/?shell=car), served by the proxy on the phone.
 * Touch reaches the app as SurfaceCallback gestures, which are forwarded to
 * the page's window.argusCar (shell-car/index.js) in CSS pixels; the phone's
 * location is pushed the same way.
 *
 * The page runs on the phone's GPU beside whatever the phone draws, so it is
 * kept quiet: a drag or pinch reaches it at once and then at most once per
 * display frame (the host can send many events per frame, each a round trip
 * into the WebView), and it is paused (no rendering, no polling) whenever the car is not showing it.
 * Location is the exception: it runs for the whole car session (a moment
 * behind another screen must never leave the arrow standing still), and a
 * watchdog asks every source again when no fix has come for QUIET_MS.
 *
 * The same bridge carries navigation (CarNav: search, route preview, the
 * route's progress back), the layers (the page shows the phone's and reports
 * which are on; the LAYERS list switches them through it), and the car's own
 * data for the page's VEHICLE strip (CarStatsFeed).
 *
 * While the map runs, CarLocationService holds the process in the foreground
 * for location: on the car display Android otherwise treats the app as in the
 * background and stops handing out fixes on a locked phone.
 */
class CarMapRenderer(
    private val carContext: CarContext,
    lifecycle: Lifecycle,
) : SurfaceCallback, DefaultLifecycleObserver {
    private val main = Handler(Looper.getMainLooper())
    private val location = CarLocationFeed(carContext) { fix, source -> onFix(fix, source) }
    private val stats = CarStatsFeed(carContext) { pushCarInfo(it) }
    private var virtualDisplay: VirtualDisplay? = null
    private var presentation: Presentation? = null
    private var webView: WebView? = null
    private var surfaceWidth = 0
    private var surfaceHeight = 0
    private var density = 1f
    private var visibleArea: Rect? = null
    private var stableArea: Rect? = null
    private var loadedPort = 0
    private var pageReady = false
    private var lastFix: Location? = null
    private var lastFixAge = 0L // ms old when it arrived
    private var lastFixAt = 0L // when it arrived (elapsedRealtime)
    private var unobserve: (() -> Unit)? = null
    private var paused = false
    private var started = true
    private var lastCarInfo: String? = null
    private var locationHold: CarLocationService.Handle? = null
    private var restartAfter = QUIET_MS
    private val watchdog = object : Runnable {
        override fun run() {
            checkLocation()
            main.postDelayed(this, WATCH_MS)
        }
    }

    /** Where the page's answers go (search results, routes, nav state). */
    var pageListener: CarPageListener? = null

    /** The phone's last fix, for distances in the car's own lists. */
    var lastLocation: Location? = null
        private set

    // Gestures waiting for the next display frame, in CSS pixels.
    private var panX = 0f
    private var panY = 0f
    private var zoomBy = 1f
    private var zoomAt: Pair<Float, Float>? = null
    private var gesturePosted = false
    private var gestureSentAt = 0L // when the last one went (uptimeMillis)
    private val gestureFrame = Choreographer.FrameCallback { flushGestures() }

    init {
        lifecycle.addObserver(this)
    }

    override fun onCreate(owner: LifecycleOwner) {
        NodeRuntime.start(carContext)
        // One CAR GPS record per car session (Settings on the phone).
        CarGpsLog.begin(carContext)
        try {
            carContext.getCarService(AppManager::class.java).setSurfaceCallback(this)
        } catch (e: RuntimeException) {
            // A host that cannot hand out a surface: the templates still work.
            Log.e(TAG, "no car surface", e)
        }
        location.start()
        main.postDelayed(watchdog, WATCH_MS)
    }

    override fun onDestroy(owner: LifecycleOwner) {
        main.removeCallbacks(watchdog)
        location.stop()
        stats.stop()
        unobserve?.invoke()
        unobserve = null
        // The car stopped showing Argus for good: location goes back to
        // ordinary background rules, and its notification goes.
        locationHold?.release()
        locationHold = null
        release()
    }

    /** Hold the process in the foreground for location while the map runs. */
    private fun holdLocation() {
        if (locationHold != null || !hasLocation(carContext)) return
        locationHold = CarLocationService.hold(carContext)
    }

    // Another app in front on the car screen: nothing to draw. Location keeps
    // running (the route still follows the car, and the arrow is right the
    // moment the map shows again); the surface may come back after onStart,
    // and onSurfaceAvailable resumes the page then.
    override fun onStart(owner: LifecycleOwner) {
        started = true
        CarGpsLog.count(CarGpsLog.Event.SHOWN)
        location.start()
        if (virtualDisplay != null) holdLocation()
        if (virtualDisplay?.surface != null) {
            resumePage()
            stats.start()
        }
    }

    override fun onStop(owner: LifecycleOwner) {
        started = false
        CarGpsLog.count(CarGpsLog.Event.HIDDEN)
        CarGpsLog.save(carContext)
        pausePage()
        stats.stop()
    }

    /**
     * Every WATCH_MS: location on whenever it is allowed, and asked again
     * when it went quiet (no fix used for restartAfter, which doubles up to
     * QUIET_MAX_MS while nothing comes, as in a garage, and resets on a fix).
     */
    private fun checkLocation() {
        if (!location.running) {
            location.start()
            return
        }
        if (location.quietMs() < restartAfter) return
        Log.w(TAG, "no fix for ${location.quietMs()} ms: asking every source again")
        location.restart()
        restartAfter = (restartAfter * 2).coerceAtMost(QUIET_MAX_MS)
    }

    // ------------------------------------------------------------ controls

    fun recenter() {
        onDriverAction()
        js("recenter()")
    }

    /**
     * The driver pressed something on the car screen: ask once more for the
     * location service to go to the foreground (Android may allow it just
     * after an interaction where it refused at the start).
     */
    fun onDriverAction() {
        locationHold?.promote()
    }

    fun zoom(step: Float) = js("zoom(${factor(step)})")

    /** A preset: these car layers on, the rest off (the page writes the shared set). */
    fun applyLayers(keys: Set<String>): Boolean = js("setLayers(${JSONArray(keys.sorted())})")

    /** One switch in the LAYERS list. False when the page cannot take it yet. */
    fun toggleLayer(key: String, on: Boolean): Boolean =
        js("toggleLayer(${JSONObject.quote(key)},$on)")

    fun pushView() = js("setView(${JSONObject.quote(Prefs(carContext).carView)})")

    fun pushVehicleInfo() = js("setVehicleInfo(${Prefs(carContext).carVehicleInfo})")

    fun pushSpeedo() = js("setSpeedo(${Prefs(carContext).carSpeedo})")

    /** ICON SIZE in the car: every map icon's size (%), shared with the phone. */
    fun setIconSize(pct: Int): Boolean = js("setIconSize($pct)")

    fun onLocationPermission() {
        location.start()
        if (virtualDisplay == null) return
        if (locationHold == null) holdLocation() else locationHold?.promote()
    }

    /** Car data permissions granted: subscribe again, now with access. */
    fun onCarDataPermission() {
        if (virtualDisplay != null && started) {
            stats.stop()
            stats.start()
        }
    }

    // Navigation (CarNav). Each returns false when the page cannot take it yet.

    fun search(query: String, reqId: String, typing: Boolean): Boolean =
        js("search(${JSONObject.quote(query.take(200))},${JSONObject.quote(reqId)},$typing)")

    fun preview(placeJson: String, optsJson: String): Boolean =
        js("preview(${JSONObject.quote(placeJson)},${JSONObject.quote(optsJson)})")

    /** Plan again to the same place while driving; the page answers through routes(). */
    fun replan(optsJson: String): Boolean = js("replan(${JSONObject.quote(optsJson)})")

    fun selectRoute(id: String) = js("selectRoute(${JSONObject.quote(id)})")

    fun navigate(routeId: String) = js("navigate(${JSONObject.quote(routeId)})")

    fun stopNav() = js("stopNav()")

    /** Follow the quicker way the page offered (CarNav.onFaster), or leave it. */
    fun takeFaster() = js("takeFaster()")

    fun dismissFaster() = js("dismissFaster()")

    /**
     * A place or an action from Gemini or Google Assistant (a geo: or
     * geo.action: URI; kind "navigate", "search" or "action"). The page reads
     * it (core/nav/geoIntent.js) and answers through voice().
     */
    fun voice(kind: String, uri: String, reqId: String): Boolean =
        js("voice(${JSONObject.quote(kind)},${JSONObject.quote(uri)},${JSONObject.quote(reqId)})")

    private fun pushCarInfo(json: String) {
        lastCarInfo = json
        js("setCarInfo(${JSONObject.quote(json)})")
    }

    // ------------------------------------------------------------- surface

    override fun onSurfaceAvailable(container: SurfaceContainer) {
        val surface = container.surface ?: return
        surfaceWidth = container.width
        surfaceHeight = container.height
        // Car displays sit at arm's length: lay the page out a little larger
        // than the display's own density.
        val dpi = (max(container.dpi, 160) * UI_SCALE).roundToInt()
        density = dpi / 160f
        val existing = virtualDisplay
        if (existing != null) {
            try {
                existing.resize(surfaceWidth, surfaceHeight, dpi)
                existing.surface = surface
            } catch (e: RuntimeException) {
                Log.e(TAG, "car display could not take the new surface", e)
                return
            }
            if (started) {
                resumePage()
                stats.start()
            }
            location.start()
            pushInsets()
            return
        }
        val displays = carContext.getSystemService(DisplayManager::class.java) ?: return
        val created = try {
            displays.createVirtualDisplay(
                DISPLAY_NAME,
                surfaceWidth,
                surfaceHeight,
                dpi,
                surface,
                0, // private: only this app's windows, never mirrored
            )
        } catch (e: RuntimeException) {
            Log.e(TAG, "car display could not be created", e)
            null
        } ?: return
        virtualDisplay = created
        showPresentation(created.display)
        if (unobserve == null) unobserve = NodeRuntime.observe { onRuntime(it) }
        holdLocation()
        location.start()
        stats.start()
    }

    override fun onSurfaceDestroyed(container: SurfaceContainer) {
        // Keep the page alive (a reload costs seconds) but paused: it draws
        // again when the host hands back a surface.
        virtualDisplay?.surface = null
        pausePage()
    }

    override fun onVisibleAreaChanged(visibleArea: Rect) {
        this.visibleArea = Rect(visibleArea)
        pushInsets()
    }

    // The stable area is what no template UI will ever cover (the buttons
    // come and go, the routing card stays): the vehicle is centred in it, so
    // it does not jump when Android Auto shows or hides its buttons.
    override fun onStableAreaChanged(stableArea: Rect) {
        this.stableArea = Rect(stableArea)
        pushInsets()
    }

    // Gestures, in surface pixels from the host; the page takes CSS pixels.
    // Drags and pinches add up until the next display frame, then go over in
    // one call; a fling or a tap first sends what is pending, to keep order.
    override fun onScroll(distanceX: Float, distanceY: Float) {
        panX -= distanceX / density
        panY -= distanceY / density
        postGestures()
    }

    override fun onFling(velocityX: Float, velocityY: Float) {
        flushGestures()
        // The page rolls the map on from this speed and slows it (glide.js).
        js("fling(${num(velocityX / density)},${num(velocityY / density)})")
    }

    override fun onScale(focusX: Float, focusY: Float, scaleFactor: Float) {
        if (!scaleFactor.isFinite() || scaleFactor <= 0f) return
        zoomBy *= scaleFactor
        // A focus of -1 means a button or rotary zoom: zoom about the middle.
        zoomAt = if (focusX < 0f || focusY < 0f) null else (focusX / density) to (focusY / density)
        postGestures()
    }

    override fun onClick(x: Float, y: Float) {
        flushGestures()
        js("tap(${num(x / density)},${num(y / density)})")
    }

    // The first event of a gesture goes at once: waiting for the next frame
    // would show it a frame late. The ones that follow within that frame are
    // added up and go with the next.
    private fun postGestures() {
        if (gesturePosted) return
        if (SystemClock.uptimeMillis() - gestureSentAt >= FRAME_MS) {
            flushGestures()
            return
        }
        gesturePosted = true
        Choreographer.getInstance().postFrameCallback(gestureFrame)
    }

    private fun flushGestures() {
        if (gesturePosted) {
            Choreographer.getInstance().removeFrameCallback(gestureFrame)
            gesturePosted = false
        }
        val calls = ArrayList<String>(2)
        if (panX != 0f || panY != 0f) calls += "pan(${num(panX)},${num(panY)})"
        if (zoomBy != 1f) {
            val at = zoomAt
            calls += if (at == null) {
                "zoom(${factor(zoomBy)})"
            } else {
                "zoom(${factor(zoomBy)},${num(at.first)},${num(at.second)})"
            }
        }
        panX = 0f
        panY = 0f
        zoomBy = 1f
        zoomAt = null
        if (calls.isNotEmpty()) {
            gestureSentAt = SystemClock.uptimeMillis()
            jsAll(calls)
        }
    }

    // ---------------------------------------------------------------- page

    // Any step here can fail on a given phone (the display gone already, no
    // WebView provider, or one being updated): the car then shows the host's
    // own empty map with the templates, never a crash.
    private fun showPresentation(target: Display) {
        val p = try {
            Presentation(carContext, target, android.R.style.Theme_DeviceDefault_NoActionBar_Fullscreen)
        } catch (e: RuntimeException) {
            Log.e(TAG, "car presentation could not be created", e)
            return
        }
        p.window?.apply {
            // A window created from a service is not hardware accelerated by
            // default, and WebGL needs it.
            setFlags(
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            )
            setBackgroundDrawable(ColorDrawable(Ink.GROUND))
        }
        val wv = createWebView(p.context) ?: return
        try {
            p.setContentView(wv)
            p.show()
        } catch (e: RuntimeException) {
            // WindowManager.InvalidDisplayException (the car display went away),
            // BadTokenException, and the like.
            Log.e(TAG, "car presentation could not be shown", e)
            wv.destroy()
            return
        }
        presentation = p
        webView = wv
        wv.loadDataWithBaseURL(null, bootHtml("STARTING"), "text/html", "utf-8", null)
    }

    private fun onRuntime(state: NodeRuntime.State) {
        val wv = webView ?: return
        when (state) {
            is NodeRuntime.State.Ready -> if (loadedPort != state.port) {
                loadedPort = state.port
                pageReady = false
                // The page shows the phone's layers (the session the phone
                // keeps in the same storage). This hash, the car's last
                // choice, is the fallback for a first run with no phone
                // session yet; it rides in the share hash, so the first frame
                // already has the right layers on (core/share/state.js).
                val layers = Prefs(carContext).carLayers.sorted().joinToString(",")
                wv.loadUrl("http://127.0.0.1:${state.port}/?shell=car#v=1&layers=$layers")
            }
            is NodeRuntime.State.Failed ->
                wv.loadDataWithBaseURL(null, bootHtml("OPEN ARGUS ON THE PHONE"), "text/html", "utf-8", null)
            is NodeRuntime.State.Starting -> Unit
        }
    }

    // WebView.onPause hides the page (document.hidden): its loops, polling
    // and frames stop until onResume. Per WebView, so the phone's is untouched.
    private fun pausePage() {
        if (paused) return
        paused = true
        webView?.onPause()
    }

    private fun resumePage() {
        if (!paused) return
        paused = false
        webView?.onResume()
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun createWebView(context: Context): WebView? {
        val wv = try {
            WebView(context)
        } catch (e: RuntimeException) {
            // No WebView provider, or one being updated (AndroidRuntimeException).
            Log.e(TAG, "car WebView unavailable", e)
            return null
        }
        // A fresh page starts running; pause it again if the car is not showing it.
        paused = false
        wv.setBackgroundColor(Ink.GROUND)
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            setGeolocationEnabled(true)
            // Nothing plays in the car: no gesture ever arrives to allow it.
            mediaPlaybackRequiresUserGesture = true
            allowFileAccess = false
            setSupportZoom(false)
        }
        // The page's process counts as this app's own even while the phone's
        // screen is off: the car is showing it.
        wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        wv.addJavascriptInterface(HostBridge(), "ArgusCarHost")
        wv.webViewClient = object : WebViewClient() {
            // No browsing in the car: only the car shell loads.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !isOwnPage(request.url)

            override fun onPageFinished(view: WebView, url: String) {
                if (isOwnPage(Uri.parse(url))) {
                    pageReady = true
                    pushState()
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w(TAG, "car WebView renderer gone (crash=${detail.didCrash()}); rebuilding")
                val p = presentation
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                webView = null
                pageReady = false
                loadedPort = 0
                val fresh = p?.let { createWebView(it.context) }
                if (p != null && fresh != null) {
                    try {
                        p.setContentView(fresh)
                    } catch (e: RuntimeException) {
                        Log.e(TAG, "car WebView could not be shown again", e)
                        fresh.destroy()
                        return true
                    }
                    webView = fresh
                    if (!started || virtualDisplay?.surface == null) pausePage()
                    onRuntime(NodeRuntime.state)
                }
                return true
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(
                origin: String,
                callback: GeolocationPermissions.Callback,
            ) {
                callback.invoke(origin, isOwnPage(Uri.parse(origin)) && hasLocation(carContext), false)
            }

            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(TAG, "car page: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                return true
            }
        }
        return wv
    }

    private fun isOwnPage(uri: Uri): Boolean =
        uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == loadedPort && loadedPort != 0

    /** Everything the page needs after a (re)load (it picks its layers itself). */
    private fun pushState() {
        pushInsets()
        pushView()
        pushVehicleInfo()
        pushSpeedo()
        // The last fix again, with its real age: a replay is not a live fix.
        lastFix?.let { js(fixCall(it, lastFixAge + (SystemClock.elapsedRealtime() - lastFixAt))) }
        lastCarInfo?.let { js("setCarInfo(${JSONObject.quote(it)})") }
    }

    /** The area the host leaves uncovered (action strips, cards), as CSS-pixel insets. */
    private fun pushInsets() {
        val area = stableArea?.takeIf { !it.isEmpty } ?: visibleArea ?: return
        if (surfaceWidth == 0 || surfaceHeight == 0) return
        val top = area.top / density
        val left = area.left / density
        val right = (surfaceWidth - area.right) / density
        val bottom = (surfaceHeight - area.bottom) / density
        js("setInsets(${num(top)},${num(right)},${num(bottom)},${num(left)})")
    }

    private fun onFix(fix: Location, source: FixSource) {
        restartAfter = QUIET_MS
        lastFix = fix
        // The car's own fixes arrive live; their clock may not be the phone's.
        lastFixAge = if (source == FixSource.CAR) 0L else ageMs(fix)
        lastFixAt = SystemClock.elapsedRealtime()
        lastLocation = fix
        js(fixCall(fix, lastFixAge))
    }

    /** The page call for a fix that is `age` ms old (the page shows NO GPS past 5 s). */
    private fun fixCall(fix: Location, age: Long): String {
        val heading = if (fix.hasBearing()) num(fix.bearing) else "null"
        val speed = if (fix.hasSpeed()) num(fix.speed) else "null"
        val accuracy = if (fix.hasAccuracy()) num(fix.accuracy) else "null"
        return "setLocation(${fix.latitude},${fix.longitude},$heading,$speed,$accuracy,$age)"
    }

    /** How old a fix is, in ms; 0 when it does not say (the car's own fixes arrive live). */
    private fun ageMs(fix: Location): Long {
        val at = fix.elapsedRealtimeNanos
        if (at <= 0L) return 0L
        return ((SystemClock.elapsedRealtimeNanos() - at) / 1_000_000L).coerceAtLeast(0L)
    }

    private fun js(call: String): Boolean = jsAll(listOf(call))

    /** Several window.argusCar calls in one round trip into the page; false when it is not ready. */
    private fun jsAll(calls: List<String>): Boolean {
        val wv = webView ?: return false
        if (!pageReady || calls.isEmpty()) return false
        val body = calls.joinToString(";") { "c.$it" }
        wv.evaluateJavascript("(function(c){if(c){$body}})(window.argusCar)", null)
        return true
    }

    // The session is over: the display may be gone already, so each step
    // stands on its own.
    private fun release() {
        pageReady = false
        loadedPort = 0
        webView?.let {
            try {
                it.stopLoading()
                (it.parent as? ViewGroup)?.removeView(it)
                it.destroy()
            } catch (e: RuntimeException) {
                Log.w(TAG, "car WebView release", e)
            }
        }
        webView = null
        try {
            presentation?.dismiss()
        } catch (e: RuntimeException) {
            // "not attached to window manager": the display went first.
            Log.w(TAG, "car presentation release", e)
        }
        presentation = null
        try {
            virtualDisplay?.release()
        } catch (e: RuntimeException) {
            Log.w(TAG, "car display release", e)
        }
        virtualDisplay = null
    }

    /**
     * window.ArgusCarHost: the car page says when it is mounted (to get the
     * current state), which layers it can show (for the LAYERS list), and
     * answers navigation (search results, routes, progress). Called on a
     * WebView thread: everything moves to the main thread, and nothing larger
     * than MAX_JSON is taken.
     */
    inner class HostBridge {
        @JavascriptInterface
        fun ready() {
            main.post {
                pageReady = true
                pushState()
                pageListener?.onPageMounted()
            }
        }

        @JavascriptInterface
        fun searchResults(reqId: String?, json: String?) {
            val id = reqId?.take(40) ?: return
            val body = json?.takeIf { it.length <= MAX_JSON } ?: return
            main.post { pageListener?.onSearchResults(id, body) }
        }

        @JavascriptInterface
        fun routes(json: String?) {
            val body = json?.takeIf { it.length <= MAX_JSON } ?: return
            main.post { pageListener?.onRoutes(body) }
        }

        @JavascriptInterface
        fun nav(json: String?) {
            val body = json?.takeIf { it.length <= MAX_JSON } ?: return
            main.post { pageListener?.onNav(body) }
        }

        /** Live traffic found a quicker way ({"savesS","summary"}; 0: no longer). */
        @JavascriptInterface
        fun faster(json: String?) {
            val body = json?.takeIf { it.length <= 1_000 } ?: return
            main.post { pageListener?.onFaster(body) }
        }

        /** How smoothly the map drew over the last stretch of driving (shell-car/perf.js). */
        @JavascriptInterface
        fun perf(json: String?) {
            val body = json?.takeIf { it.length <= 1_000 } ?: return
            main.post { CarGpsLog.perf(body) }
        }

        /** The page's answer to a voice request (CarNav.onVoice). */
        @JavascriptInterface
        fun voice(json: String?) {
            val body = json?.takeIf { it.length <= MAX_JSON } ?: return
            main.post { pageListener?.onVoice(body) }
        }

        /**
         * The layers this build can show, those that are on (the phone's
         * shared set, as the car shows it) and the map icons' size (%):
         * {"available":[...],"on":[...],"iconSize":100}.
         */
        @JavascriptInterface
        fun layerState(json: String?) {
            val body = json?.takeIf { it.length <= MAX_JSON } ?: return
            val (available, on, iconSize) = try {
                val o = JSONObject(body)
                Triple(
                    keys(o.optJSONArray("available")),
                    keys(o.optJSONArray("on")),
                    o.optInt("iconSize", 0).takeIf { it > 0 },
                )
            } catch (_: JSONException) {
                return
            }
            main.post {
                CarLayers.setState(available, on, iconSize)
                // The car's last choice, for a first run without a phone
                // session; a layer this build cannot show keeps its old state.
                val prefs = Prefs(carContext)
                val car = CarLayers.ALL.map { it.key }.toSet()
                prefs.carLayers = (on intersect car) + (prefs.carLayers - available)
            }
        }

        private fun keys(arr: JSONArray?): Set<String> {
            if (arr == null) return emptySet()
            return (0 until minOf(arr.length(), 200)).map { arr.optString(it) }
                .filter { KEY.matches(it) }
                .toSet()
        }
    }

    private companion object {
        const val TAG = "ArgusCar"
        const val DISPLAY_NAME = "argus-car"
        const val UI_SCALE = 1.25f
        const val FRAME_MS = 16L
        const val MAX_JSON = 64 * 1024

        // The location watchdog: how often it looks, and how long without a
        // fix before it asks every source again (doubling to the cap).
        const val WATCH_MS = 5_000L
        const val QUIET_MS = 15_000L
        const val QUIET_MAX_MS = 120_000L
        val KEY = Regex("^[a-z0-9]{1,32}$")

        fun num(v: Float): String = if (v.isFinite()) String.format(Locale.ROOT, "%.2f", v) else "0"

        // A slow pinch moves a fraction of a percent a frame: two decimals
        // would round it to 1 and drop it.
        fun factor(v: Float): String = if (v.isFinite() && v > 0f) String.format(Locale.ROOT, "%.4f", v) else "1"

        fun bootHtml(message: String): String = """
<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;background:#0e0e0e;color:#fff;font-family:monospace}
body{display:flex;flex-direction:column;align-items:center;justify-content:center}
h1{margin:0;font-size:34px;letter-spacing:.35em;padding-left:.35em}
hr{width:132px;border:0;border-top:2px solid #fff;margin:10px 0 14px}
p{margin:0;color:#7a7a7a;font-size:13px;letter-spacing:.08em}</style></head>
<body><h1>ARGUS</h1><hr><p>ARGUS_BOOT : $message</p></body></html>
"""
    }
}

internal fun hasLocation(context: Context): Boolean =
    context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
        context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
