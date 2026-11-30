"use strict";
/**
 * A font fills its outlines by the NON-ZERO rule only: a hole is a hole just when its contour runs the opposite way
 * round from the shape it is cut out of. SVG icons from design tools use fill-rule="evenodd", where the direction
 * does not matter, so a font built from them filled the holes (a checkbox frame became a solid square).
 *
 * evenOddToNonZero() rewrites one path so it looks the same under the non-zero rule: each closed part is given the
 * direction its nesting depth asks for (outer shapes one way, holes the other way, islands inside holes the first
 * way again). Parts that only touch or nest — every ordinary icon — come out identical. A path it cannot read is
 * returned unchanged.
 */
// svg-pathdata comes with the font builder (svgtofont). Without it the paths are left as they are.
let SVGPathData = null;
try { SVGPathData = require("svg-pathdata").SVGPathData; } catch (_) { console.warn("[webfont] svg-pathdata missing: evenodd holes are not converted"); }
const T = SVGPathData || {};

function subpaths(d) {
    const cmds = new SVGPathData(d).toAbs().normalizeHVZ().normalizeST().aToC().commands;
    const out = [];
    let cur = null;
    for (const c of cmds) {
        if (c.type === T.MOVE_TO) { cur = { start: { x: c.x, y: c.y }, segs: [] }; out.push(cur); continue; }
        if (!cur) return null;
        if (c.type === T.LINE_TO) cur.segs.push({ t: "L", x: c.x, y: c.y });
        else if (c.type === T.CURVE_TO) cur.segs.push({ t: "C", x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2, x: c.x, y: c.y });
        else if (c.type === T.QUAD_TO) cur.segs.push({ t: "Q", x1: c.x1, y1: c.y1, x: c.x, y: c.y });
        else if (c.type !== T.CLOSE_PATH) return null;
    }
    return out.filter(s => s.segs.length);
}

// The part as a polygon (curves sampled), for its area and for "is this point inside".
function polygon(sp) {
    const pts = [sp.start];
    let p = sp.start;
    for (const s of sp.segs) {
        if (s.t === "L") pts.push({ x: s.x, y: s.y });
        else for (let i = 1; i <= 8; i++) {
            const u = i / 8, v = 1 - u;
            pts.push(s.t === "C"
                ? { x: v * v * v * p.x + 3 * v * v * u * s.x1 + 3 * v * u * u * s.x2 + u * u * u * s.x, y: v * v * v * p.y + 3 * v * v * u * s.y1 + 3 * v * u * u * s.y2 + u * u * u * s.y }
                : { x: v * v * p.x + 2 * v * u * s.x1 + u * u * s.x, y: v * v * p.y + 2 * v * u * s.y1 + u * u * s.y });
        }
        p = { x: s.x, y: s.y };
    }
    return pts;
}

function area(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j].x - pts[i].x) * (pts[j].y + pts[i].y);
    return a / 2;
}

function inside(pt, pts) {
    let hit = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const a = pts[i], b = pts[j];
        if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < (b.x - a.x) * (pt.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
}

// A point safely inside the part's own outline band: the middle of its longest edge, so it is not a corner another
// part also touches.
function probe(pts) {
    let best = pts[0], len = -1;
    for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length], l = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
        if (l > len) { len = l; best = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    }
    return best;
}

function reversed(sp) {
    const ends = [sp.start].concat(sp.segs.map(s => ({ x: s.x, y: s.y })));
    const segs = [];
    for (let i = sp.segs.length - 1; i >= 0; i--) {
        const s = sp.segs[i], to = ends[i];
        if (s.t === "L") segs.push({ t: "L", x: to.x, y: to.y });
        else if (s.t === "C") segs.push({ t: "C", x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, x: to.x, y: to.y });
        else segs.push({ t: "Q", x1: s.x1, y1: s.y1, x: to.x, y: to.y });
    }
    return { start: ends[ends.length - 1], segs };
}

const n = v => String(Math.round(v * 1e4) / 1e4);
function encode(sps) {
    return sps.map(sp => "M" + n(sp.start.x) + " " + n(sp.start.y) + sp.segs.map(s =>
        s.t === "L" ? "L" + n(s.x) + " " + n(s.y)
            : s.t === "C" ? "C" + [s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(n).join(" ")
                : "Q" + [s.x1, s.y1, s.x, s.y].map(n).join(" ")).join("") + "Z").join("");
}

function evenOddToNonZero(d) {
    if (!SVGPathData) return d;
    try {
        const sps = subpaths(String(d || ""));
        if (!sps || sps.length < 2) return d;
        const polys = sps.map(polygon), areas = polys.map(area);
        let changed = false;
        const out = sps.map((sp, i) => {
            if (!areas[i]) return sp;
            const pt = probe(polys[i]);
            let depth = 0;
            for (let j = 0; j < sps.length; j++) if (j !== i && Math.abs(areas[j]) > Math.abs(areas[i]) && inside(pt, polys[j])) depth++;
            const wantPositive = depth % 2 === 0;
            if ((areas[i] > 0) === wantPositive) return sp;
            changed = true;
            return reversed(sp);
        });
        return changed ? encode(out) : d;
    } catch (_) { return d; }
}

module.exports = { evenOddToNonZero };
