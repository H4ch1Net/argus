package net.h4ch1.argus.car

import android.os.Handler
import android.os.Looper
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.Spanned
import androidx.annotation.StringRes
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarColor
import androidx.car.app.model.DistanceSpan
import androidx.car.app.model.DurationSpan
import androidx.car.app.model.ForegroundCarColorSpan
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.SearchTemplate
import androidx.car.app.model.Template
import androidx.car.app.navigation.model.RoutePreviewNavigationTemplate
import androidx.car.app.versioning.CarAppApiLevels
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import net.h4ch1.argus.Prefs
import net.h4ch1.argus.R
import java.util.Locale

// A row's second line: the distance (formatted by the host, in the car's
// units) then a detail, "1.2 km · Market St, San Francisco".
internal fun detailLine(distance: CarDistance?, detail: String): CharSequence? {
    if (distance == null) return detail.ifEmpty { null }
    val s = SpannableString(if (detail.isEmpty()) " " else " · $detail")
    s.setSpan(DistanceSpan.create(distance.toDistance()), 0, 1, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
    return s
}

// The host's limit for a list of this kind (car API level 2+), within ours.
internal fun CarContext.listLimit(type: Int, fallback: Int, max: Int): Int {
    val limit = if (carAppApiLevel >= CarAppApiLevels.LEVEL_2) {
        getCarService(ConstraintManager::class.java).getContentLimit(type)
    } else {
        fallback
    }
    return limit.coerceIn(1, max)
}

@StringRes
private fun problemText(error: String?, avoidHighways: Boolean): Int = when (error) {
    CarNav.OFFLINE, "NAVIGATION OFFLINE", "STARTING" -> R.string.car_nav_offline
    "NO POSITION" -> R.string.car_no_position
    else -> if (avoidHighways) R.string.car_no_route_hwy else R.string.car_no_route
}

/**
 * WHERE TO: a search bar over the map. Before typing it lists HOME, WORK and
 * the saved places (the phone's list: the page answers CarNav.SAVED_QUERY
 * through the same search channel), then the recent destinations; typing
 * (or voice, when the car allows no keyboard) searches after a short pause,
 * near the vehicle, through the car page's navigator. Each row: the place,
 * its distance, and where it is. A tap previews routes. While the driver
 * types, only the list ever changes: the text, the keyboard and the spinner
 * belong to the host, and a template that touches them makes it build the
 * search box again, empty, in the middle of a word. NEARBY, first in the
 * list, has gas, charging, parking and food without typing. Opened by Gemini or
 * Google Assistant ("find coffee nearby", or a far "navigate to"), it starts
 * with what was asked and the places found, the list in view.
 */
class SearchScreen(
    carContext: CarContext,
    private val nav: CarNav,
    initialQuery: String = "",
    initialResults: List<CarPlace> = emptyList(),
    voiceAnswer: Boolean = false,
) : Screen(carContext) {
    private val main = Handler(Looper.getMainLooper())

    // What the box says each time the screen is shown (opened, or back from a
    // preview: the host builds it then); never changed while it is up.
    private var openedWith = initialQuery.trim().take(MAX_QUERY)
    private var query = ""
    private var results: List<CarPlace> = emptyList()
    private var error: String? = null
    private var searching = false
    private var asked = 0 // the latest search; older answers are dropped
    private var submitted = initialQuery.isNotBlank() // asked for, not half typed
    private val runSearch = Runnable { search(typing = true) }

    // HOME, WORK, SAVED and the page's recent destinations, asked each time
    // the screen shows (a place saved on the phone meanwhile is there).
    private var saved: List<CarPlace> = emptyList()
    private var savedAsked = 0
    private var savedRetried = false
    private val askSaved = Runnable { loadSaved() }

    // Asked by voice: the list first, not the keyboard.
    private val fromVoice = initialQuery.isNotBlank()
    private var searchAtStart = fromVoice && initialResults.isEmpty() && !voiceAnswer

    init {
        if (fromVoice) {
            query = openedWith
            results = initialResults
        }
    }

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                savedRetried = false
                openedWith = query
                // Opened with something to look for (NEARBY): look at once.
                if (searchAtStart) {
                    searchAtStart = false
                    search()
                }
                loadSaved()
            }

            override fun onStop(owner: LifecycleOwner) {
                main.removeCallbacks(askSaved)
                savedAsked += 1
            }

            override fun onDestroy(owner: LifecycleOwner) {
                main.removeCallbacks(runSearch)
                main.removeCallbacks(askSaved)
                asked += 1
                savedAsked += 1
            }
        })
    }

    private fun loadSaved() {
        savedAsked += 1
        val mine = savedAsked
        nav.search(CarNav.SAVED_QUERY) { r ->
            if (mine != savedAsked) return@search
            if (r.error != null && r.places.isEmpty()) {
                // The page is still starting: ask once more in a moment.
                if (!savedRetried) {
                    savedRetried = true
                    main.postDelayed(askSaved, SAVED_RETRY_MS)
                }
                return@search
            }
            saved = r.places
            if (!showsResults()) invalidate()
        }
    }

    /** Before typing: the page's list, then this app's own recents it lacks. */
    private fun beforeTyping(): List<CarPlace> {
        val mine = nav.recents().filterNot { r -> saved.any { it.sameAs(r) } }
        return saved + mine
    }

    private val callback = object : SearchTemplate.SearchCallback {
        override fun onSearchTextChanged(searchText: String) {
            val now = searchText.trim().take(MAX_QUERY)
            // The host may repeat the text when it shows a new list: no news.
            if (now == query) return
            val wasTyped = showsResults()
            query = now
            main.removeCallbacks(runSearch)
            submitted = false
            if (query.length < MIN_CHARS) {
                asked += 1
                results = emptyList()
                error = null
                searching = false
                // The first letters: the list on screen is still the right one.
                if (wasTyped) invalidate()
                return
            }
            main.postDelayed(runSearch, TYPING_PAUSE_MS)
        }

        override fun onSearchSubmitted(searchText: String) {
            query = searchText.trim().take(MAX_QUERY)
            main.removeCallbacks(runSearch)
            submitted = true
            search()
        }
    }

    // Results, or the list from before typing (HOME, saved, recent).
    private fun showsResults() = query.length >= MIN_CHARS || (submitted && query.isNotEmpty())

    private fun search(typing: Boolean = false) {
        if (query.isEmpty()) return
        asked += 1
        val mine = asked
        searching = true
        // While typing, the last list stays up until the next one is in.
        if (!typing) invalidate()
        nav.search(query, typing) { r ->
            if (mine != asked) return@search
            searching = false
            results = r.places
            error = r.error
            invalidate()
        }
    }

    override fun onGetTemplate(): Template {
        val typed = showsResults()
        val places = if (typed) results else beforeTyping()
        val b = SearchTemplate.Builder(callback)
            .setHeaderAction(Action.BACK)
            .setSearchHint(carContext.getString(R.string.car_search_hint))
            // There is always something to tap (NEARBY, HOME, the recent
            // places): the keyboard waits for a tap on the bar. This and the
            // text stay the same for as long as the screen is up.
            .setShowKeyboardByDefault(false)
        if (openedWith.isNotEmpty()) b.setInitialSearchText(openedWith)
        val limit = carContext.listLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST, FALLBACK_ROWS, MAX_ROWS)
        val list = ItemList.Builder()
        // Before typing: the kinds of place a driver looks for, one press away.
        if (!typed) {
            list.addItem(
                Row.Builder()
                    .setTitle(carContext.getString(R.string.car_nearby))
                    .addText(carContext.getString(R.string.car_nearby_text))
                    .setImage(carContext.icon(R.drawable.ic_layer_places), Row.IMAGE_TYPE_ICON)
                    .setBrowsable(true)
                    .setOnClickListener { screenManager.push(NearbyScreen(carContext, nav)) }
                    .build(),
            )
        }
        for (p in places.take(if (typed) limit else limit - 1)) {
            // A place of the user's own (HOME, WORK, SAVED) or a search result:
            // the place mark; a recent destination: the recent mark.
            val own = typed || p.kind in OWN_KINDS
            // ctOS capitals, as on the phone.
            val row = Row.Builder()
                .setTitle(p.name.uppercase(Locale.ROOT))
                .setImage(carContext.icon(if (own) R.drawable.ic_car_place else R.drawable.ic_car_recent))
                .setOnClickListener { screenManager.push(RoutePreviewScreen(carContext, nav, p)) }
            detailLine(p.distance, p.detail.uppercase(Locale.ROOT))?.let { row.addText(it) }
            list.addItem(row.build())
        }
        if (typed && places.isEmpty()) {
            val msg = when {
                searching -> R.string.car_searching
                error == "NO POSITION" -> R.string.car_no_position
                error == CarNav.OFFLINE || error == "NAVIGATION OFFLINE" || error == "STARTING" -> R.string.car_nav_offline
                else -> R.string.car_no_results
            }
            list.setNoItemsMessage(carContext.getString(msg))
        }
        return b.setItemList(list.build()).build()
    }

    private companion object {
        const val MIN_CHARS = 3
        const val MAX_QUERY = 200
        const val TYPING_PAUSE_MS = 500L
        const val FALLBACK_ROWS = 6
        const val MAX_ROWS = 8
        const val SAVED_RETRY_MS = 2_500L
        val OWN_KINDS = setOf("home", "work", "saved")
    }
}

/**
 * NEARBY: what a driver stops for, each one press from a list of the nearest
 * (core/search/nearby.js finds the kind from these words).
 */
class NearbyScreen(carContext: CarContext, private val nav: CarNav) : Screen(carContext) {
    @Suppress("DEPRECATION")
    override fun onGetTemplate(): Template {
        val list = ItemList.Builder()
        for ((title, query) in KINDS) {
            list.addItem(
                Row.Builder()
                    .setTitle(carContext.getString(title))
                    .setImage(carContext.icon(R.drawable.ic_car_place), Row.IMAGE_TYPE_ICON)
                    .setBrowsable(true)
                    .setOnClickListener { screenManager.push(SearchScreen(carContext, nav, query)) }
                    .build(),
            )
        }
        return ListTemplate.Builder()
            .setTitle(carContext.getString(R.string.car_nearby))
            .setHeaderAction(Action.BACK)
            .setSingleList(list.build())
            .build()
    }

    private companion object {
        // Six: every host shows that many.
        val KINDS = listOf(
            R.string.car_nearby_gas to "gas station",
            R.string.car_nearby_charging to "ev charging",
            R.string.car_nearby_parking to "parking",
            R.string.car_nearby_food to "restaurant",
            R.string.car_nearby_coffee to "coffee",
            R.string.car_nearby_groceries to "supermarket",
        )
    }
}

/**
 * The routes to a place: up to three, fastest first, each with its time,
 * distance, the roads it takes, its traffic delay and traffic lights, drawn
 * on the map by the car page (the selected one in white). AVOID HWY plans
 * again without highways and freeways (remembered); NAVIGATE starts the
 * route and returns to the map, where the routing card takes over. From a
 * voice "navigate to" (autoStart) the fastest route starts by itself.
 */
class RoutePreviewScreen(
    carContext: CarContext,
    private val nav: CarNav,
    private val place: CarPlace,
    autoStart: Boolean = false,
) : Screen(carContext) {
    private val prefs = Prefs(carContext)
    private var routes: List<CarRoute> = emptyList()
    private var error: String? = null
    private var planning = false
    private var selected = 0
    private var chosen = false // the driver picked one of the list

    // A voice "navigate to": the best route starts as soon as it is planned.
    private var startWhenReady = autoStart
    private var started = false

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onCreate(owner: LifecycleOwner) = plan()

            override fun onDestroy(owner: LifecycleOwner) {
                // Back without driving: the page clears the routes off the map.
                if (!started) nav.cancelPreview()
            }
        })
    }

    // Planning again keeps the old routes on screen until the new ones are in
    // (a toggle is a refresh of this list, not a new screen).
    private fun plan() {
        planning = true
        error = null
        val filledIn = { again: List<CarRoute> ->
            // The same routes, now with their traffic lights, the quickest
            // first: the driver's own choice stays chosen.
            if (again.map { it.id }.toSet() == routes.map { it.id }.toSet()) {
                val mine = if (chosen) routes.getOrNull(selected)?.id else null
                routes = again
                selected = again.indexOfFirst { it.id == mine }.coerceAtLeast(0)
                invalidate()
            }
        }
        nav.preview(place, prefs.carAvoidHighways, filledIn) { r ->
            planning = false
            routes = r.routes
            error = if (r.routes.isEmpty()) (r.error ?: CarNav.TIMEOUT) else null
            selected = 0
            chosen = false
            if (startWhenReady && routes.isNotEmpty()) {
                startWhenReady = false
                go()
            } else {
                startWhenReady = false
                invalidate()
            }
        }
    }

    private fun go() {
        val route = routes.getOrNull(selected) ?: routes.firstOrNull() ?: return
        started = true
        nav.start(place, route.id)
        screenManager.popToRoot()
    }

    private fun avoidAction(): Action =
        Action.Builder()
            .setTitle(carContext.getString(if (prefs.carAvoidHighways) R.string.car_avoid_on else R.string.car_avoid_off))
            .setOnClickListener {
                prefs.carAvoidHighways = !prefs.carAvoidHighways
                plan()
                invalidate()
            }
            .build()

    // setTitle/setHeaderAction work on every host; their Header replacement
    // needs a newer one.
    @Suppress("DEPRECATION")
    override fun onGetTemplate(): Template {
        if (routes.isEmpty() && !planning && error != null) return problem()
        val b = RoutePreviewNavigationTemplate.Builder()
            .setTitle(place.name.uppercase(Locale.ROOT))
            .setHeaderAction(Action.BACK)
            .setActionStrip(ActionStrip.Builder().addAction(avoidAction()).build())
        if (routes.isEmpty()) return b.setLoading(true).build()
        val limit = carContext.listLimit(ConstraintManager.CONTENT_LIMIT_TYPE_ROUTE_LIST, MAX_ROUTES, MAX_ROUTES)
        val shown = routes.take(limit)
        val list = ItemList.Builder()
        shown.forEach { list.addItem(routeRow(it)) }
        list.setSelectedIndex(selected.coerceIn(0, shown.size - 1))
        list.setOnSelectedListener { i ->
            if (i != selected) chosen = true
            selected = i
            shown.getOrNull(i)?.let { nav.selectRoute(it.id) }
        }
        return b.setItemList(list.build())
            .setNavigateAction(
                // The app's primary accent (CarAppTheme: ctOS green); the host
                // keeps its own colour if this one fails its contrast check.
                Action.Builder()
                    .setTitle(carContext.getString(R.string.car_navigate))
                    .setIcon(carContext.icon(R.drawable.ic_car_navigate))
                    .setBackgroundColor(CarColor.PRIMARY)
                    .setOnClickListener { if (planning) startWhenReady = true else go() }
                    .build(),
            )
            .build()
    }

    private fun routeRow(r: CarRoute): Row {
        // The time, formatted by the host ("18 min").
        val title = SpannableString(" ")
        title.setSpan(DurationSpan.create(r.durationS), 0, 1, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
        val row = Row.Builder().setTitle(title)
        val via = if (r.summary.isNotEmpty()) carContext.getString(R.string.car_route_via, r.summary.uppercase(Locale.ROOT)) else ""
        detailLine(r.distance, via)?.let { row.addText(it) }
        val notes = SpannableStringBuilder()
        val more = ((r.extraS + 30) / 60).toInt()
        if (r.extraS == 0L) {
            notes.append(carContext.getString(R.string.car_route_fastest))
        } else if (more >= 1) {
            notes.append(carContext.getString(R.string.car_route_more, more))
        }
        val trafficMin = (r.trafficDelayS / 60).toInt()
        if (trafficMin >= 1) {
            if (notes.isNotEmpty()) notes.append(" · ")
            val from = notes.length
            notes.append(carContext.getString(R.string.car_route_traffic, trafficMin))
            if (trafficMin >= HEAVY_TRAFFIC_MIN) {
                // ctOS: red for what needs attention.
                notes.setSpan(ForegroundCarColorSpan.create(CarColor.RED), from, notes.length, Spanned.SPAN_INCLUSIVE_EXCLUSIVE)
            }
        }
        if (r.live && trafficMin < 1) {
            if (notes.isNotEmpty()) notes.append(" · ")
            notes.append(carContext.getString(R.string.car_route_live))
        }
        if (r.signals > 0) {
            if (notes.isNotEmpty()) notes.append(" · ")
            notes.append(carContext.getString(R.string.car_route_lights, r.signals))
        }
        if (r.avoidHighways) {
            if (notes.isNotEmpty()) notes.append(" · ")
            notes.append(carContext.getString(if (r.highway) R.string.car_route_some_hwy else R.string.car_route_no_hwy))
        }
        if (notes.isNotEmpty()) row.addText(notes)
        return row.build()
    }

    // No route (or the page not ready): say so, with RETRY, and the highway
    // switch when it is what stands in the way.
    private fun problem(): Template {
        val b = MessageTemplate.Builder(carContext.getString(problemText(error, prefs.carAvoidHighways)))
            .setTitle(place.name.uppercase(Locale.ROOT))
            .setIcon(carContext.icon(R.drawable.ic_car_navigate))
            .setHeaderAction(Action.BACK)
            .addAction(
                Action.Builder()
                    .setTitle(carContext.getString(R.string.car_retry))
                    .setBackgroundColor(CarColor.PRIMARY)
                    .setOnClickListener {
                        plan()
                        invalidate()
                    }
                    .build(),
            )
        if (prefs.carAvoidHighways) b.addAction(avoidAction())
        return b.build()
    }

    private companion object {
        const val MAX_ROUTES = 3
        const val HEAVY_TRAFFIC_MIN = 5
    }
}
