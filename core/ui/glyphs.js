// Map glyphs in the ctOS idiom (design/ctos: square shapes, hairlines, the
// diamond hub and square satellite nodes of Bagley's tracking graph). Each glyph
// is drawn once, in white, onto a canvas at twice its nominal size, and handed
// to billboards under a stable id so the texture atlas holds one copy however
// many entities use it; billboards tint it per entity.
//
// Browser only (canvas). Layer definitions use it; the terminal shell never
// imports it.

import { SIGNAL_LAMPS } from './palette.js';

const DENSITY = 2; // canvas pixels per CSS pixel, for crisp edges on hiDPI

const INK = '#ffffff';
const KEYLINE = 'rgba(14,14,14,0.92)'; // ctOS ground, so glyphs stay legible on bright imagery

function canvas(px, density = DENSITY) {
  const c = document.createElement('canvas');
  c.width = px * density;
  c.height = px * density;
  const g = c.getContext('2d');
  g.scale(density, density);
  g.lineJoin = 'miter';
  g.lineCap = 'butt';
  return { c, g };
}

// Each shape draws at nominal size px (16 unless noted), centred.
const SHAPES = {
  // Bagley's satellite node: a hairline square with a filled core.
  node: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(1, 1, px - 2, px - 2);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(2.25, 2.25, px - 4.5, px - 4.5);
    g.fillStyle = INK;
    g.fillRect(m - 2.5, m - 2.5, 5, 5);
  },
  // A solid square with a dark keyline.
  square: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(2, 2, px - 4, px - 4);
    g.fillStyle = INK;
    g.fillRect(3.5, 3.5, px - 7, px - 7);
  },
  // The ctOS diamond: a rotated square outline with a filled inner diamond.
  diamond: (g, px) => {
    const m = px / 2;
    const r = m - 1.5;
    const path = (rad) => {
      g.beginPath();
      g.moveTo(m, m - rad);
      g.lineTo(m + rad, m);
      g.lineTo(m, m + rad);
      g.lineTo(m - rad, m);
      g.closePath();
    };
    path(r);
    g.fillStyle = KEYLINE;
    g.fill();
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    path(r - 1);
    g.stroke();
    path(r * 0.42);
    g.fillStyle = INK;
    g.fill();
  },
  // A hollow square: places and facilities (data centres, landmarks).
  frame: (g, px) => {
    g.strokeStyle = KEYLINE;
    g.lineWidth = 3.5;
    g.strokeRect(3, 3, px - 6, px - 6);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(3, 3, px - 6, px - 6);
  },
  // Corner brackets around a dot: cameras and sensors (something that watches).
  bracket: (g, px) => {
    const a = px * 0.32;
    const corners = [
      [2, 2, 1, 1],
      [px - 2, 2, -1, 1],
      [2, px - 2, 1, -1],
      [px - 2, px - 2, -1, -1],
    ];
    for (const [stroke, width] of [
      [KEYLINE, 3.5],
      [INK, 1.5],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      for (const [x, y, sx, sy] of corners) {
        g.beginPath();
        g.moveTo(x + sx * a, y);
        g.lineTo(x, y);
        g.lineTo(x, y + sy * a);
        g.stroke();
      }
    }
    g.fillStyle = INK;
    g.fillRect(px / 2 - 2, px / 2 - 2, 4, 4);
  },
  // A plus: transmitters, stations, pads.
  cross: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(m - 3, 1, 6, px - 2);
    g.fillRect(1, m - 3, px - 2, 6);
    g.fillStyle = INK;
    g.fillRect(m - 1.25, 2.5, 2.5, px - 5);
    g.fillRect(2.5, m - 1.25, px - 5, 2.5);
  },
  // A triangle: hazards (fires, storms).
  triangle: (g, px) => {
    const tri = (inset) => {
      g.beginPath();
      g.moveTo(px / 2, inset);
      g.lineTo(px - inset, px - inset);
      g.lineTo(inset, px - inset);
      g.closePath();
    };
    tri(1);
    g.fillStyle = KEYLINE;
    g.fill();
    tri(3);
    g.fillStyle = INK;
    g.fill();
  },
  // The one round shape ctOS allows (a status dot): small fast movers in bulk.
  dot: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.beginPath();
    g.arc(m, m, m - 2, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = INK;
    g.beginPath();
    g.arc(m, m, m - 4, 0, Math.PI * 2);
    g.fill();
  },
  // Concentric squares: an event with a magnitude (earthquakes).
  pulse: (g, px) => {
    g.strokeStyle = KEYLINE;
    g.lineWidth = 3;
    g.strokeRect(1.5, 1.5, px - 3, px - 3);
    g.strokeStyle = INK;
    g.lineWidth = 1;
    g.strokeRect(1.5, 1.5, px - 3, px - 3);
    g.fillStyle = KEYLINE;
    g.fillRect(px * 0.28, px * 0.28, px * 0.44, px * 0.44);
    g.fillStyle = INK;
    g.fillRect(px * 0.33, px * 0.33, px * 0.34, px * 0.34);
  },
  // A vessel in plan view, bow up (the layer rotates it to the heading).
  hull: (g, px) => {
    const m = px / 2;
    const hull = (inset) => {
      g.beginPath();
      g.moveTo(m, 1 + inset);
      g.lineTo(m + 4.2 - inset, 5.5 + inset);
      g.lineTo(m + 4.2 - inset, px - 1.5 - inset);
      g.lineTo(m - 4.2 + inset, px - 1.5 - inset);
      g.lineTo(m - 4.2 + inset, 5.5 + inset);
      g.closePath();
    };
    hull(0);
    g.fillStyle = KEYLINE;
    g.fill();
    hull(1.4);
    g.fillStyle = INK;
    g.fill();
    g.fillStyle = KEYLINE;
    g.fillRect(m - 1.5, px * 0.55, 3, 2.5); // the bridge
  },
  // A road or rail vehicle in plan view, front up.
  vehicle: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(m - 4.5, 1, 9, px - 2);
    g.fillStyle = INK;
    g.fillRect(m - 3.2, 2.3, 6.4, px - 4.6);
    g.fillStyle = KEYLINE;
    g.fillRect(m - 3.2, 4.5, 6.4, 1.6); // windscreen
  },
  // A satellite: a square bus between two solar panels.
  sat: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(1, m - 3, px - 2, 6);
    g.fillRect(m - 3.5, m - 3.5, 7, 7);
    g.fillStyle = INK;
    g.fillRect(2.2, m - 1.8, m - 5.6, 3.6);
    g.fillRect(m + 3.4, m - 1.8, m - 5.6, 3.6);
    g.fillRect(m - 2.3, m - 2.3, 4.6, 4.6);
  },
  // An ALPR reader: a square camera body with its lens, over the reader's
  // light bar. Mapped LOCATION only (the layer never reads what it sees).
  alpr: (g, px) => {
    const m = px / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1, px - 3, px - 2);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(3.25, 2.75, px - 6.5, 7);
    g.fillStyle = INK;
    g.fillRect(m - 1.5, 4.75, 3, 3);
    g.fillRect(2.5, 11.5, px - 5, 2.5);
  },
  // A cross mark: a collision.
  xmark: (g, px) => {
    for (const [stroke, width] of [
      [KEYLINE, 4.5],
      [INK, 2],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.beginPath();
      g.moveTo(3, 3);
      g.lineTo(px - 3, px - 3);
      g.moveTo(px - 3, 3);
      g.lineTo(3, px - 3);
      g.stroke();
    }
  },
  // Stacked bars: a queue (traffic jam).
  queue: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(2, 2, px - 4, px - 4);
    g.fillStyle = INK;
    for (const y of [3.5, 7, 10.5]) g.fillRect(3.5, y, px - 7, 2);
  },
  // A striped barrier board on two legs: roadworks and work zones.
  barrier: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 4, px - 2, 8);
    g.fillRect(2.8, 11, 2.8, 4.2);
    g.fillRect(px - 5.6, 11, 2.8, 4.2);
    g.fillStyle = INK;
    g.fillRect(2.2, 5.2, px - 4.4, 5.6);
    g.fillRect(3.6, 11, 1.2, 3.6);
    g.fillRect(px - 4.8, 11, 1.2, 3.6);
    g.save();
    g.beginPath();
    g.rect(2.2, 5.2, px - 4.4, 5.6);
    g.clip();
    g.strokeStyle = KEYLINE;
    g.lineWidth = 1.6;
    for (let x = -4; x < px + 4; x += 4) {
      g.beginPath();
      g.moveTo(x, 12);
      g.lineTo(x + 6, 4);
      g.stroke();
    }
    g.restore();
  },
  // A solid square with a bar across it: a road closed.
  noentry: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1.5, px - 3, px - 3);
    g.fillStyle = INK;
    g.fillRect(2.8, 2.8, px - 5.6, px - 5.6);
    g.fillStyle = KEYLINE;
    g.fillRect(4.5, px / 2 - 1.4, px - 9, 2.8);
  },
  // Slanted strokes: weather on the road (rain, fog, ice, wind, flooding).
  rain: (g, px) => {
    for (const [stroke, width] of [
      [KEYLINE, 4],
      [INK, 1.8],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.beginPath();
      for (const x of [4, 8, 12]) {
        g.moveTo(x + 1.5, 2.5);
        g.lineTo(x - 1.5, px - 2.5);
      }
      g.stroke();
    }
  },
  // A hollow square with an arrow leaving it: a Tor exit relay.
  exit: (g, px) => {
    g.strokeStyle = KEYLINE;
    g.lineWidth = 3.5;
    g.strokeRect(2.5, 4.5, px - 7, px - 7);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(2.5, 4.5, px - 7, px - 7);
    for (const [stroke, width] of [
      [KEYLINE, 4],
      [INK, 1.6],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.beginPath();
      g.moveTo(px / 2 - 1, px / 2 + 1);
      g.lineTo(px - 2.5, 2.5);
      g.moveTo(px - 7, 2.5);
      g.lineTo(px - 2.5, 2.5);
      g.lineTo(px - 2.5, 7);
      g.stroke();
    }
  },
  // A thick square ring: a Tor guard (entry) relay.
  guard: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1.5, px - 3, px - 3);
    g.fillStyle = INK;
    g.fillRect(2.8, 2.8, px - 5.6, px - 5.6);
    g.fillStyle = KEYLINE;
    g.fillRect(6, 6, px - 12, px - 12);
  },
  // A page with text lines: a news report.
  news: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(2, 1, px - 4, px - 2);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(3.2, 2.2, px - 6.4, px - 4.4);
    g.fillStyle = INK;
    for (const [y, w] of [
      [5, 1],
      [8, 1],
      [11, 0.6],
    ])
      g.fillRect(5, y, (px - 10) * w, 1.5);
  },
  // A square half filled: day and night (the terminator).
  half: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1.5, px - 3, px - 3);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(2.75, 2.75, px - 5.5, px - 5.5);
    g.fillStyle = INK;
    g.fillRect(2.75, 2.75, (px - 5.5) / 2, px - 5.5);
  },
  // Two zigzag bands: an aurora curtain.
  wave: (g, px) => {
    for (const [stroke, width] of [
      [KEYLINE, 4],
      [INK, 1.6],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.beginPath();
      for (const y of [px * 0.34, px * 0.66]) {
        g.moveTo(2, y + 1.5);
        g.lineTo(px * 0.34, y - 1.5);
        g.lineTo(px * 0.56, y + 1.5);
        g.lineTo(px * 0.78, y - 1.5);
        g.lineTo(px - 2, y);
      }
      g.stroke();
    }
  },
  // Four field cells of differing strength: a sampled field (air quality).
  cells: (g, px) => {
    const s = (px - 7) / 2;
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1.5, px - 3, px - 3);
    g.fillStyle = INK;
    g.fillRect(3, 3, s, s);
    g.fillRect(4 + s, 4 + s, s, s);
    g.globalAlpha = 0.5;
    g.fillRect(4 + s, 3, s, s);
    g.fillRect(3, 4 + s, s, s);
    g.globalAlpha = 1;
  },
  // A street-level photo (Mapillary): a camera body with its lens, and a tick
  // on top pointing where the photo looks (the layer turns it to the compass
  // angle of the capture).
  photo: (g, px) => {
    const m = px / 2;
    const tick = (h, w) => {
      g.beginPath();
      g.moveTo(m, h);
      g.lineTo(m + w, 5);
      g.lineTo(m - w, 5);
      g.closePath();
      g.fill();
    };
    g.fillStyle = KEYLINE;
    tick(0.4, 3.4);
    g.fillRect(1.5, 5, px - 3, 9.5);
    g.fillStyle = INK;
    tick(1.8, 2);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(2.9, 6.4, px - 5.8, 6.8);
    g.fillRect(m - 1.6, 8.2, 3.2, 3.2);
  },
};

// --- Public webcams (core/layers/webcams) and border waits ---------------------
// A webcam is the camera brackets (something that watches, as for traffic
// cameras) around a small pictogram of what the camera is FOR: a road, a
// skyline, a wave, a peak. One glyph per category; the layer tints them all
// with its own ink, so only the shape tells categories apart.

/** Corner brackets plus a keyline ground in the middle for a pictogram. */
function camBrackets(g, px) {
  const a = px * 0.28;
  const corners = [
    [2, 2, 1, 1],
    [px - 2, 2, -1, 1],
    [2, px - 2, 1, -1],
    [px - 2, px - 2, -1, -1],
  ];
  for (const [stroke, width] of [
    [KEYLINE, 3.5],
    [INK, 1.5],
  ]) {
    g.strokeStyle = stroke;
    g.lineWidth = width;
    for (const [x, y, sx, sy] of corners) {
      g.beginPath();
      g.moveTo(x + sx * a, y);
      g.lineTo(x, y);
      g.lineTo(x, y + sy * a);
      g.stroke();
    }
  }
  g.fillStyle = KEYLINE;
  g.fillRect(4, 4, px - 8, px - 8);
  g.fillStyle = INK;
}
const rects = (g, list) => {
  for (const [x, y, w, h] of list) g.fillRect(x, y, w, h);
};
const poly = (g, pts) => {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (const [x, y] of pts.slice(1)) g.lineTo(x, y);
  g.closePath();
  g.fill();
};
/** A webcam glyph: the brackets, then the pictogram drawn in ink. */
const cam = (draw) => (g, px) => {
  camBrackets(g, px);
  draw(g, px);
};

const CAMERA_SHAPES = {
  // Two lanes and a dashed centre line.
  'wc-traffic': cam((g) =>
    rects(g, [
      [5.5, 4.5, 1.4, 7],
      [9.1, 4.5, 1.4, 7],
      [7.6, 4.8, 0.8, 2],
      [7.6, 8.8, 0.8, 2],
    ]),
  ),
  // A skyline: three towers.
  'wc-city': cam((g) =>
    rects(g, [
      [5, 8, 1.8, 3.5],
      [7.1, 5, 1.8, 6.5],
      [9.2, 6.8, 1.8, 4.7],
    ]),
  ),
  // Two waves.
  'wc-beach': cam((g) => {
    g.strokeStyle = INK;
    g.lineWidth = 1.3;
    g.beginPath();
    for (const y of [6.6, 9.8]) {
      g.moveTo(4.8, y);
      g.lineTo(6.4, y - 1.4);
      g.lineTo(8, y);
      g.lineTo(9.6, y - 1.4);
      g.lineTo(11.2, y);
    }
    g.stroke();
  }),
  // An anchor: shank, stock, crown and flukes.
  'wc-harbor': cam((g) =>
    rects(g, [
      [7.4, 4.6, 1.2, 6.4],
      [5.6, 6, 4.8, 1.1],
      [5, 10.3, 6, 1.2],
      [5, 8.8, 1.2, 1.6],
      [9.8, 8.8, 1.2, 1.6],
    ]),
  ),
  // A peak.
  'wc-mountain': cam((g) =>
    poly(g, [
      [4.6, 11.5],
      [8, 4.6],
      [11.4, 11.5],
    ]),
  ),
  // Three bars of cloud or fog.
  'wc-weather': cam((g) =>
    rects(g, [
      [5.2, 5.4, 5.6, 1.2],
      [4.6, 7.9, 6.8, 1.2],
      [5.8, 10.4, 4.4, 1.2],
    ]),
  ),
  // An aircraft in plan: fuselage, wings, tailplane.
  'wc-airport': cam((g) =>
    rects(g, [
      [7.35, 4.5, 1.3, 7],
      [4.6, 7.2, 6.8, 1.3],
      [6, 10.3, 4, 1.1],
    ]),
  ),
  // A conifer.
  'wc-park': cam((g) => {
    poly(g, [
      [5.2, 9.2],
      [8, 4.5],
      [10.8, 9.2],
    ]);
    g.fillRect(7.4, 9.2, 1.2, 2.3);
  }),
  // A paw: a pad and three toes.
  'wc-wildlife': cam((g) =>
    rects(g, [
      [6.3, 8.4, 3.4, 3],
      [5, 5.6, 1.6, 1.8],
      [7.2, 4.7, 1.6, 1.8],
      [9.4, 5.6, 1.6, 1.8],
    ]),
  ),
  // Two rails on three sleepers.
  'wc-rail': cam((g) =>
    rects(g, [
      [5.6, 4.5, 1, 7],
      [9.4, 4.5, 1, 7],
      [4.8, 5.3, 6.4, 0.9],
      [4.8, 7.6, 6.4, 0.9],
      [4.8, 9.9, 6.4, 0.9],
    ]),
  ),
  // A pediment on three columns.
  'wc-campus': cam((g) => {
    poly(g, [
      [4.6, 7.2],
      [8, 4.6],
      [11.4, 7.2],
    ]);
    rects(g, [
      [5.4, 7.8, 1.1, 2.6],
      [7.45, 7.8, 1.1, 2.6],
      [9.5, 7.8, 1.1, 2.6],
      [4.8, 10.6, 6.4, 0.9],
    ]);
  }),
  // A tower crane: mast, jib, hook and load.
  'wc-construction': cam((g) =>
    rects(g, [
      [5.6, 4.6, 1.2, 6.9],
      [5.6, 4.6, 5.8, 1.1],
      [10, 5.7, 0.8, 3],
      [9.5, 8.6, 1.8, 1.4],
      [4.6, 10.6, 3.4, 0.9],
    ]),
  ),
  // An observatory dome with its slit open.
  'wc-observatory': cam((g) => {
    poly(g, [
      [4.8, 11.5],
      [4.8, 8.2],
      [6.2, 5.6],
      [9.8, 5.6],
      [11.2, 8.2],
      [11.2, 11.5],
    ]);
    g.fillStyle = KEYLINE;
    g.fillRect(7.5, 5.6, 1, 3.6);
  }),
  // The Earth as the ctOS hub: a solid diamond.
  'wc-space': cam((g) =>
    poly(g, [
      [8, 4.6],
      [11.4, 8],
      [8, 11.4],
      [4.6, 8],
    ]),
  ),
  // Anything else: the plain camera dot.
  'wc-other': cam((g) => g.fillRect(6, 6, 4, 4)),
  // A border crossing: a striped barrier between two posts.
  gate: (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 2, 4, 13);
    g.fillRect(px - 5.5, 2, 4, 13);
    g.fillRect(1.5, 5.5, px - 3, 4.5);
    g.fillStyle = INK;
    g.fillRect(2.5, 3, 2, 11);
    g.fillRect(px - 4.5, 3, 2, 11);
    g.fillRect(2.5, 6.5, px - 5, 2.5);
    g.fillStyle = KEYLINE;
    g.fillRect(5.6, 6.5, 1.4, 2.5);
    g.fillRect(8.4, 6.5, 1.4, 2.5);
  },
};
for (const [name, draw] of Object.entries(CAMERA_SHAPES)) SHAPES[name] ??= draw;

// --- Surveillance kinds and street furniture (core/layers/surveillance,
// core/layers/signals) ------------------------------------------------------
// One silhouette per kind of mapped device, so the map tells an ALPR reader
// from a dome camera, a speed camera or an acoustic sensor at a glance; the
// layers tint them. Keyline first (a dark ground so they read on any imagery),
// then the ink. LOCATIONS only: nothing reads what any device sees.

/** A closed polygon path. */
const path = (g, pts) => {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (const [x, y] of pts.slice(1)) g.lineTo(x, y);
  g.closePath();
};
/** Stroke a polyline twice: a wide keyline, then a thin ink line. */
const twice = (g, draw, ink = 1.5, key = 3.6) => {
  for (const [stroke, width] of [
    [KEYLINE, key],
    [INK, ink],
  ]) {
    g.strokeStyle = stroke;
    g.lineWidth = width;
    g.beginPath();
    draw();
    g.stroke();
  }
};

const OSM_SHAPES = {
  // A bullet camera on a wall arm, lens to the right: a fixed camera.
  'cam-fixed': (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 2.5, 13.5, 8);
    g.fillRect(13.5, 4, 2.5, 5);
    g.fillRect(3, 9.5, 4, 6);
    g.fillStyle = INK;
    g.fillRect(2.3, 3.8, 10.4, 5.4);
    g.fillRect(12.7, 5, 2.2, 3);
    g.fillRect(4.4, 9.2, 1.4, 4.2);
    g.fillRect(2.4, 12.8, 5.2, 1.4);
    g.fillStyle = KEYLINE;
    g.fillRect(4, 5.8, 5, 1.4);
  },
  // A dome hanging from its ceiling plate, the lens inside: a dome camera.
  'cam-dome': (g) => {
    const dome = [
      [3.2, 5.6],
      [12.8, 5.6],
      [12.8, 8.4],
      [10.4, 12],
      [5.6, 12],
      [3.2, 8.4],
    ];
    g.fillStyle = KEYLINE;
    g.fillRect(1, 1.5, 14, 5);
    path(g, dome);
    g.lineWidth = 3.6;
    g.strokeStyle = KEYLINE;
    g.stroke();
    g.fill();
    g.fillStyle = INK;
    g.fillRect(2.2, 2.8, 11.6, 1.8);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    path(g, dome);
    g.stroke();
    g.fillRect(6.6, 7, 2.8, 2.8);
  },
  // A small dome with pan arrows either side: a pan-tilt-zoom camera.
  'cam-ptz': (g) => {
    const dome = [
      [5, 5.6],
      [11, 5.6],
      [11, 8.2],
      [9.4, 10.6],
      [6.6, 10.6],
      [5, 8.2],
    ];
    g.fillStyle = KEYLINE;
    g.fillRect(3, 1.5, 10, 5);
    path(g, dome);
    g.lineWidth = 3.6;
    g.strokeStyle = KEYLINE;
    g.stroke();
    g.fill();
    path(g, [
      [0.4, 8],
      [4.2, 4.6],
      [4.2, 11.4],
    ]);
    g.fill();
    path(g, [
      [15.6, 8],
      [11.8, 4.6],
      [11.8, 11.4],
    ]);
    g.fill();
    g.fillStyle = INK;
    g.fillRect(4.2, 2.8, 7.6, 1.8);
    g.strokeStyle = INK;
    g.lineWidth = 1.3;
    path(g, dome);
    g.stroke();
    g.fillRect(7, 6.9, 2, 2);
    path(g, [
      [1.6, 8],
      [3.4, 6.3],
      [3.4, 9.7],
    ]);
    g.fill();
    path(g, [
      [14.4, 8],
      [12.6, 6.3],
      [12.6, 9.7],
    ]);
    g.fill();
  },
  // A camera box on a post with its lens and two speed strokes: a speed camera.
  speedcam: (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1.5, 1, 13, 9.5);
    g.fillRect(6, 10, 4, 6);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(2.75, 2.25, 10.5, 7);
    g.fillStyle = INK;
    g.fillRect(8.8, 3.9, 3, 3.7);
    g.fillRect(4.2, 4, 3.2, 1.3);
    g.fillRect(4.2, 6.3, 2.2, 1.3);
    g.fillRect(7.3, 9.6, 1.4, 5.2);
  },
  // A signal head beside a camera: a red-light camera.
  redlight: (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 0.5, 7, 15);
    g.fillRect(7, 3.5, 8.5, 7);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(2.2, 1.7, 4.6, 12.6);
    g.fillStyle = INK;
    g.fillRect(3.5, 3, 2, 2.4);
    g.strokeRect(3.6, 6.9, 1.8, 2);
    g.strokeRect(3.6, 10.4, 1.8, 2);
    g.fillRect(6.8, 6.3, 1.6, 1.4);
    g.fillRect(8.4, 4.7, 5.8, 4.6);
    g.fillStyle = KEYLINE;
    g.fillRect(12.2, 6.2, 1.4, 1.6);
  },
  // A sensor square with sound chevrons either side: an acoustic (gunshot) sensor.
  acoustic: (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(5, 5, 6, 6);
    twice(g, () => {
      g.moveTo(4, 4.6);
      g.lineTo(2.4, 8);
      g.lineTo(4, 11.4);
      g.moveTo(12, 4.6);
      g.lineTo(13.6, 8);
      g.lineTo(12, 11.4);
    });
    twice(
      g,
      () => {
        g.moveTo(2, 2.4);
        g.lineTo(0.6, 4.6);
        g.moveTo(14, 2.4);
        g.lineTo(15.4, 4.6);
        g.moveTo(2, 13.6);
        g.lineTo(0.6, 11.4);
        g.moveTo(14, 13.6);
        g.lineTo(15.4, 11.4);
      },
      1.2,
      3,
    );
    g.fillStyle = INK;
    g.fillRect(6.2, 6.2, 3.6, 3.6);
  },
  // A sentry box: roof, walls and a window slot: a guard post.
  guardpost: (g) => {
    const roof = [
      [1, 6.6],
      [8, 1],
      [15, 6.6],
    ];
    g.fillStyle = KEYLINE;
    path(g, roof);
    g.lineWidth = 2.5;
    g.strokeStyle = KEYLINE;
    g.stroke();
    g.fill();
    g.fillRect(2, 6, 12, 9.5);
    g.fillStyle = INK;
    path(g, [
      [2.6, 6.2],
      [8, 2],
      [13.4, 6.2],
    ]);
    g.fill();
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(3.4, 6.9, 9.2, 7.6);
    g.fillRect(5, 8.6, 6, 2.2);
  },
  // A lattice mast throwing two waves: radio masts (city network).
  mast: (g) => {
    for (const [stroke, w] of [
      [KEYLINE, 3.6],
      [INK, 1.4],
    ]) {
      g.strokeStyle = stroke;
      g.lineWidth = w;
      g.beginPath();
      g.moveTo(4, 14.5);
      g.lineTo(8, 5);
      g.lineTo(12, 14.5);
      g.moveTo(5.6, 11);
      g.lineTo(10.4, 11);
      g.moveTo(4.6, 1.8);
      g.lineTo(3, 4.6);
      g.lineTo(4.6, 7.4);
      g.moveTo(11.4, 1.8);
      g.lineTo(13, 4.6);
      g.lineTo(11.4, 7.4);
      g.stroke();
    }
    g.fillStyle = INK;
    g.fillRect(6.8, 3.4, 2.4, 2.4);
  },
  // A bolt: power (substations, plants).
  bolt: (g) => {
    g.beginPath();
    g.moveTo(9.6, 1);
    g.lineTo(3.4, 9);
    g.lineTo(7.4, 9);
    g.lineTo(6.2, 15);
    g.lineTo(12.6, 6.6);
    g.lineTo(8.6, 6.6);
    g.closePath();
    g.strokeStyle = KEYLINE;
    g.lineWidth = 2.6;
    g.stroke();
    g.fillStyle = INK;
    g.fill();
  },
  // A signal head: housing and three lamps, the top one lit: traffic lights.
  signal: (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(3.5, 0.5, 9, 15);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(4.7, 1.7, 6.6, 12.6);
    g.fillStyle = INK;
    g.fillRect(6.4, 3.2, 3.2, 2.6);
    g.globalAlpha = 0.6;
    g.fillRect(6.4, 6.7, 3.2, 2.6);
    g.globalAlpha = 0.32;
    g.fillRect(6.4, 10.2, 3.2, 2.6);
    g.globalAlpha = 1;
  },
  // A square-shouldered shield with a filled core: police reported (Waze).
  police: (g) => {
    const shield = (i) => {
      g.beginPath();
      g.moveTo(2 + i, 1.5 + i);
      g.lineTo(14 - i, 1.5 + i);
      g.lineTo(14 - i, 8.5);
      g.lineTo(8, 15 - i * 1.3);
      g.lineTo(2 + i, 8.5);
      g.closePath();
    };
    shield(0);
    g.fillStyle = KEYLINE;
    g.fill();
    shield(1.4);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.stroke();
    g.fillStyle = INK;
    g.fillRect(6, 5, 4, 4);
  },
  // A square speech bubble with three dots: a crowd report (the Waze layer).
  report: (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 1.5, 14, 10.5);
    path(g, [
      [3, 11],
      [8, 11],
      [3, 15.5],
    ]);
    g.fill();
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(2.2, 2.7, 11.6, 8.1);
    g.fillStyle = INK;
    path(g, [
      [4, 10.8],
      [6.8, 10.8],
      [4, 13.4],
    ]);
    g.fill();
    for (const x of [4.6, 7.3, 10]) g.fillRect(x, 5.8, 1.6, 1.6);
  },
};
for (const [name, draw] of Object.entries(OSM_SHAPES)) SHAPES[name] ??= draw;

// --- Icon variants (SETTINGS > ICONS, core/ui/iconPrefs.js) --------------------
// Alternatives a layer can draw instead of its usual glyph: traffic signals,
// road vehicles (heading up, the layer turns them), and two families for the
// surveillance kinds. All keep the idiom: keyline ground, white ink, squares.

/** Three lamps in a column, top one lit (alpha steps, the layer tints them). */
function lampColumn(g, x, y, w, h, gap) {
  g.fillStyle = INK;
  for (const [i, a] of [
    [0, 1],
    [1, 0.6],
    [2, 0.32],
  ]) {
    g.globalAlpha = a;
    g.fillRect(x, y + i * (h + gap), w, h);
  }
  g.globalAlpha = 1;
}

/** A solid shape with a keyline edge: the outline stroked dark, filled white. */
function solidShape(g, pts, key = 2.2) {
  path(g, pts);
  g.strokeStyle = KEYLINE;
  g.lineWidth = key;
  g.stroke();
  g.fillStyle = INK;
  g.fill();
}

const VARIANT_SHAPES = {
  // The signal head with a white housing and its lamps in their own colours
  // (red, amber, green, from the palette): drawn untinted, so the layer ink
  // never washes the lamps out.
  'signal-color': (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(3.5, 0.5, 9, 15);
    g.strokeStyle = INK;
    g.lineWidth = 1.4;
    g.strokeRect(4.7, 1.7, 6.6, 12.6);
    g.fillStyle = SIGNAL_LAMPS.red;
    g.fillRect(6.1, 3.1, 3.8, 2.8);
    g.fillStyle = SIGNAL_LAMPS.amber;
    g.fillRect(6.1, 6.6, 3.8, 2.8);
    g.fillStyle = SIGNAL_LAMPS.green;
    g.fillRect(6.1, 10.1, 3.8, 2.8);
  },
  // A signal head hanging from a mast arm: reads as a traffic light from afar.
  'signal-arm': (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(0.8, 0.8, 3.4, 14.8);
    g.fillRect(0.8, 0.8, 10.6, 3.4);
    g.fillRect(8.4, 3, 7, 12.6);
    g.fillStyle = INK;
    g.fillRect(1.9, 1.9, 1.2, 12.8);
    g.fillRect(1.9, 1.9, 8, 1.2);
    g.strokeStyle = INK;
    g.lineWidth = 1.2;
    g.strokeRect(9.4, 4, 5, 10.6);
    lampColumn(g, 10.7, 5.3, 2.4, 2.2, 0.75);
  },
  // The ctOS node square holding a lamp column: the quietest signal.
  'signal-node': (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 1, px - 2, px - 2);
    g.strokeStyle = INK;
    g.lineWidth = 1.5;
    g.strokeRect(2.25, 2.25, px - 4.5, px - 4.5);
    lampColumn(g, 6.4, 4.3, 3.2, 2.1, 0.55);
  },
  // A car in plan view, bonnet up: chamfered body, dark windscreen and rear
  // window, so a queue of them reads as traffic, not dots.
  'car-top': (g) => {
    solidShape(g, [
      [6.2, 1],
      [9.8, 1],
      [11.6, 2.8],
      [11.6, 13.4],
      [10.2, 15],
      [5.8, 15],
      [4.4, 13.4],
      [4.4, 2.8],
    ]);
    g.fillStyle = KEYLINE;
    path(g, [
      [6.1, 4.5],
      [9.9, 4.5],
      [10.7, 7],
      [5.3, 7],
    ]);
    g.fill();
    path(g, [
      [5.5, 11.2],
      [10.5, 11.2],
      [9.8, 12.8],
      [6.2, 12.8],
    ]);
    g.fill();
  },
  // A navigation arrowhead: heading first, at any size.
  'car-arrow': (g) =>
    solidShape(
      g,
      [
        [8, 1.2],
        [13.6, 14.6],
        [8, 11.2],
        [2.4, 14.6],
      ],
      2.4,
    ),
  // A block with a caret cut out toward the front: a vehicle as a box.
  'car-box': (g) => {
    g.fillStyle = KEYLINE;
    g.fillRect(3.4, 0.8, 9.2, 14.4);
    g.fillStyle = INK;
    g.fillRect(4.7, 2.1, 6.6, 11.8);
    g.fillStyle = KEYLINE;
    path(g, [
      [8, 3.3],
      [10.2, 6.4],
      [5.8, 6.4],
    ]);
    g.fill();
  },
};
for (const [name, draw] of Object.entries(VARIANT_SHAPES)) SHAPES[name] ??= draw;

// Surveillance kinds as pictograms in the middle of a frame (fg the mark,
// bg the ground under it, for cut-outs): the 'svb' family puts them inside
// ctOS camera brackets, the 'svs' family knocks them out of a solid badge.
const PICTO = {
  // A number plate with three characters: an ALPR reader.
  alpr: (g, fg, bg) => {
    g.fillStyle = fg;
    g.fillRect(4.3, 6, 7.4, 4);
    g.fillStyle = bg;
    for (const x of [5.3, 7.4, 9.5]) g.fillRect(x, 7.3, 1.2, 1.4);
  },
  // A sensor with sound marks either side: an acoustic sensor.
  acoustic: (g, fg) => {
    g.fillStyle = fg;
    g.fillRect(6.8, 6.8, 2.4, 2.4);
    g.strokeStyle = fg;
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(5.6, 5.2);
    g.lineTo(4.5, 8);
    g.lineTo(5.6, 10.8);
    g.moveTo(10.4, 5.2);
    g.lineTo(11.5, 8);
    g.lineTo(10.4, 10.8);
    g.stroke();
  },
  // A signal head: a red-light camera.
  redlight: (g, fg, bg) => {
    g.fillStyle = fg;
    g.fillRect(6.1, 4.4, 3.8, 7.2);
    g.fillStyle = bg;
    for (const y of [5.3, 7.3, 9.3]) g.fillRect(7.2, y, 1.6, 1.3);
  },
  // Two chevrons: a speed camera.
  speedcam: (g, fg) => {
    g.strokeStyle = fg;
    g.lineWidth = 1.4;
    g.beginPath();
    for (const x of [4.6, 8.2]) {
      g.moveTo(x, 5);
      g.lineTo(x + 2.8, 8);
      g.lineTo(x, 11);
    }
    g.stroke();
  },
  // A bullet camera, lens right.
  'cam-fixed': (g, fg) => {
    g.fillStyle = fg;
    g.fillRect(4.3, 6.2, 5.8, 3.4);
    g.fillRect(10.1, 6.8, 1.6, 2.2);
    g.fillRect(5.6, 9.6, 1.2, 1.8);
  },
  // A dome with its lens.
  'cam-dome': (g, fg, bg) => {
    g.fillStyle = fg;
    poly(g, [
      [4.5, 5.8],
      [11.5, 5.8],
      [11.5, 7.6],
      [9.8, 10.6],
      [6.2, 10.6],
      [4.5, 7.6],
    ]);
    g.fillStyle = bg;
    g.fillRect(7.2, 7.3, 1.6, 1.6);
  },
  // A small dome between pan arrows.
  'cam-ptz': (g, fg) => {
    g.fillStyle = fg;
    poly(g, [
      [6.2, 6.2],
      [9.8, 6.2],
      [9.8, 8],
      [8.9, 9.8],
      [7.1, 9.8],
      [6.2, 8],
    ]);
    poly(g, [
      [4.2, 8],
      [5.6, 6.6],
      [5.6, 9.4],
    ]);
    poly(g, [
      [11.8, 8],
      [10.4, 6.6],
      [10.4, 9.4],
    ]);
  },
  // A sentry box under its roof.
  guardpost: (g, fg, bg) => {
    g.fillStyle = fg;
    poly(g, [
      [4.3, 7.4],
      [8, 4.3],
      [11.7, 7.4],
    ]);
    g.fillRect(5.2, 7.4, 5.6, 4.2);
    g.fillStyle = bg;
    g.fillRect(6.6, 8.4, 2.8, 1.4);
  },
};
for (const [name, mark] of Object.entries(PICTO)) {
  SHAPES[`svb-${name}`] ??= (g, px) => {
    camBrackets(g, px);
    mark(g, INK, KEYLINE);
  };
  SHAPES[`svs-${name}`] ??= (g, px) => {
    g.fillStyle = KEYLINE;
    g.fillRect(1, 1, px - 2, px - 2);
    g.fillStyle = INK;
    g.fillRect(2.2, 2.2, px - 4.4, px - 4.4);
    mark(g, KEYLINE, INK);
  };
}

// Glyphs drawn in their own colours: the layer's ink must not tint them
// (renderers draw them white, keeping only the style's alpha).
const UNTINTED = new Set(['signal-color']);

export const GLYPH_NAMES = Object.keys(SHAPES);

const cache = new Map();

/**
 * A marker glyph by name: { id, image, px, untinted } where px is its canvas
 * size (a billboard scale of pixelSize / px draws it pixelSize across) and
 * untinted marks a glyph in its own colours. density: canvas pixels per CSS
 * pixel, 2 by default; icons that grow up close ask for 3 or 4
 * (core/ui/iconPrefs.js glyphDensity), each density cached under its own id.
 */
export function glyph(name, density = DENSITY) {
  const key = density === DENSITY ? name : `${name}@${density}`;
  if (cache.has(key)) return cache.get(key);
  const draw = SHAPES[name] ?? SHAPES.node;
  const px = 16;
  const { c, g } = canvas(px, density);
  draw(g, px);
  const out = {
    id: `argus-glyph-${key}`,
    image: c,
    px: px * density,
    untinted: UNTINTED.has(name),
  };
  cache.set(key, out);
  return out;
}

let imageIds = new WeakMap();
let nextImageId = 0;

/**
 * A stable atlas id for any canvas or image (for definitions that draw their own
 * glyphs, such as aircraft silhouettes), or pass through a glyph() result.
 */
export function imageGlyph(image) {
  if (image && image.id && image.image) return image;
  let id = imageIds.get(image);
  if (!id) {
    id = `argus-image-${(nextImageId += 1)}`;
    imageIds.set(image, id);
  }
  return { id, image, px: image.width || 32 };
}

// --- Cluster markers (Layer SDK "merge nearby") -------------------------------
// A group of contacts as one ctOS bracket box with the member count, over a
// second frame peeking out up and right so it reads as a stack. Drawn white
// like every glyph (the layer tints it with its own ink), one canvas per label,
// as wide as the label needs.

const CLUSTER_FONT = `600 11px 'JetBrainsMono Nerd Font', 'JetBrains Mono', ui-monospace, monospace`;
const CLUSTER_H = 20; // nominal box height, CSS px
const CLUSTER_STACK = 3; // offset of the frame behind

/** A cluster marker for a count label ("7", "300+", "2K+"): { id, image, px }. */
export function clusterGlyph(label) {
  const key = `cluster:${label}`;
  if (cache.has(key)) return cache.get(key);
  const text = String(label);
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = CLUSTER_FONT;
  const h = CLUSTER_H;
  const w = Math.max(h + 2, Math.ceil(probe.measureText(text).width) + 12);
  const s = CLUSTER_STACK;
  const c = document.createElement('canvas');
  c.width = (w + s) * DENSITY;
  c.height = (h + s) * DENSITY;
  const g = c.getContext('2d');
  g.scale(DENSITY, DENSITY);
  g.lineJoin = 'miter';
  g.lineCap = 'butt';
  // The frame behind, then the box in front on its ground (hiding the overlap).
  g.strokeStyle = INK;
  g.globalAlpha = 0.5;
  g.lineWidth = 1;
  g.strokeRect(s + 0.5, 0.5, w - 1, h - 1);
  g.globalAlpha = 1;
  g.fillStyle = KEYLINE;
  g.fillRect(0, s, w, h);
  const a = Math.min(6, h * 0.3);
  const corners = [
    [1.5, s + 1.5, 1, 1],
    [w - 1.5, s + 1.5, -1, 1],
    [1.5, s + h - 1.5, 1, -1],
    [w - 1.5, s + h - 1.5, -1, -1],
  ];
  g.strokeStyle = INK;
  g.lineWidth = 1.5;
  for (const [x, y, sx, sy] of corners) {
    g.beginPath();
    g.moveTo(x + sx * a, y);
    g.lineTo(x, y);
    g.lineTo(x, y + sy * a);
    g.stroke();
  }
  g.fillStyle = INK;
  g.font = CLUSTER_FONT;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, w / 2, s + h / 2 + 0.5);
  const out = { id: `argus-cluster-${text}`, image: c, px: (h + s) * DENSITY };
  cache.set(key, out);
  return out;
}

/** Testing aid: forget cached glyphs. */
export function _resetGlyphs() {
  cache.clear();
  imageIds = new WeakMap();
}
