/**
 * How a route's line on the map is stored with a trip.
 *
 * Each point is written as its distance from the one before, in Google's
 * polyline format with six decimal places. That is everything the route
 * service sends, so nothing is lost, in about an eighth of the space of a list
 * of numbers. Trips saved before this hold that list, and are still read.
 */
type Point = [number, number];

const PRECISION = 1e6;

function encodeNumber(value: number) {
  let left = value < 0 ? ~(value << 1) : value << 1;
  let text = "";
  while (left >= 0x20) {
    text += String.fromCharCode((0x20 | (left & 0x1f)) + 63);
    left >>>= 5;
  }
  return text + String.fromCharCode(left + 63);
}

export function encodeRouteLine(coords: Point[]) {
  let line = "";
  let last: Point = [0, 0];
  for (const [lat, lng] of coords) {
    const point: Point = [Math.round(lat * PRECISION), Math.round(lng * PRECISION)];
    line += encodeNumber(point[0] - last[0]) + encodeNumber(point[1] - last[1]);
    last = point;
  }
  return line;
}

function decodeRouteLine(line: string): Point[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (let index = 0; index < line.length; index += 1) {
    const chunk = line.charCodeAt(index) - 63;
    value |= (chunk & 0x1f) << shift;
    shift += 5;
    if (chunk < 0x20) {
      values.push(value & 1 ? ~(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }

  const coords: Point[] = [];
  let lat = 0;
  let lng = 0;
  for (let index = 0; index + 1 < values.length; index += 2) {
    lat += values[index];
    lng += values[index + 1];
    coords.push([lat / PRECISION, lng / PRECISION]);
  }
  return coords;
}

function isPoint(value: unknown): value is Point {
  return Array.isArray(value) && value.length >= 2 && Number.isFinite(value[0]) && Number.isFinite(value[1]);
}

/** A stored route's points, whichever way they were saved. */
export function readRouteCoords(route: { line?: unknown; coords?: unknown }): Point[] {
  if (typeof route.line === "string") return decodeRouteLine(route.line);
  return Array.isArray(route.coords) ? route.coords.filter(isPoint) : [];
}
