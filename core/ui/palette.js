// The ctOS map palette (design/ctos). Map data draws in grays plus the Mono
// Glow terminal teals and mint, so the globe reads like the rest of the UI.
// Green and red are state colours only: green for live / verified / locked,
// red for hazards and critical severity (an active fire, an M6+ quake, an
// attack arc). Neither is ever decoration.
//
// Plain CSS strings, no Cesium: definitions wrap them with
// Cesium.Color.fromCssColorString, the DOM and the overlay canvas use them as is.

export const INK = Object.freeze({
  white: '#ffffff', // textPrimary
  gray: '#d9d9d9', // ctosGray (chrome)
  dim: '#cacaca', // textPrimaryDim
  dimmer: '#c3c3c3', // textPrimaryDimmer
  muted: '#7a7a7a', // textSecondary
  slate: '#708090', // term-url / ansi9
  pale: '#deeeed', // ansi1
  teal: '#66b2b2', // ansi5
  cyan: '#49c4c4', // ansi13
  mint: '#a6ffc9', // ansi10
  success: '#00fa9a',
  error: '#fc3e38',
  ground: '#0e0e0e', // background
  raised: '#202020', // backgroundBright
});

/** One colour per layer key, for markers, legends and menu tiles. */
export const LAYER_INK = Object.freeze({
  flights: INK.white,
  military: INK.mint,
  localadsb: INK.pale,
  satellites: INK.dimmer,
  constellations: INK.slate,
  launches: INK.white,
  transit: INK.teal,
  bikeshare: INK.muted,
  ships: INK.cyan,
  quakes: INK.gray,
  fires: INK.error,
  cyclones: INK.white,
  clouds: INK.dimmer,
  radar: INK.cyan,
  lightning: INK.white,
  surveillance: INK.gray,
  landmarks: INK.dimmer,
  myplaces: INK.mint,
  cctv: INK.white,
  trafficcams: INK.teal,
  webcams: INK.pale,
  borderwaits: INK.gray,
  datacenters: INK.cyan,
  cables: INK.slate,
  installations: INK.mint,
  radio: INK.teal,
  shodan: INK.gray,
  threats: INK.error,
  bgp: INK.cyan,
  goes: INK.dimmer,
  cyclonecones: INK.white,
  cyclonetracks: INK.white,
  perimeters: INK.error,
  dams: INK.teal,
  imagery: INK.dimmer,
  trafficflow: INK.teal,
  wind: INK.gray,
  // Traffic incidents (TomTom) and California CHP dispatch incidents: severity
  // turns a marker red per contact; the layer ink is the neutral one.
  incidents: INK.white,
  chp: INK.dim,
  aurora: INK.mint,
  // AQI markers use the EPA category colours (a state legend); this is the tile.
  airquality: INK.gray,
  terminator: INK.slate,
  tor: INK.teal,
  gdelt: INK.dimmer,
  // Traffic lights (OSM): street furniture, a quiet pale ink.
  signals: INK.pale,
  // City network nodes: each kind has its own ink (core/layers/citynodes).
  citynodes: INK.mint,
  // Simulated traffic (gray vehicles; roads tint by congestion) and street
  // photos (Mapillary).
  simtraffic: INK.gray,
  // Waze alerts and jams (crowd reports): white like the other road reports.
  waze: INK.white,
  streetphotos: INK.pale,
});

/** Layer ink by key, falling back to ctosGray for layers added later. */
export const inkFor = (key) => LAYER_INK[key] ?? INK.gray;

/**
 * The lamps of the colour traffic-signal glyph (SETTINGS > ICONS, signals):
 * the one marker drawn in its own colours, since red, amber and green are the
 * state a signal shows. The palette's error red and success green toned
 * down a step to sit with the grays, and the amber the simulated traffic
 * uses for a crawl (core/layers/simtraffic).
 */
export const SIGNAL_LAMPS = Object.freeze({
  red: '#e8574f',
  amber: '#e3a857',
  green: '#4fd69c',
});
