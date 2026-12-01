"use strict";
/**
 * Strokes for a web font.
 *
 * A font glyph is filled outlines only: it has no stroke. An icon drawn with strokes (stroke="currentColor"
 * stroke-width="1.5", the CRM Library style) therefore has to be redrawn as the OUTLINE of its strokes, with the
 * stroke width decided at that moment. outline(svg, width) does that:
 *
 *   - every drawn shape is read as polygons (curves sampled finely), with its transforms applied;
 *   - a stroked shape gives the outline of its stroke (joins and caps as the SVG asks: round, miter, bevel / butt,
 *     round, square), `width` replacing the drawn stroke-width when it is given;
 *   - a filled shape gives its fill, by its own fill rule;
 *   - every contour is turned the same way round (holes the other way), so the font's non-zero filling shows the
 *     parts joined, never cancelling each other.
 *
 * Looks given by a <style> block with classes (Illustrator exports) are read too.
 *
 * An icon with no stroke and no style block is returned as null: the caller keeps its own, curve-preserving path for it.
 * withStrokeWidth(svg, width) only rewrites the stroke-width values of a drawing (for the SVG sprite).
 */
const cheerio = require("cheerio");
const { NS } = require("parse5").html;
let SVGPathData = null;
try { SVGPathData = require("svg-pathdata").SVGPathData; } catch (_) { console.warn("[webfont] svg-pathdata missing: strokes are not outlined"); }
const T = SVGPathData || {};

const SHAPES = "path, rect, circle, ellipse, line, polyline, polygon";
const INHERITED = ["fill", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "display", "visibility"];
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const noXml = (s) => String(s || "").replace(/^<\?xml[^?]*\?>\s*/i, "");

// ── presentation: the value an element really has (its style, its attribute, or what it inherits) ──
function ownProp(el, name) {
    const a = el.attribs || {};
    const st = new RegExp("(?:^|;)\\s*" + name + "\\s*:\\s*([^;]+)", "i").exec(a.style || "");
    const v = st ? st[1] : a[name];
    return v != null && String(v).trim() !== "" ? String(v).trim() : null;
}
function prop(el, name) {
    for (let n = el; n && n.type === "tag"; n = n.parent) {
        const v = ownProp(n, name);
        if (v != null && v.toLowerCase() !== "inherit") return v;
    }
    return null;
}
const isNone = (v) => !v || /^(none|transparent)$/i.test(v);

/**
 * Illustrator and other tools put the look of an icon in a <style> block with classes (.st1 { fill: none;
 * stroke: #313949; stroke-width: 1.5px }) instead of attributes. The rules are written onto the elements they
 * name (as inline style, after any style the element has itself), so the rest of this file sees them.
 * Understood: .class, tag, #id, tag.class, *, and lists of those; anything else is left alone.
 */
function applyCss($) {
    const css = $("style").toArray().map(el => $(el).text()).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    if (!css.trim()) return false;
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m, order = 0;
    while ((m = re.exec(css))) {
        const body = m[2].trim().replace(/;\s*$/, "");
        if (!body) continue;
        for (const sel of m[1].split(",").map(x => x.trim()).filter(Boolean)) {
            const x = /^(\*|[a-zA-Z][\w-]*)?(?:#([\w-]+))?((?:\.[\w-]+)*)$/.exec(sel);
            if (!x) continue;
            const classes = x[3] ? x[3].slice(1).split(".") : [];
            rules.push({ tag: x[1] && x[1] !== "*" ? x[1] : "", id: x[2] || "", classes, body, rank: (x[2] ? 100 : 0) + classes.length * 10 + (x[1] && x[1] !== "*" ? 1 : 0), order: order++ });
        }
    }
    if (!rules.length) return false;
    rules.sort((a, b) => b.rank - a.rank || b.order - a.order); // strongest first: the first value found wins
    $("*").each((_, el) => {
        const a = el.attribs || {};
        const cls = String(a.class || "").split(/\s+/).filter(Boolean);
        const hit = rules.filter(r => (!r.tag || r.tag === el.name) && (!r.id || r.id === a.id) && r.classes.every(c => cls.includes(c)));
        if (hit.length) a.style = [a.style, ...hit.map(r => r.body)].filter(Boolean).join(";");
    });
    return true;
}

// ── transforms ──
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
function parseTransform(s) {
    let m = [1, 0, 0, 1, 0, 0];
    const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gi;
    let x;
    while ((x = re.exec(String(s || "")))) {
        const a = x[2].split(/[\s,]+/).filter(Boolean).map(Number);
        const k = x[1].toLowerCase();
        let t = null;
        if (k === "matrix" && a.length >= 6) t = a.slice(0, 6);
        else if (k === "translate") t = [1, 0, 0, 1, a[0] || 0, a[1] || 0];
        else if (k === "scale") t = [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0];
        else if (k === "rotate") {
            const r = (a[0] || 0) * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
            t = [c, sn, -sn, c, 0, 0];
            if (a.length >= 3) t = mul(mul([1, 0, 0, 1, a[1], a[2]], t), [1, 0, 0, 1, -a[1], -a[2]]);
        } else if (k === "skewx") t = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0];
        else if (k === "skewy") t = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
        if (t && t.every(Number.isFinite)) m = mul(m, t);
    }
    return m;
}
function matrixOf(el) {
    const chain = [];
    for (let n = el; n && n.type === "tag" && n.name !== "svg"; n = n.parent) chain.unshift(parseTransform(n.attribs && n.attribs.transform));
    return chain.reduce(mul, [1, 0, 0, 1, 0, 0]);
}
const apply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];

// ── shapes → path data → polylines ──
function shapeToD(el) {
    const a = el.attribs || {};
    const n = (k) => num(a[k], 0);
    switch (el.name) {
        case "path": return a.d || "";
        case "line": return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`;
        case "polyline":
        case "polygon": {
            const p = String(a.points || "").split(/[\s,]+/).filter(Boolean).map(Number);
            if (p.length < 4 || p.some(v => !Number.isFinite(v))) return "";
            let d = "";
            for (let i = 0; i + 1 < p.length; i += 2) d += (i ? "L" : "M") + p[i] + " " + p[i + 1];
            return d + (el.name === "polygon" ? "Z" : "");
        }
        case "circle":
        case "ellipse": {
            const rx = el.name === "circle" ? n("r") : n("rx"), ry = el.name === "circle" ? n("r") : n("ry");
            if (rx <= 0 || ry <= 0) return "";
            const cx = n("cx"), cy = n("cy");
            return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
        }
        case "rect": {
            const w = n("width"), h = n("height"), x = n("x"), y = n("y");
            if (w <= 0 || h <= 0) return "";
            let rx = a.rx != null ? num(a.rx, 0) : num(a.ry, 0), ry = a.ry != null ? num(a.ry, 0) : rx;
            rx = Math.min(Math.max(rx, 0), w / 2); ry = Math.min(Math.max(ry, 0), h / 2);
            if (!rx || !ry) return `M${x} ${y}L${x + w} ${y}L${x + w} ${y + h}L${x} ${y + h}Z`;
            return `M${x + rx} ${y}L${x + w - rx} ${y}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}L${x + w} ${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}` +
                `L${x + rx} ${y + h}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}L${x} ${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`;
        }
        default: return "";
    }
}

// Path data as polylines: [{ pts: [[x, y]…], closed }]. Curves are sampled so they stay within `tol` of the curve.
function polylines(d, tol) {
    const cmds = new SVGPathData(d).toAbs().normalizeHVZ().normalizeST().aToC().commands;
    const out = [];
    let cur = null, p = [0, 0];
    const steps = (dev) => Math.min(96, Math.max(1, Math.ceil(Math.sqrt(dev / tol))));
    for (const c of cmds) {
        if (c.type === T.MOVE_TO) { cur = { pts: [[c.x, c.y]], closed: false, drawn: false }; out.push(cur); p = [c.x, c.y]; continue; }
        if (!cur) continue;
        cur.drawn = true;
        if (c.type === T.CLOSE_PATH) {
            cur.closed = true;
            p = cur.pts[0].slice();
            cur = { pts: [p.slice()], closed: false, drawn: false }; // what follows a Z without an M starts where the part started
            out.push(cur);
            continue;
        }
        if (c.type === T.LINE_TO) cur.pts.push([c.x, c.y]);
        else if (c.type === T.CURVE_TO) {
            const dev = 0.75 * Math.max(Math.hypot(p[0] - 2 * c.x1 + c.x2, p[1] - 2 * c.y1 + c.y2), Math.hypot(c.x1 - 2 * c.x2 + c.x, c.y1 - 2 * c.y2 + c.y));
            const n = steps(dev);
            for (let i = 1; i <= n; i++) {
                const u = i / n, v = 1 - u;
                cur.pts.push([v * v * v * p[0] + 3 * v * v * u * c.x1 + 3 * v * u * u * c.x2 + u * u * u * c.x,
                    v * v * v * p[1] + 3 * v * v * u * c.y1 + 3 * v * u * u * c.y2 + u * u * u * c.y]);
            }
        } else if (c.type === T.QUAD_TO) {
            const n = steps(0.25 * Math.hypot(p[0] - 2 * c.x1 + c.x, p[1] - 2 * c.y1 + c.y));
            for (let i = 1; i <= n; i++) {
                const u = i / n, v = 1 - u;
                cur.pts.push([v * v * p[0] + 2 * v * u * c.x1 + u * u * c.x, v * v * p[1] + 2 * v * u * c.y1 + u * u * c.y]);
            }
        } else continue;
        p = [c.x, c.y];
    }
    return out.filter(s => s.drawn).map(clean).filter(s => s.pts.length); // a lone "move to" draws nothing
}

// No point twice in a row; a closed part does not repeat its first point at the end.
function clean(s) {
    const pts = [];
    for (const q of s.pts) {
        const l = pts[pts.length - 1];
        if (!l || Math.hypot(q[0] - l[0], q[1] - l[1]) > 1e-7) pts.push(q);
    }
    if (s.closed && pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-7) pts.pop();
    return { pts, closed: s.closed && pts.length > 2 };
}

// ── the outline of a stroke ──
function arc(out, c, r, a0, sweep, tol) {
    const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r))) || 0.3;
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / step));
    for (let i = 0; i <= n; i++) { const a = a0 + sweep * i / n; out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); }
}

/**
 * The offset of a polyline on ONE side (the side at +90° of the direction of travel), `h` away. At a corner that
 * turns away from this side the join is drawn; at a corner that turns towards it the two offset lines meet in a
 * point — or, when the lines next to the corner are too short for that, the offset goes through the corner itself,
 * which keeps every piece of the outline turning the same way (so non-zero filling stays right).
 */
function offsetSide(P, closed, h, st, tol) {
    const n = P.length, out = [];
    const segs = closed ? n : n - 1;
    const dir = [], len = [];
    for (let i = 0; i < segs; i++) {
        const a = P[i], b = P[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        dir.push([(b[0] - a[0]) / l, (b[1] - a[1]) / l]); len.push(l);
    }
    const nrm = (d) => [-d[1], d[0]];
    const corner = (V, i0, i1) => {
        const d0 = dir[i0], d1 = dir[i1], n0 = nrm(d0), n1 = nrm(d1);
        const A = [V[0] + h * n0[0], V[1] + h * n0[1]], B = [V[0] + h * n1[0], V[1] + h * n1[1]];
        const cross = d0[0] * d1[1] - d0[1] * d1[0], dot = d0[0] * d1[0] + d0[1] * d1[1];
        if (Math.abs(cross) < 1e-9 && dot > 0) { out.push(A); return; }       // straight on
        const turn = Math.acos(Math.max(-1, Math.min(1, dot)));               // 0 … π
        const reach = 1 / Math.cos(turn / 2);                                 // how far the meeting point is, in h
        const tip = () => { const sx = n0[0] + n1[0], sy = n0[1] + n1[1], l = Math.hypot(sx, sy); return [V[0] + sx / l * h * reach, V[1] + sy / l * h * reach]; };
        if (cross > 1e-9) {                                                   // this side is the inside of the turn
            const trim = h * Math.tan(turn / 2);
            if (turn < Math.PI - 1e-3 && trim <= len[i0] / 2 && trim <= len[i1] / 2) out.push(tip());
            else out.push(A, V.slice(), B);
            return;
        }
        // the outside of the turn (or a full turn back): the join
        if (st.join === "round") arc(out, V, h, Math.atan2(n0[1], n0[0]), -turn, tol);
        else if (st.join === "miter" && turn < Math.PI - 1e-3 && reach <= st.miter) out.push(tip());
        else out.push(A, B);
    };
    if (closed) {
        for (let i = 0; i < n; i++) corner(P[i], (i + n - 1) % n, i);
    } else {
        const f = nrm(dir[0]), l = nrm(dir[segs - 1]);
        out.push([P[0][0] + h * f[0], P[0][1] + h * f[1]]);
        for (let i = 1; i < n - 1; i++) corner(P[i], i - 1, i);
        out.push([P[n - 1][0] + h * l[0], P[n - 1][1] + h * l[1]]);
    }
    return out;
}

// The cap after an offset side arrived at end point E travelling in direction d.
function capAt(out, E, d, h, st, tol) {
    if (st.cap === "round") {
        const full = [];
        arc(full, E, h, Math.atan2(d[0], -d[1]), -Math.PI, tol);
        out.push(...full.slice(1, -1));
    } else if (st.cap === "square") {
        out.push([E[0] - h * d[1] + h * d[0], E[1] + h * d[0] + h * d[1]], [E[0] + h * d[1] + h * d[0], E[1] - h * d[0] + h * d[1]]);
    }
}

// The contours of the stroke of one polyline. Every contour runs the same way round (holes the other way).
function strokeOf(s, st, tol) {
    const h = st.width / 2, P = s.pts, n = P.length;
    if (n === 1) { // a dot: only round and square caps draw something
        if (st.cap === "round") { const c = []; arc(c, P[0], h, 0, -2 * Math.PI, tol); c.pop(); return [c]; }
        if (st.cap === "square") return [[[P[0][0] - h, P[0][1] + h], [P[0][0] + h, P[0][1] + h], [P[0][0] + h, P[0][1] - h], [P[0][0] - h, P[0][1] - h]]];
        return [];
    }
    const back = P.slice().reverse();
    if (s.closed) return [offsetSide(P, true, h, st, tol), offsetSide(back, true, h, st, tol)];
    const out = offsetSide(P, false, h, st, tol);
    const dl = [P[n - 1][0] - P[n - 2][0], P[n - 1][1] - P[n - 2][1]], ll = Math.hypot(dl[0], dl[1]);
    capAt(out, P[n - 1], [dl[0] / ll, dl[1] / ll], h, st, tol);
    out.push(...offsetSide(back, false, h, st, tol));
    const df = [P[0][0] - P[1][0], P[0][1] - P[1][1]], lf = Math.hypot(df[0], df[1]);
    capAt(out, P[0], [df[0] / lf, df[1] / lf], h, st, tol);
    return [out];
}

// ── fills: every contour of a filled shape, turned so that non-zero filling draws what its own rule drew ──
function area(p) {
    let a = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[i][0]) * (p[j][1] + p[i][1]);
    return a / 2;
}
function winding(pt, p) { // how many times the polygon goes round the point (signed)
    let w = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const a = p[j], b = p[i];
        const side = (b[0] - a[0]) * (pt[1] - a[1]) - (pt[0] - a[0]) * (b[1] - a[1]);
        if (a[1] <= pt[1]) { if (b[1] > pt[1] && side > 0) w++; } else if (b[1] <= pt[1] && side < 0) w--;
    }
    return w;
}
function fillOf(parts, evenodd, eps) {
    const polys = parts.map(s => s.pts).filter(p => p.length > 2 && Math.abs(area(p)) > 1e-9);
    const painted = (pt) => { const w = polys.reduce((sum, p) => sum + winding(pt, p), 0); return evenodd ? (w & 1) !== 0 : w !== 0; };
    const out = [];
    for (const p of polys) {
        // the longest edge: look just to each side of its middle
        let best = 0, bi = 0;
        for (let i = 0; i < p.length; i++) { const b = p[(i + 1) % p.length], l = Math.hypot(b[0] - p[i][0], b[1] - p[i][1]); if (l > best) { best = l; bi = i; } }
        const a = p[bi], b = p[(bi + 1) % p.length];
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], nx = -(b[1] - a[1]) / best, ny = (b[0] - a[0]) / best;
        const e = Math.min(eps, best / 4);
        const one = [mid[0] + nx * e, mid[1] + ny * e], two = [mid[0] - nx * e, mid[1] - ny * e];
        const p1 = painted(one), p2 = painted(two);
        if (p1 === p2) continue;                        // paint on both sides, or on neither: this contour draws no edge
        const insideIsOne = winding(one, p) !== 0;      // which of the two points lies inside this contour
        const outer = insideIsOne ? p1 : p2;            // paint is inside it → an outer edge; outside it → a hole
        const want = outer ? 1 : -1;
        out.push(Math.sign(area(p)) === want * OUTER ? p : p.slice().reverse());
    }
    return out;
}
// the way round every stroke outline above runs (found once, from a plain line)
const OUTER = Math.sign(area(strokeOf({ pts: [[0, 0], [10, 0]], closed: false }, { width: 2, join: "miter", cap: "butt", miter: 4 }, 0.01)[0]));

// two decimals: a hundredth of a unit of the drawing is far below one unit of the font's grid
const r3 = (v) => { const s = (Math.round(v * 100) / 100).toString(); return s === "-0" ? "0" : s; };

/**
 * svgText redrawn with its strokes as outlines. `width` (a number) replaces every drawn stroke-width; null keeps
 * each stroke as drawn. Returns null when the drawing has no stroke (nothing to do) or cannot be read.
 */
function outline(svgText, width) {
    if (!SVGPathData) return null;
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return null;
        const styled = applyCss($);
        const els = $svg.find(SHAPES).toArray().filter(el => !$(el).closest("clipPath, mask, defs, symbol, pattern, marker").length
            && String(prop(el, "display") || "").toLowerCase() !== "none" && String(prop(el, "visibility") || "").toLowerCase() !== "hidden");
        const strokeWidthOf = (el) => (isNone(prop(el, "stroke")) ? 0 : (width != null ? width : num(prop(el, "stroke-width"), 1)));
        // nothing stroked and no style sheet: the caller's own path keeps the curves of a plain filled icon
        if (!styled && !els.some(el => strokeWidthOf(el) > 0)) return null;

        const vbAttr = $svg.attr("viewBox");
        const vb = vbAttr ? vbAttr.split(/[\s,]+/).map(Number) : [0, 0, num($svg.attr("width"), 24), num($svg.attr("height"), 24)];
        const size = Math.max(vb[2] || 24, vb[3] || 24);
        const tol = size / 1500; // well under one unit of the font's 1000-unit grid

        const contours = [];
        for (const el of els) {
            const d = shapeToD(el);
            if (!d) continue;
            const m = matrixOf(el);
            const det = m[0] * m[3] - m[1] * m[2];
            if (!det) continue;
            const scale = Math.sqrt(Math.abs(det));
            const parts = polylines(d, tol / scale);
            const place = (c) => { const q = c.map(pt => apply(m, pt)); return det < 0 ? q.reverse() : q; };

            if (!isNone(prop(el, "fill") || "black")) {
                const evenodd = String(prop(el, "fill-rule") || "").toLowerCase() === "evenodd";
                // an open part is filled as if it were closed
                fillOf(parts, evenodd, tol / scale).forEach(c => contours.push(place(c)));
            }
            const w = strokeWidthOf(el);
            if (w > 0) {
                const st = {
                    width: w,
                    join: String(prop(el, "stroke-linejoin") || "miter").toLowerCase(),
                    cap: String(prop(el, "stroke-linecap") || "butt").toLowerCase(),
                    miter: num(prop(el, "stroke-miterlimit"), 4)
                };
                for (const s of parts) strokeOf(s, st, tol / scale).forEach(c => { if (c.length > 2) contours.push(place(c)); });
            }
        }
        if (!contours.length) return null;
        const d = contours.map(c => "M" + c.map(p => r3(p[0]) + " " + r3(p[1])).join("L") + "Z").join("");
        return `<svg xmlns="${NS.SVG}" viewBox="${vb.join(" ")}"><path d="${d}"/></svg>`;
    } catch (e) {
        console.warn("[webfont] stroke outline failed:", e.message);
        return null;
    }
}

// Does the drawing use a stroke at all?
function hasStroke(svgText) {
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        applyCss($);
        return $("svg").first().find(SHAPES).toArray().some(el => !$(el).closest("clipPath, mask, defs").length && !isNone(prop(el, "stroke")));
    } catch (_) { return false; }
}

// The same drawing with every stroke-width set to `width` (for the SVG sprite, which keeps real strokes).
function withStrokeWidth(svgText, width) {
    if (width == null) return svgText;
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return svgText;
        let found = false;
        $svg.find("*").addBack().each((_, el) => {
            const a = el.attribs || {};
            if (a["stroke-width"] != null) { a["stroke-width"] = String(width); found = true; }
            if (a.style && /stroke-width\s*:/i.test(a.style)) { a.style = a.style.replace(/stroke-width\s*:\s*[^;]+/i, "stroke-width:" + width); found = true; }
        });
        // widths written in a <style> block
        $svg.find("style").each((_, el) => {
            const css = $(el).text();
            if (!/stroke-width\s*:/i.test(css)) return;
            $(el).text(css.replace(/stroke-width\s*:\s*[^;}]+/gi, "stroke-width: " + width));
            found = true;
        });
        if (!found) $svg.attr("stroke-width", String(width));
        return $.xml($svg);
    } catch (_) { return svgText; }
}

// A stroke width a person may choose: a number from 0.1 to 20, or null ("as drawn").
function widthOf(v) {
    if (v == null || v === "") return null;
    const n = parseFloat(v);
    return Number.isFinite(n) && n >= 0.1 && n <= 20 ? Math.round(n * 100) / 100 : null;
}

module.exports = { outline, hasStroke, withStrokeWidth, widthOf, INHERITED };
