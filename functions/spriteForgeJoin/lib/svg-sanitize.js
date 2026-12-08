/**
 * SVG sanitizer: is an uploaded icon safe to put into the Icon Library (and from there into the mock and master
 * sprites the product loads)?
 *
 * An SVG file can carry more than a drawing: scripts, event attributes, embedded pages, and links or styles that
 * load from another site. Such a file is REJECTED, never cleaned — the person fixes the file and uploads it again.
 *
 * The same rule list is in the page (frontend/components/javascript/svg-sanitize.js) so the person is told before
 * anything is sent; this file is the gate that cannot be skipped. Keep the two lists the same (ids and wording).
 *
 *   id       found
 *   script   <script>
 *   event    an on…= attribute (onload, onclick …)
 *   foreign  <foreignObject>, <iframe>, <object>, <embed>, <audio>, <video>, <canvas>, HTML tags
 *   link     href / xlink:href that does not point inside the file (#id)
 *   jsurl    javascript: / vbscript: / data:text/html in an attribute
 *   cssurl   @import, or url(…) that is not url(#id), in <style>, style="" or an attribute
 *   image    <image> that loads from outside the file (a data:image/… picture is allowed)
 *   entity   <!ENTITY declarations
 *   xml      no <svg> to read
 */
const cheerio = require("cheerio");

const FOREIGN = new Set(["foreignobject", "iframe", "object", "embed", "audio", "video", "canvas", "html", "body", "head",
    "div", "span", "p", "img", "form", "input", "button", "textarea", "select", "link", "meta", "base", "frame", "frameset", "applet"]);
const HREFS = new Set(["href", "xlink:href", "src"]);
const PICTURES = new Set(["image", "feimage"]);

const local = (name) => String(name || "").toLowerCase().replace(/^svg:/, "");
// what a browser reads: control characters and spaces inside "java script:" do not stop it
const squeeze = (v) => String(v == null ? "" : v).replace(/[\u0000- \u007f]+/g, "").toLowerCase();
const short = (v) => { const s = String(v == null ? "" : v).trim(); return s.length > 60 ? s.slice(0, 57) + "…" : s; };

// every url(…) of a style or attribute value must point inside the file
function outsideUrl(value) {
    const re = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi;
    let m;
    while ((m = re.exec(String(value || "")))) if (!/^#/.test(m[2].trim())) return m[2].trim() || "url()";
    return null;
}

/**
 * Every problem of the drawing in `$` (a cheerio document), as { id, message, el }.
 * One problem per rule and element: enough to tell the person what to fix.
 */
function scan($, text) {
    const out = [];
    const add = (id, message, el) => out.push({ id, message, el: el || null });

    if (/<!ENTITY/i.test(text)) add("entity", "declares XML entities (<!ENTITY>)");
    if (!$("svg").length) { add("xml", "is not a readable SVG (no <svg> found)"); return out; }

    $("*").each((_, el) => {
        const tag = local(el.name);
        if (tag === "script") { add("script", "contains a script (<script>)", el); return; }
        if (FOREIGN.has(tag)) add("foreign", `embeds other content (<${el.name}>)`, el);
        if (tag === "style") {
            const css = $(el).text();
            if (/@import/i.test(css)) add("cssurl", "style loads from outside the file (@import)", el);
            else { const u = outsideUrl(css); if (u) add("cssurl", `style loads from outside the file (url(${short(u)}))`, el); }
        }
        if ((tag === "animate" || tag === "set") && /^(xlink:)?href$/i.test(String((el.attribs || {}).attributeName || "").trim())) {
            add("link", `changes a link while it plays (<${el.name} attributeName="href">)`, el);
        }
        const attrs = el.attribs || {};
        for (const name of Object.keys(attrs)) {
            const n = name.toLowerCase(), value = attrs[name], sq = squeeze(value);
            if (/^on[a-z]/.test(n)) { add("event", `has an event attribute (${name})`, el); continue; }
            if (/^(javascript|vbscript|livescript):/.test(sq) || /^data:text\/html/.test(sq)) { add("jsurl", `has a script link (${name}="${short(value)}")`, el); continue; }
            if (HREFS.has(n)) {
                const v = String(value || "").trim();
                if (!v || v[0] === "#") continue;
                if (PICTURES.has(tag)) { if (!/^data:image\//.test(sq)) add("image", `has an image from outside the file (${short(v)})`, el); }
                else add("link", `loads from outside the file (${name}="${short(v)}")`, el);
                continue;
            }
            const u = outsideUrl(value);
            if (u) add("cssurl", `style loads from outside the file (${name}: url(${short(u)}))`, el);
        }
    });
    return out;
}

function load(text) {
    return cheerio.load(String(text || "").replace(/^﻿/, "").replace(/^\s*<\?xml[^?]*\?>\s*/i, ""), { xmlMode: true });
}

/** Problems of ONE icon's SVG: [{ id, message }] — empty when the icon is safe. */
function checkSvg(text) {
    try {
        const s = String(text || "");
        return scan(load(s), s).map(({ id, message }) => ({ id, message }));
    } catch (e) {
        return [{ id: "xml", message: "is not a readable SVG" }];
    }
}

/**
 * Problems of a whole sprite, by icon: [{ icon, problems: [{ id, message }] }].
 * An icon is a <g id> or <symbol id> directly inside the sprite; what sits elsewhere (the shared <style>, <defs>)
 * is reported under SPRITE.
 */
const SPRITE = "(sprite)";
function checkSprite(text) {
    let found;
    const s = String(text || "");
    let $;
    try { $ = load(s); found = scan($, s); } catch (e) { return [{ icon: SPRITE, problems: [{ id: "xml", message: "is not a readable SVG" }] }]; }
    const by = new Map();
    for (const p of found) {
        let icon = SPRITE;
        for (let n = p.el; n && n.type === "tag"; n = n.parent) {
            const up = n.parent;
            if (up && up.type === "tag" && local(up.name) === "svg" && (!up.parent || up.parent.type !== "tag") && n.attribs && n.attribs.id) { icon = n.attribs.id; break; }
        }
        if (!by.has(icon)) by.set(icon, []);
        by.get(icon).push({ id: p.id, message: p.message });
    }
    return Array.from(by, ([icon, problems]) => ({ icon, problems }));
}

/**
 * What a new version of a sprite adds: the problems of `next` that `current` does not have already.
 * (An old problem in the live file must not stop every later commit — it is not what this commit brings in.)
 */
function newProblems(current, next) {
    const key = (icon, p) => icon + "\n" + p.id + "\n" + p.message;
    const had = new Set();
    if (current) for (const r of checkSprite(current)) for (const p of r.problems) had.add(key(r.icon, p));
    const out = [];
    for (const r of checkSprite(next)) {
        const fresh = r.problems.filter((p) => !had.has(key(r.icon, p)));
        if (fresh.length) out.push({ icon: r.icon, problems: fresh });
    }
    return out;
}

/** The same for the drawing of an icon that may come without its <svg> element (a Library icon's content). */
function checkContent(text) {
    const s = String(text || "");
    return checkSvg(/<svg[\s>]/i.test(s) ? s : "<svg>" + s + "</svg>");
}

/** "name: reason; reason" lines for a message or the Activity log. */
function describe(rejected) {
    return (rejected || []).map((r) => `${r.icon || r.name}: ${r.problems.map((p) => p.message).join("; ")}`).join(" | ");
}

/** The error a route answers with: status 400, .rejected = [{ icon, problems }]. */
function refusal(rejected, what) {
    const n = rejected.length;
    const e = new Error(`The SVG sanitizer rejected ${n === 1 ? "an icon" : n + " icons"}${what ? " in " + what : ""} — ${describe(rejected)}`.slice(0, 900));
    e.status = 400;
    e.rejected = rejected;
    e.sanitizer = true;
    return e;
}

module.exports = { checkSvg, checkContent, checkSprite, newProblems, describe, refusal, SPRITE };
