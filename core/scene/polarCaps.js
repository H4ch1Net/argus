import * as Cesium from 'cesium';

// The 3D terrain (Esri's) comes in Web Mercator tiles, which end at 85.05
// degrees: beyond that there is no globe at all, and the glow of the sky on the
// far side showed through as a white disc on each pole. Two caps in the map's
// ground colour close the holes. They lie a little under the surface, so
// where the terrain does reach the poles (the flat globe) it covers them.

const EDGE_DEG = 84.9;
const DEPTH_M = -400;

/** @param {import('cesium').Scene} scene */
export function addPolarCaps(scene, css = '#121212') {
  const color = Cesium.ColorGeometryInstanceAttribute.fromColor(
    Cesium.Color.fromCssColorString(css),
  );
  const cap = (south, north) =>
    new Cesium.GeometryInstance({
      geometry: new Cesium.RectangleGeometry({
        rectangle: Cesium.Rectangle.fromDegrees(-180, south, 180, north),
        height: DEPTH_M,
        vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
      }),
      attributes: { color },
    });
  return scene.primitives.add(
    new Cesium.Primitive({
      geometryInstances: [cap(EDGE_DEG, 90), cap(-90, -EDGE_DEG)],
      appearance: new Cesium.PerInstanceColorAppearance({
        flat: true,
        translucent: false,
      }),
      allowPicking: false,
    }),
  );
}
