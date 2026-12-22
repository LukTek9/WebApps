/**
 * plan-calage.js — Calage d'un plan par 3 repères (« PDF vers SHP »).
 * Similitude (échelle uniforme, rotation, translation) aux moindres carrés entre des points du papier (mm, y vers
 * le haut) et leurs coordonnées réelles : 4 inconnues pour 6 équations, d'où un écart résiduel par repère.
 * Une affine libre passerait exactement par les 3 points, mais déformerait le plan en cachant les erreurs de saisie.
 */
import { formatNumber } from '../shared/calculation-utils.js';

const RAD = Math.PI / 180;
const DEG = 'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
export const GEOGCS = {
  4326: `GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],${DEG}`,
  4258: `GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]],${DEG}`,
  4269: `GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137.0,298.257222101]],${DEG}`,
};
// WKT ESRI relevé sur epsg.io/2154.esriwkt et spatialreference.org (identiques).
const LAMBERT93_PRJ = `PROJCS["RGF_1993_Lambert_93",GEOGCS["GCS_RGF_1993",DATUM["D_RGF_1993",SPHEROID["GRS_1980",6378137.0,298.257222101]],${DEG},PROJECTION["Lambert_Conformal_Conic"],PARAMETER["False_Easting",700000.0],PARAMETER["False_Northing",6600000.0],PARAMETER["Central_Meridian",3.0],PARAMETER["Standard_Parallel_1",49.0],PARAMETER["Standard_Parallel_2",44.0],PARAMETER["Latitude_Of_Origin",46.5],UNIT["Meter",1.0]]`;

/** Systèmes proposés. bounds : [xmin, ymin, xmax, ymax] plausibles (Lambert-93 : métropole, Corse et zone en mer). */
export const SYSTEMS = {
  2154: { name: 'Lambert-93', epsg: 'EPSG:2154', prj: LAMBERT93_PRJ, axes: ['X (m)', 'Y (m)'], names: ['X', 'Y'], bounds: [-400000, 6000000, 1350000, 7250000] },
  4326: { name: 'WGS 84', epsg: 'EPSG:4326', prj: GEOGCS[4326], axes: ['Longitude (°)', 'Latitude (°)'], names: ['Longitude', 'Latitude'], bounds: [-180, -85, 180, 85], geographic: true },
};

/** Nombre arrondi en français, sans « -0 ». */
export const fmt = (v, d = 2) => formatNumber(v, d).replace(/^-0$/, '0');
const mean = (pts) => [0, 1].map((k) => pts.reduce((s, p) => s + p[k], 0) / pts.length);

/**
 * Plan tangent local (est, nord, en mètres) de l'ellipsoïde WGS 84 au point lon0/lat0.
 * Un degré de longitude y prend sa vraie longueur ; erreur d'échelle ≈ d²/2R² (1 mm/km à 10 km du centre).
 */
export function localFrame(lon0, lat0) {
  const A = 6378137, F = 1 / 298.257223563, E2 = F * (2 - F);
  const N = (s) => A / Math.sqrt(1 - E2 * s * s);
  const ecef = (lon, lat) => {
    const s = Math.sin(lat * RAD), c = Math.cos(lat * RAD), n = N(s);
    return [n * c * Math.cos(lon * RAD), n * c * Math.sin(lon * RAD), n * (1 - E2) * s];
  };
  const o = ecef(lon0, lat0), sl = Math.sin(lon0 * RAD), cl = Math.cos(lon0 * RAD), sp = Math.sin(lat0 * RAD), cp = Math.cos(lat0 * RAD);
  const forward = (lon, lat) => {
    const [x, y, z] = ecef(lon, lat).map((v, k) => v - o[k]);
    return [-sl * x + cl * y, -sp * (cl * x + sl * y) + cp * z];
  };
  // Mètres par degré au centre : l'erreur restante est divisée par ~R/d à chaque tour.
  const mLon = N(sp) * cp * RAD, mLat = (N(sp) * (1 - E2) / (1 - E2 * sp * sp)) * RAD;
  const inverse = (x, y) => {
    let lon = lon0 + x / mLon, lat = lat0 + y / mLat;
    for (let i = 0; i < 12; i++) {
      const [fx, fy] = forward(lon, lat), dx = x - fx, dy = y - fy;
      lon += dx / mLon; lat += dy / mLat;
      if (Math.abs(dx) + Math.abs(dy) < 1e-6) break;
    }
    return [lon, lat];
  };
  return { forward, inverse };
}

/** Hauteur du triangle / plus grand côté : 0 si points confondus ou alignés. */
function flatness([a, b, c]) {
  const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]));
  const side = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1]), Math.hypot(a[0] - c[0], a[1] - c[1]));
  return side ? area2 / (side * side) : 0;
}
const turn = ([a, b, c]) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]));
const FLAT = 0.05;

/** Refuse une coordonnée hors du domaine du système (message prêt à afficher). */
export function checkCoord([x, y], epsg, label) {
  const { name, names, bounds: [x0, y0, x1, y1] } = SYSTEMS[epsg];
  const inside = (a, b) => a >= x0 && a <= x1 && b >= y0 && b <= y1;
  if (inside(x, y)) return;
  if (inside(y, x)) throw new Error(`${label} : ${names[0]} et ${names[1]} semblent inversés.`);
  const help = epsg === 2154 ? ' Vérifiez que ces coordonnées ne viennent pas d\'un autre système (CC42 à CC50, Lambert II, UTM).' : ' Saisissez des degrés décimaux.';
  throw new Error(`${label} : coordonnées hors du domaine ${name} (${names[0]} de ${fmt(x0)} à ${fmt(x1)}, ${names[1]} de ${fmt(y0)} à ${fmt(y1)}).${help}`);
}

/**
 * paper : 3 points [xmm, ymm] ; coords : 3 couples [X, Y] ou [lon, lat] ; scale : dénominateur imposé ou null ;
 * rotation : degrés imposés (sens horaire) ou null. Une valeur imposée est respectée, le reste est réajusté.
 * → { T: (xmm, ymm) → coordonnées du système, prj, scale, rotation, free: { scale, rotation }, residuals (m), warnings }.
 */
export function solveCalage({ paper, coords, epsg, scale = null, rotation = null }) {
  const sys = SYSTEMS[epsg];
  coords.forEach((c, i) => checkCoord(c, epsg, `Point ${i + 1}`));
  const frame = sys.geographic ? localFrame(...mean(coords)) : null;
  const ground = frame ? coords.map((c) => frame.forward(...c)) : coords;
  if (flatness(paper) < FLAT) throw new Error('Les 3 repères du plan sont confondus ou presque alignés : écartez-les pour former un triangle.');
  if (flatness(ground) < FLAT) throw new Error('Les coordonnées saisies sont confondues ou presque alignées, alors que les repères du plan ne le sont pas : vérifiez-les.');

  // Nombres complexes : terrain − g = m·e^(iθ)·(papier − p) ; c = Σ conj(z)·w / Σ|z|² donne m et θ optimaux.
  const p = mean(paper), g = mean(ground);
  let re = 0, im = 0, zz = 0;
  paper.forEach(([x, y], i) => {
    const zx = x - p[0], zy = y - p[1], wx = ground[i][0] - g[0], wy = ground[i][1] - g[1];
    re += zx * wx + zy * wy; im += zx * wy - zy * wx; zz += zx * zx + zy * zy;
  });
  re /= zz; im /= zz;
  const free = { scale: Math.hypot(re, im) * 1000, rotation: -Math.atan2(im, re) / RAD || 0 }; // m/mm → dénominateur ; rotation horaire
  const theta = rotation === null ? Math.atan2(im, re) : -rotation * RAD;
  const m = scale === null ? re * Math.cos(theta) + im * Math.sin(theta) : scale / 1000;
  const used = { scale: m * 1000, rotation: rotation ?? free.rotation };
  if (!(m > 0)) throw new Error(`La rotation imposée (${fmt(rotation)}°) contredit les points, qui donnent ${fmt(free.rotation)}°.`);

  const a = m * Math.cos(theta), b = m * Math.sin(theta);
  const toGround = (x, y) => [g[0] + a * (x - p[0]) - b * (y - p[1]), g[1] + b * (x - p[0]) + a * (y - p[1])];
  const residuals = paper.map((q, i) => { const t = toGround(...q); return Math.hypot(t[0] - ground[i][0], t[1] - ground[i][1]); });

  const warnings = [];
  const angleGap = Math.abs(((used.rotation - free.rotation + 540) % 360 + 360) % 360 - 180);
  const mirrored = turn(paper) !== turn(ground);
  if (mirrored) warnings.push(`Les coordonnées dessinent le triangle en miroir : ${sys.names[0]} et ${sys.names[1]} inversés, ou deux points échangés.`);
  // 1 % : au-dessus de l'altération linéaire du Lambert-93 (≤ 0,3 %) et de l'imprécision normale des clics.
  else if (scale !== null && Math.abs(scale / free.scale - 1) > 0.01) warnings.push(`Échelle imposée 1/${fmt(scale, 1)}, mais les points donnent 1/${fmt(free.scale, 1)}.`);
  if (!mirrored && rotation !== null && angleGap > 1) warnings.push(`Rotation imposée ${fmt(rotation)}°, mais les points donnent ${fmt(free.rotation)}°.`);
  const worst = Math.max(...residuals), paperGap = worst / m;
  if (paperGap > 2) warnings.push(`Écart important : ${fmt(worst)} m, soit ${fmt(paperGap, 1)} mm sur le plan. Vérifiez les coordonnées et la position des repères.`);

  return { T: frame ? (x, y) => frame.inverse(...toGround(x, y)) : toGround, prj: sys.prj, ...used, free, residuals, warnings };
}
