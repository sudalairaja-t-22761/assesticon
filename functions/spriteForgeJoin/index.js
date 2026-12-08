"use strict";

// Load environment variables:
// - FORCE_LOCAL_ENV=true  → always load .env (local dev, skips .env.production)
// - otherwise             → .env.production is preferred; .env is fallback
// .env is listed in .catalystignore and NOT uploaded to Catalyst, so
// .env.production is always used in deployed / catalyst-serve environments.
try {
    const dotenv = require("dotenv");
    const fs = require("fs");
    const path = require("path");
    const prodEnv  = path.join(__dirname, ".env.production");
    const localEnv = path.join(__dirname, ".env");
    const forceLocal = String(process.env.FORCE_LOCAL_ENV || "").toLowerCase() === "true";
    if (!forceLocal && fs.existsSync(prodEnv)) {
        dotenv.config({ path: prodEnv });
    } else if (fs.existsSync(localEnv)) {
        dotenv.config({ path: localEnv });
    }
} catch (_) {}

// ===================================
// SVG Sprite Service — Complete Serverless Code
// Fully server-based (NO localStorage dependency)
// ===================================
//
// SETUP REQUIRED:
// -----------------------------------------------
// 1. Go to Catalyst Console → Data Store
// 2. Create a new table called: SpriteRegistry
// 3. Add these columns:
//    ┌──────────────┬──────────┬────────────┐
//    │ Column Name  │ Type     │ Required   │
//    ├──────────────┼──────────┼────────────┤
//    │ sprite_name  │ TEXT     │ Yes        │
//    │ file_id      │ TEXT     │ Yes        │
//    │ file_name    │ TEXT     │ No         │
//    └──────────────┴──────────┴────────────┘
//    (ROWID, CREATEDTIME, MODIFIEDTIME are auto-created)
//
// 4. Go to Settings → Permission → Add this function
//    to the allowed roles for Data Store access.
//
// 5. Ensure File Store folder exists:
//    FOLDER_ID = "32235000000015888"
// -----------------------------------------------

const express = require("express");
const catalyst = require("zcatalyst-sdk-node");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const multer = require("multer");
const cheerio = require("cheerio");
const { v4: uuidv4 } = require("uuid");
const fsAsync = require("fs").promises;

// ── Local-dev webfont storage (used when Catalyst runtime is unavailable) ────
const LOCAL_WF_DIR   = path.join(os.tmpdir(), "svgforge-wf");
const LOCAL_WF_INDEX = path.join(LOCAL_WF_DIR, "_index.json");

function localWfRead()  { try { return JSON.parse(fs.readFileSync(LOCAL_WF_INDEX, "utf8")); } catch (_) { return { entries: [] }; } }
function localWfWrite(idx) { fs.mkdirSync(LOCAL_WF_DIR, { recursive: true }); fs.writeFileSync(LOCAL_WF_INDEX, JSON.stringify(idx, null, 2)); }

// ── Catalyst Stratus object storage — zcatalyst-sdk-node ─────────────────────
// The bucket name is taken from STRATUS_BUCKET_NAME (preferred) or derived from
// STRATUS_BUCKET_URL by stripping the environment suffix that the SDK re-adds:
//   https://publicsvg-development.lzstratus.com → "publicsvg"
// The Stratus domain suffix is also extracted so the SDK targets the right DC.
const _stratusBucketUrl = (process.env.STRATUS_BUCKET_URL || "").replace(/\/+$/, "");
const _stratusHostname  = (() => { try { return new URL(_stratusBucketUrl).hostname; } catch (_) { return ""; } })();
const _stratusLabel     = _stratusHostname.split(".")[0] || "";  // e.g. "publicsvg-development"
// Export the domain suffix before the SDK is required (it snapshots it at load time).
if (_stratusHostname && !process.env.X_ZOHO_STRATUS_RESOURCE_SUFFIX) {
    const dot = _stratusHostname.indexOf(".");
    if (dot > -1) process.env.X_ZOHO_STRATUS_RESOURCE_SUFFIX = _stratusHostname.slice(dot);
}
const STRATUS_BUCKET_NAME = (() => {
    if (process.env.STRATUS_BUCKET_NAME) return process.env.STRATUS_BUCKET_NAME.trim();
    const env = (process.env.ZC_ENVIRONMENT || "development").trim().toLowerCase();
    return env && _stratusLabel.toLowerCase().endsWith(`-${env}`)
        ? _stratusLabel.slice(0, -(env.length + 1))
        : _stratusLabel;
})();

/** True when the Catalyst runtime has injected credential headers. */
function isCatalystRuntime(req) {
    return !!(req && req.headers && (req.headers["x-zc-projectid"] || req.headers["x-zc-admin-cred-token"]));
}

/**
 * True when Stratus should be used:
 * - Always in Catalyst runtime (production / catalyst serve)
 * - In local dev when ZC_PROJECT_ID + STRATUS_BUCKET_NAME are both set
 *   AND STRATUS_ALLOW_LOCAL_FALLBACK is not "true"
 */
function shouldUseStratus(req) {
    if (isCatalystRuntime(req)) return true;
    if (String(process.env.STRATUS_ALLOW_LOCAL_FALLBACK || "").toLowerCase() === "true") return false;
    return !!(process.env.ZC_PROJECT_ID && STRATUS_BUCKET_NAME);
}

/**
 * Build a synthetic basicio-compatible object for the SDK.
 * The SDK accepts:
 *   - advancedio: { headers: { 'x-zc-projectid': ..., 'x-zc-admin-cred-token': ... } }
 *   - basicio:    { catalystHeaders: { same headers } }
 *
 * We use advancedio format: wrap env vars into a fake req-like object with a
 * `headers` property so catalyst.initialize() treats it as an Advanced I/O call.
 */
const { fakeReqFromEnv: _fakeReqFromEnv } = require("./lib/catalyst-local"); // local-run credentials from .env

/** Bucket instance — uses admin scope so deletePath/deleteObject are allowed. */
function stratusBucket(req) {
    if (!STRATUS_BUCKET_NAME) throw new Error("STRATUS_BUCKET_NAME is not configured");

    let initObj;
    if (isCatalystRuntime(req)) {
        // Production / catalyst serve: use real request (has runtime headers)
        initObj = req;
    } else {
        // Local dev with env credentials: build a fake req with catalyst headers
        initObj = _fakeReqFromEnv();
        if (!initObj) throw new Error("Local Stratus requires ZC_PROJECT_ID and ZC_PROJECT_KEY in .env");
    }

    const instance = catalyst.initialize(initObj, { scope: "admin" });
    if (typeof instance.stratus !== "function") throw new Error("zcatalyst-sdk-node does not expose Stratus — upgrade to 3.x");
    return instance.stratus().bucket(STRATUS_BUCKET_NAME);
}

/** Drain a stream/Buffer/string returned by getObject() into a Buffer. */
async function _drainStream(body) {
    if (!body) return Buffer.alloc(0);
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === "string") return Buffer.from(body, "utf8");
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
}

async function stratusPut(req, key, buf, ct) {
    const { Readable } = require("stream");
    await stratusBucket(req).putObject(key, Readable.from(buf), {
        overwrite: true,
        contentType: ct || "application/octet-stream"
    });
}
async function stratusGet(req, key) {
    return _drainStream(await stratusBucket(req).getObject(key));
}
async function stratusDelete(req, key) {
    try { await stratusBucket(req).deleteObject(key); }
    catch (e) { console.warn(`[stratus] deleteObject(${key}) warn:`, e.message); }
}
async function stratusDeletePath(req, prefix) {
    const p = String(prefix || "").replace(/\/*$/, "/");
    await stratusBucket(req).deletePath(p);
}
async function stratusReadIndex(req, sub) {
    try { return JSON.parse((await stratusGet(req, `${sub}/webfonts/_index.json`)).toString("utf8")); }
    catch (_) { return { entries: [] }; }
}
async function stratusWriteIndex(req, sub, idx) {
    await stratusPut(req, `${sub}/webfonts/_index.json`,
        Buffer.from(JSON.stringify(idx, null, 2), "utf8"), "application/json");
}

const app = express();
app.use(express.json({ limit: "10mb" }));

// Resolved before the CORS middleware so the handler can reference it
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
    .split(",").map((s) => s.trim()).filter(Boolean);

app.use((req, res, next) => {
    const origin = req.headers.origin || "";
    let isLocalOrigin = false;
    try { const u = new URL(origin); isLocalOrigin = u.hostname === "localhost" || u.hostname === "127.0.0.1"; } catch (_) {}
    if (!origin || isLocalOrigin || ALLOWED_ORIGINS.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin || "*");
        res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-session-id");
    if (req.method === "OPTIONS") {
        return res.status(204).end();
    }
    next();
});

const FOLDER_ID = process.env.FOLDER_ID || "37672000000012906";
const TABLE_NAME = "SpriteForgeRegistry";

const ZOHO_ACCOUNTS_BASE = process.env.ZOHO_ACCOUNTS_BASE || "https://accounts.zoho.in";
const ZOHO_AUTH_URL = `${ZOHO_ACCOUNTS_BASE}/oauth/v2/auth`;
const ZOHO_TOKEN_URL = `${ZOHO_ACCOUNTS_BASE}/oauth/v2/token`;
const ZOHO_USERINFO_URL = `${ZOHO_ACCOUNTS_BASE}/oauth/v2/userinfo`;
const ZOHO_FALLBACK_AVATAR_URL = `${ZOHO_ACCOUNTS_BASE}/oauth/user/photo`;

const ZOHO_CLIENT_ID = process.env.ZOHO_CLIENT_ID || "";
const ZOHO_CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET || "";
const ZOHO_REDIRECT_URI = process.env.ZOHO_REDIRECT_URI || "";
// People scopes let an admin's login list the whole Zoho org (Members → Add Member); the server keeps that
// admin's refresh token (admin_tokens table) so no token has to be put in .env.
const ZOHO_SCOPE = (() => {
    let scope = process.env.ZOHO_SCOPE || "openid,email,profile,phone";
    // People = your own record + photo; Cliq = the org-wide user directory visible to every member.
    for (const s of ["ZOHOPEOPLE.forms.READ", "ZOHOPEOPLE.employee.ALL", "ZohoCliq.Users.READ"]) {
        if (!scope.toLowerCase().includes(s.toLowerCase())) scope += "," + s;
    }
    return scope;
})();

// Returns the redirect URI to use:
// - For localhost: use the supplied origin + "/" (matches Zoho registered localhost URI)
// - For allowlisted production origins: always return ZOHO_REDIRECT_URI (exact registered path)
// - Fallback: ZOHO_REDIRECT_URI
function resolveRedirectUri(redirectOrigin) {
    // Only add trailing slash if the URI has no path (i.e. it is just an origin like http://localhost:3000)
    const normalise = (uri) => {
        if (!uri) return uri;
        try {
            const u = new URL(uri);
            // If path is "/" or empty, ensure trailing slash; otherwise keep path exactly as-is
            if (u.pathname === "/" || u.pathname === "") return uri.replace(/\/?$/, "/");
            return uri; // has a real path — do NOT add trailing slash
        } catch (_) { return uri; }
    };
    if (!redirectOrigin) return normalise(ZOHO_REDIRECT_URI);
    try {
        const parsed = new URL(redirectOrigin);
        const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
        if (isLocal) {
            // Local dev: use the supplied origin with trailing slash
            return normalise(redirectOrigin);
        }
        // Production allowlisted origin: use the full registered ZOHO_REDIRECT_URI exactly
        const originOnly = parsed.origin;
        if (ALLOWED_ORIGINS.includes(redirectOrigin) || ALLOWED_ORIGINS.includes(originOnly)) {
            return normalise(ZOHO_REDIRECT_URI);
        }
    } catch (_) { /* invalid URL — fall through */ }
    return normalise(ZOHO_REDIRECT_URI);
}

const AUTH_ENFORCE = String(process.env.AUTH_ENFORCE || "false").toLowerCase() === "true";
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 24 * 60 * 60 * 1000);
const AVATAR_MAX_BYTES = Number(process.env.AVATAR_MAX_BYTES || 2 * 1024 * 1024);
// Derive allowed avatar host from ZOHO_ACCOUNTS_BASE so localzoho.com works too.
const ALLOWED_AVATAR_HOST_REGEX = (() => {
    try {
        const host   = new URL(ZOHO_ACCOUNTS_BASE).hostname;
        const domain = host.replace(/^accounts\./, "");
        const esc    = domain.replace(/\./g, "\\.");
        return new RegExp(`(^|\\.)${esc}$`, "i");
    } catch (_) { return /(^|\.)zoho\.in$/i; }
})();

function decodeJwtPayload(token) {
    if (!token || token.split(".").length < 2) return null;
    try {
        const payload = token.split(".")[1];
        const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
        const json = Buffer.from(normalized, "base64").toString("utf8");
        return JSON.parse(json);
    } catch (error) {
        console.warn("id_token decode failed:", error.message);
        return null;
    }
}

// Sessions are stateless HMAC-signed tokens so they survive serverless cold
// starts and work across instances (an in-memory Map loses them on refresh).
const SESSION_SECRET = process.env.SESSION_SECRET || ZOHO_CLIENT_SECRET || "";
const avatarCache = new Map(); // best-effort only; avatar is too large for a header token

function b64url(buf) {
    return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signSessionBody(body) {
    return b64url(crypto.createHmac("sha256", SESSION_SECRET).update(body).digest());
}

function createSession(payload) {
    const user = payload.user || {};
    const pz = payload.zohoProfile || {};
    const data = {
        user: {
            id: user.id || null,
            email: user.email || null,
            name: user.name || null,
            picture: user.picture || null,
            avatar: null,
            avatarHash: user.avatarHash || null
        },
        zohoProfile: { sub: pz.sub || null, email: pz.email || null, name: pz.name || null },
        createdAt: Date.now()
    };
    const body = b64url(JSON.stringify(data));
    const sessionId = body + "." + signSessionBody(body);
    if (user.avatar) {
        avatarCache.set(sessionId, user.avatar);
        if (avatarCache.size > 200) avatarCache.delete(avatarCache.keys().next().value);
    }
    return sessionId;
}

function getSession(req) {
    const headerSessionId = req.headers["x-session-id"];
    const querySessionId = req.query && typeof req.query.session_id === "string"
        ? req.query.session_id
        : "";
    const sessionId = headerSessionId || querySessionId;
    if (!sessionId || typeof sessionId !== "string" || !SESSION_SECRET) return null;

    const dot = sessionId.indexOf(".");
    if (dot < 1) return null;
    const body = sessionId.slice(0, dot);
    const sig = Buffer.from(sessionId.slice(dot + 1));
    const expected = Buffer.from(signSessionBody(body));
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;

    let session;
    try { session = JSON.parse(Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); }
    catch (_) { return null; }
    if (!session || Date.now() - session.createdAt > SESSION_TTL_MS) return null;

    const cached = avatarCache.get(sessionId);
    if (cached) session.user.avatar = cached;
    return { sessionId, session };
}

function requireSession(req, res, next) {
    const current = getSession(req);
    if (!current) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized. Missing or invalid session."
        });
    }
    req.auth = current;
    next();
}

async function fetchJson(url, options) {
    const response = await fetch(url, options);
    const text = await response.text();
    let json;
    try {
        json = text ? JSON.parse(text) : {};
    } catch {
        json = { raw: text };
    }
    return { response, json, text };
}

async function fetchAvatarDataUri(accessToken, primaryUrl) {
    const candidates = [];
    if (primaryUrl) candidates.push(primaryUrl);
    candidates.push(ZOHO_FALLBACK_AVATAR_URL);

    for (const url of candidates) {
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== "https:" || !ALLOWED_AVATAR_HOST_REGEX.test(parsed.hostname)) {
                continue;
            }

            const resp = await fetch(parsed.toString(), {
                headers: { Authorization: `Bearer ${accessToken}` }
            });

            if (!resp.ok) continue;

            const contentType = (resp.headers.get("content-type") || "").toLowerCase();
            if (!contentType.startsWith("image/")) continue;

            const buffer = Buffer.from(await resp.arrayBuffer());
            if (!buffer.length || buffer.length > AVATAR_MAX_BYTES) continue;

            return {
                dataUri: `data:${contentType};base64,${buffer.toString("base64")}`,
                hash: crypto.createHash("sha256").update(buffer).digest("hex"),
                contentType,
                byteLength: buffer.length
            };
        } catch (error) {
            console.warn("Avatar fetch failed:", error.message);
        }
    }

    return null;
}

function isProtectedPath(pathname) {
    return pathname === "/save-sprite"
        || pathname.startsWith("/check-sprite/")
        || pathname.startsWith("/find-sprite/")
        || pathname === "/list-sprites"
        || pathname.startsWith("/get-sprite/")
        || pathname.startsWith("/sprite/")
        || pathname.startsWith("/delete-sprite/")
        || pathname === "/svgwebfont";
}

app.use((req, res, next) => {
    if (!AUTH_ENFORCE) return next();
    if (!isProtectedPath(req.path)) return next();
    return requireSession(req, res, next);
});

// ===================================
// AUTH: Build Zoho Login URL
// ===================================
app.get("/api/auth/zoho/url", (req, res) => {
    const hasRedirectOrigin = !!req.query.redirect_origin;
    if (!ZOHO_CLIENT_ID || (!ZOHO_REDIRECT_URI && !hasRedirectOrigin)) {
        return res.status(500).json({
            success: false,
            message: "Missing ZOHO_CLIENT_ID or ZOHO_REDIRECT_URI"
        });
    }

    const authUrl = new URL(ZOHO_AUTH_URL);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", ZOHO_CLIENT_ID);
    authUrl.searchParams.set("scope", ZOHO_SCOPE);
    authUrl.searchParams.set("redirect_uri", resolveRedirectUri(req.query.redirect_origin));
    authUrl.searchParams.set("access_type", "offline");
    // Zoho returns a refresh token only on the first consent unless asked again; the org user list needs it.
    authUrl.searchParams.set("prompt", "consent");

    res.status(200).json({ success: true, url: authUrl.toString() });
});

// ===================================
// AUTH: Exchange code and create session
// ===================================
app.post("/api/auth/zoho/callback", async (req, res) => {
    try {
        const { code, redirect_origin } = req.body || {};
        if (!code) {
            return res.status(400).json({ success: false, message: "Missing authorization code" });
        }

        if (!ZOHO_CLIENT_ID || !ZOHO_CLIENT_SECRET) {
            return res.status(500).json({
                success: false,
                message: "Missing Zoho OAuth configuration"
            });
        }

        const form = new URLSearchParams({
            grant_type: "authorization_code",
            client_id: ZOHO_CLIENT_ID,
            client_secret: ZOHO_CLIENT_SECRET,
            redirect_uri: resolveRedirectUri(redirect_origin),
            code
        });

        const tokenData = await fetchJson(ZOHO_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: form
        });

        if (!tokenData.response.ok || !tokenData.json.access_token) {
            return res.status(400).json({
                success: false,
                message: "Token exchange failed",
                details: tokenData.json
            });
        }

        const accessToken = tokenData.json.access_token;
        const idTokenPayload = decodeJwtPayload(tokenData.json.id_token);

        const userInfoData = await fetchJson(ZOHO_USERINFO_URL, {
            method: "GET",
            headers: { Authorization: `Bearer ${accessToken}` }
        });

        const userInfo = userInfoData.response.ok ? userInfoData.json : {};

        const mergedProfile = {
            ...idTokenPayload,
            ...userInfo
        };

        const userId = mergedProfile.sub || mergedProfile.user_id || mergedProfile.email;
        const avatarCandidate = mergedProfile.picture || mergedProfile.profile_picture;
        const avatar = await fetchAvatarDataUri(accessToken, avatarCandidate);

        const user = {
            id: userId || null,
            email: mergedProfile.email || null,
            name: mergedProfile.name || mergedProfile.given_name || mergedProfile.email || "Zoho User",
            picture: avatarCandidate || null,
            avatar: avatar ? avatar.dataUri : null,
            avatarHash: avatar ? avatar.hash : null
        };

        const sessionId = createSession({
            user,
            zohoProfile: mergedProfile,
            accessToken,
            refreshToken: tokenData.json.refresh_token || null
        });

        // Admin Activity Log: one "login" event per successful sign-in (never blocks the sign-in).
        await require("./lib/activity-log").record(req, "login", user);

        // Persist user profile on first login; deduplicate by userEmail
        let userDataStatus = "not_attempted";
        try {
            const ca    = catalyst.initialize(req);
            const zcql  = ca.zcql();
            const safe  = (user.email || "").replace(/'/g, "''");
            const rows  = await zcql.executeZCQLQuery(
                `SELECT ROWID FROM user_data WHERE userEmail = '${safe}'`
            );
            if (rows && rows.length) {
                userDataStatus = `exists (ROWID ${rows[0].user_data && rows[0].user_data.ROWID})`;
            } else {
                const inserted = await ca.datastore().table(49699000000329011).insertRow({
                    userName:   user.name                            || "",
                    userEmail:  user.email                           || "",
                    userAvatar: user.picture                         || "",
                    userid:     String(mergedProfile.sub || user.id || "")
                });
                userDataStatus = `inserted (ROWID ${inserted && inserted.ROWID})`;
            }
        } catch (dsErr) {
            userDataStatus = `error: ${dsErr.message}`;
            console.error("[user_data] error:", dsErr.message);
        }
        console.log("[user_data] status:", userDataStatus);

        // Admins only: keep the refresh token server-side (never sent to the browser) for the org user list.
        if (tokenData.json.refresh_token && user.email) {
            try {
                if ((await require("./lib/roles").getRole(req, user.email)) === "admin") {
                    const db = require("./lib/store").forRequest(req);
                    const rows = await db.all("admin_tokens");
                    const hit = rows.find((r) => String(r.userEmail).toLowerCase() === user.email.toLowerCase());
                    const fields = { userEmail: user.email, refreshToken: tokenData.json.refresh_token };
                    if (hit) await db.update("admin_tokens", hit.ROWID, fields); else await db.insert("admin_tokens", fields);
                }
            } catch (tokErr) { console.error("[admin_tokens] error:", tokErr.message); }
        }

        res.status(200).json({
            success: true,
            sessionId,
            user,
            zohoProfile:    mergedProfile,
            userDataStatus  // visible in browser dev tools Network tab
        });
    } catch (error) {
        console.error("ZOHO CALLBACK ERROR:", error);
        res.status(500).json({ success: false, message: error.message || "OAuth callback failed" });
    }
});

// ===================================
// AUTH: Validate session
// ===================================
app.get("/api/auth/session", (req, res) => {
    const current = getSession(req);
    if (!current) {
        return res.status(401).json({ success: false, message: "Invalid session" });
    }

    res.status(200).json({
        success: true,
        sessionId: current.sessionId,
        user: current.session.user,
        zohoProfile: current.session.zohoProfile
    });
});

// ===================================
// AUTH: Logout
// ===================================
app.post("/api/auth/logout", async (req, res) => {
    const sessionId = req.headers["x-session-id"];
    // Admin Activity Log: count the sign-out of a valid session (expired sessions just end, nothing to record).
    const current = getSession(req);
    if (current) await require("./lib/activity-log").record(req, "logout", current.session.user);
    if (sessionId && typeof sessionId === "string") {
        avatarCache.delete(sessionId);
    }
    res.status(200).json({ success: true, message: "Logged out" });
});

// ===================================
// Optional avatar proxy (allowlisted)
// ===================================
app.get("/api/avatar/proxy", async (req, res) => {
    try {
        const encoded = req.query.url;
        if (!encoded || typeof encoded !== "string") {
            return res.status(400).json({ success: false, message: "Missing url query param" });
        }

        const targetUrl = Buffer.from(encoded, "base64").toString("utf8");
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== "https:" || !ALLOWED_AVATAR_HOST_REGEX.test(parsed.hostname)) {
            return res.status(400).json({ success: false, message: "Avatar URL not allowed" });
        }

        const response = await fetch(parsed.toString());
        if (!response.ok) {
            return res.status(400).json({ success: false, message: "Failed to fetch avatar" });
        }

        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        if (!contentType.startsWith("image/")) {
            return res.status(400).json({ success: false, message: "Invalid avatar content type" });
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > AVATAR_MAX_BYTES) {
            return res.status(400).json({ success: false, message: "Avatar too large" });
        }

        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "public, max-age=300");
        res.status(200).send(buffer);
    } catch (error) {
        console.error("AVATAR PROXY ERROR:", error);
        res.status(500).json({ success: false, message: "Avatar proxy failed" });
    }
});

// ===================================
// DEBUG: full DataStore + header diagnostic (remove after confirming working)
// ===================================
app.get("/api/test-userdata", async (req, res) => {
    const catalystHeaders = ["x-zc-projectid","x-zc-project-key","x-zc-admin-cred-token",
                             "x-zc-admin-cred-type","x-zc-environment"].reduce((acc, k) => {
        acc[k] = req.headers[k] ? "present" : "MISSING";
        return acc;
    }, {});
    try {
        const ca      = catalyst.initialize(req);
        const zcql    = ca.zcql();
        const rows    = await zcql.executeZCQLQuery("SELECT ROWID FROM user_data");
        const inserted = await ca.datastore().table(49699000000329011).insertRow({
            userName: "test", userEmail: "test@test.com", userAvatar: "", userid: "test-sub"
        });
        res.json({ success: true, catalystInit: "ok", catalystHeaders,
                   existingCount: rows && rows.length, insertedROWID: inserted && inserted.ROWID });
    } catch (err) {
        res.json({ success: false, catalystHeaders, error: err.message });
    }
});

// ===================================
// HEALTH CHECK
// ===================================
app.all("/", (req, res) => {
    res.status(200).send("SVG Sprite Service is Live. Endpoints: POST /save-sprite, GET /sprite/:name, GET /find-sprite/:name, GET /get-sprite/:fileId, GET /list-sprites, DELETE /delete-sprite/:name");
});

// ===================================
// LIST FOLDERS (used by icon-library.js in local/non-hosted mode)
// Returns saved sprites as a flat folder list compatible with the frontend.
// ===================================
app.get("/api/list-folders", async (req, res) => {
    // No Catalyst runtime — return empty so the frontend falls back to localStorage
    if (!isCatalystRuntime(req)) {
        return res.status(200).json({ success: true, folders: [], _note: "local fallback — no Catalyst credentials" });
    }
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const result = await zcql.executeZCQLQuery(
            `SELECT sprite_name, file_id, file_name, CREATEDTIME FROM ${TABLE_NAME} ORDER BY CREATEDTIME DESC`
        );
        // Group sprites as if each is a folder containing one SVG file
        const folders = (result || []).map(row => {
            const record = row[TABLE_NAME];
            const spriteName = record.sprite_name || "";
            const fileName   = record.file_name   || (spriteName + ".svg");
            return {
                name:  spriteName,
                kind:  "icon",
                files: [{ name: fileName, size: 0, fileId: record.file_id }]
            };
        });
        res.status(200).json({ success: true, folders });
    } catch (error) {
        console.error("[api/list-folders] ERROR:", error.message);
        res.status(200).json({ success: true, folders: [], _error: error.message });
    }
});

// ===================================
// SAVE FOLDER / ICON (used by icon-library.js in local non-hosted mode)
// In local dev this gracefully returns a Catalyst-style error so the frontend
// falls back to localStorage. In production the route is never called because
// the hosted path (CATALYST_API_BASE save-sprite) is used instead.
// ===================================
app.post("/api/save-folder", (req, res) => {
    res.status(200).json({
        status: "failure",
        data: { error_code: "FUNCTION_UNAVAILABLE", message: "save-folder is not available in local dev — icon saved to localStorage" }
    });
});

// ── Sprite index helpers (mirrors webfont local pattern) ─────────────────────
const LOCAL_SP_DIR   = path.join(os.tmpdir(), "svgforge-sp");
const LOCAL_SP_INDEX = path.join(LOCAL_SP_DIR, "_index.json");
function localSpRead()  { try { return JSON.parse(fs.readFileSync(LOCAL_SP_INDEX, "utf8")); } catch (_) { return { entries: [] }; } }
function localFileSize(dir, name) { try { return fs.statSync(path.join(dir, name)).size; } catch (_) { return 0; } }
function localSpWrite(idx) { fs.mkdirSync(LOCAL_SP_DIR, { recursive: true }); fs.writeFileSync(LOCAL_SP_INDEX, JSON.stringify(idx, null, 2)); }

// ── Saved sprite ownership ───────────────────────────────────────────────────
// Every saved sprite belongs to the signed-in user who saved it (owner = { email, name }) and is stored under
// savedsprites/<user>/<entryId>/ in Stratus. A user sees their own folders plus the ones other users shared to
// everyone (shared: true); admins see every user's folders. Entries saved before ownership existed have no owner
// and stay visible to everyone. Without a session (local dev with no SESSION_SECRET) saves have no owner.
const SP_INDEX_KEY = "savedsprites/_index.json";
function spOwnerOf(req) {
    const s = getSession(req);
    const u = s && s.session && s.session.user;
    if (!u || !u.email) return null;
    return { email: String(u.email).trim().toLowerCase(), name: String(u.name || u.email).trim() };
}
const spSlug = (email) => String(email || "").split("@")[0].toLowerCase().replace(/[^a-z0-9._-]+/g, "_").slice(0, 40) || "user";
async function spViewer(req) {
    const owner = spOwnerOf(req);
    let role = "user";
    if (owner) {
        try { role = await require("./lib/roles").getRole(req, owner.email); }
        catch (e) { console.warn("[saved-sprites] role lookup failed:", e.message); }
    }
    return { email: owner ? owner.email : "", name: owner ? owner.name : "", role };
}
const spEntryOwner = (e) => (e && e.owner && e.owner.email ? String(e.owner.email).toLowerCase() : "");
const spIsMine = (e, viewer) => !!viewer.email && spEntryOwner(e) === viewer.email;
// sharedWith: the users (lower-case emails) a folder is shared with when it is not shared with everyone.
const spSharedWith = (e) => (Array.isArray(e && e.sharedWith) ? e.sharedWith : []);
const spSharedWithMe = (e, viewer) => !!viewer.email && spSharedWith(e).includes(viewer.email);
function spCanSee(e, viewer) {
    if (viewer.role === "admin") return true;
    return !spEntryOwner(e) || e.shared === true || spIsMine(e, viewer) || spSharedWithMe(e, viewer);
}
// Sharing from a request body: { shared: true } = all users; { sharedWith: [emails] } = those users; neither = private.
// Returns null when the body says nothing about sharing (the caller keeps what the folder had).
function spSharingOf(body, owner) {
    body = body || {};
    const all = body.shared === true || String(body.shared) === "true";
    if (all) return { shared: true, sharedWith: [] };
    if (Array.isArray(body.sharedWith)) {
        const self = owner ? owner.email : "";
        const list = [...new Set(body.sharedWith.map((x) => String(x || "").trim().toLowerCase())
            .filter((x) => /^[^\s@]+@[^\s@]+$/.test(x) && x !== self))].slice(0, 200);
        return { shared: false, sharedWith: list };
    }
    if (body.shared === false || String(body.shared) === "false") return { shared: false, sharedWith: [] };
    return null;
}
// Delete / share: the owner or an admin only. Entries saved before ownership existed (no owner) are admin only.
function spCanManage(e, viewer) {
    if (viewer.role === "admin") return true;
    return spIsMine(e, viewer);
}
function spPublic(e, viewer, extra) {
    return Object.assign({
        id:         e.id,
        spriteName: e.spriteName,
        savedAt:    e.savedAt || null,
        folderKey:  e.folderKey,
        hasCss:     !!e.hasCss,
        svgBytes:   e.svgBytes || 0,   // 0 for entries saved before sizes were recorded (the client measures them)
        cssBytes:   e.cssBytes || 0,
        owner:      e.owner ? { email: e.owner.email || "", name: e.owner.name || e.owner.email || "" } : null,
        shared:     e.shared === true,
        // The list is shown to the owner and admins; everyone else only learns it was shared with them.
        sharedWith: spCanManage(e, viewer) ? spSharedWith(e) : [],
        sharedWithMe: spSharedWithMe(e, viewer),
        isMine:     spIsMine(e, viewer),
        canManage:  spCanManage(e, viewer)
    }, extra || {});
}
async function spReadIndex(req) {
    try { return JSON.parse((await stratusGet(req, SP_INDEX_KEY)).toString("utf8")); }
    catch (_) { return { entries: [] }; }
}
async function spWriteIndex(req, index) {
    await stratusPut(req, SP_INDEX_KEY, Buffer.from(JSON.stringify(index, null, 2), "utf8"), "application/json");
}

// ===================================
// MASTER UI LIBRARY — CRM_UI_LIBRARY icon files read DIRECTLY from the repository
// (2 sprites + 2 LESS), cached in memory only — nothing is stored in Stratus.
// Visible to every signed-in user; saves are committed + pushed to REPO_BRANCH.
// Config: REPO_* / MASTER_LIBRARY_* env vars (see .env.example).
// Routes: /api/master-library/{config,sync,file,save,test-connection}
// ===================================
const { createMasterLibraryRouter } = require("./routes/master-library");
const mockLibraryRouter = createMasterLibraryRouter({
    getSession,
    requireSession
});
app.use("/api/master-library", mockLibraryRouter);

// Second repository: the Library page's icon repo (Iconassest / Sprite), configured with
// ICON_REPO_* variables. Same routes as above under /api/icon-library. The Saved Sprites /
// Update Sprite flow keeps using /api/master-library (CRM_UI_LIBRARY) unchanged.
const iconLibraryRouter = createMasterLibraryRouter({
    getSession,
    requireSession,
    cfg: require("./lib/repo-config").loadIconRepo(),
    tag: "icon-library",
    tokenVar: "ICON_REPO_TOKEN"
});
app.use("/api/icon-library", iconLibraryRouter);

// Master branch of CRM_UI_LIBRARY (MASTER_REPO_BRANCH, default master): read by every
// signed-in user for the Library compare; commits (approved master requests) are admin only.
const masterBranchRouter = createMasterLibraryRouter({
    getSession,
    requireSession,
    cfg: require("./lib/repo-config").loadMasterRepo(),
    tag: "master-branch",
    tokenVar: "MASTER_REPO_TOKEN / REPO_TOKEN",
    saveGuard: require("./lib/roles").requireRole(["admin"])
});
app.use("/api/master-branch", masterBranchRouter);

// Icon verification workflow: members/roles, requests, icon status (Catalyst Data Store tables:
// members, icon_status, icon_requests, request_events — local JSON file in dev).
const { createWorkflowRouter } = require("./routes/workflow");
// repos: the server-side push of an approved request (the Cliq bot's Push button) reads + commits through these.
app.use("/api", createWorkflowRouter({
    requireSession,
    repos: { mock: mockLibraryRouter.repo, master: masterBranchRouter.repo, ui: iconLibraryRouter.repo }
}));

// "Report a bug": any signed-in user sends an issue (+ optional screenshot); the Cliq bot forwards it to the people
// an admin chose. The screenshot is kept in Stratus (local disk on a local run).
const LOCAL_BUG_DIR = path.join(os.tmpdir(), "svgforge-bugs");
const { createBugRouter } = require("./routes/bug-report");
app.use("/api", createBugRouter({
    requireSession,
    files: {
        async put(req, key, buf, ct) {
            if (shouldUseStratus(req)) return stratusPut(req, key, buf, ct);
            const f = path.join(LOCAL_BUG_DIR, path.basename(key));
            fs.mkdirSync(LOCAL_BUG_DIR, { recursive: true });
            fs.writeFileSync(f, buf);
        },
        async get(req, key) {
            if (shouldUseStratus(req)) return stratusGet(req, key);
            const f = path.join(LOCAL_BUG_DIR, path.basename(key));
            return fs.existsSync(f) ? fs.readFileSync(f) : null;
        }
    }
}));

// Skill package: the Claude skill zip signed-in users download (+ the install prompt); admins upload / replace it.
// One zip, kept in Stratus (local disk on a local run).
const LOCAL_SKILL_DIR = path.join(os.tmpdir(), "svgforge-skill");
const { createSkillPackRouter } = require("./routes/skill-pack");
app.use("/api", createSkillPackRouter({
    requireSession,
    files: {
        async put(req, key, buf, ct) {
            if (shouldUseStratus(req)) return stratusPut(req, key, buf, ct);
            fs.mkdirSync(LOCAL_SKILL_DIR, { recursive: true });
            fs.writeFileSync(path.join(LOCAL_SKILL_DIR, path.basename(key)), buf);
        },
        async get(req, key) {
            if (shouldUseStratus(req)) return stratusGet(req, key);
            const f = path.join(LOCAL_SKILL_DIR, path.basename(key));
            return fs.existsSync(f) ? fs.readFileSync(f) : null;
        }
    }
}));

// ===================================
// SAVE SPRITE (new endpoint — local disk + Stratus, no Catalyst DataStore needed)
// POST /api/save-sprite
// Body: { spriteName, svgContent, cssContent }
// ===================================
app.post("/api/save-sprite", async (req, res) => {
    try {
        const { spriteName, svgContent, cssContent } = req.body || {};
        if (!spriteName || !svgContent) {
            return res.status(400).json({ success: false, message: "Missing spriteName or svgContent" });
        }
        const unsafeSprite = svgSanitize.checkSprite(String(svgContent));
        if (unsafeSprite.length) {
            await svgRefused(req, unsafeSprite, "saving a sprite");
            return res.status(400).json({ success: false, message: svgSanitize.refusal(unsafeSprite, "this sprite").message, rejected: unsafeSprite });
        }

        const safeName = String(spriteName).replace(/[^a-zA-Z0-9-_]/g, "_").slice(0, 64);
        const now      = new Date();
        const pad      = n => String(n).padStart(2, "0");
        const datePart = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;
        const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const owner    = spOwnerOf(req);
        // Unique per save: two users saving the same name in the same second must not share an id
        // (the id is the delete / share handle and the storage folder name).
        const entryId  = `${datePart}_${timePart}_${safeName}_${crypto.randomBytes(3).toString("hex")}`;
        const savedAt  = now.toISOString();

        const ownerKey  = owner ? owner.email : "";
        // Replace mode is per user: only this user's folder with the same name is replaced.
        const sameMine  = (e) => e.spriteName === safeName && spEntryOwner(e) === ownerKey;
        // Sharing from the body wins; otherwise a replaced folder keeps its sharing.
        const sharing   = spSharingOf(req.body, owner);
        const sharedOf  = (prev) => sharing || { shared: !!(prev && prev.shared === true), sharedWith: spSharedWith(prev) };
        const entryOf   = (prev, loc) => Object.assign({ id: entryId, spriteName: safeName, savedAt, hasCss: !!cssContent,
            svgBytes: Buffer.byteLength(svgContent, "utf8"), cssBytes: cssContent ? Buffer.byteLength(cssContent, "utf8") : 0,
            owner: owner || null }, sharedOf(prev), loc);

        const inStratus = shouldUseStratus(req);

        if (inStratus) {
            const folderKey = `savedsprites/${owner ? spSlug(owner.email) + "/" : ""}${entryId}`;
            await stratusPut(req, `${folderKey}/${safeName}.svg`, Buffer.from(svgContent, "utf8"), "image/svg+xml");
            if (cssContent) {
                await stratusPut(req, `${folderKey}/${safeName}.css`, Buffer.from(cssContent, "utf8"), "text/css");
            }
            // Update index
            const index = await spReadIndex(req);
            const prev  = (index.entries || []).find(sameMine) || null;
            if (prev && prev.folderKey && prev.folderKey !== folderKey) {
                await Promise.all([
                    stratusDelete(req, `${prev.folderKey}/${prev.spriteName}.svg`),
                    prev.hasCss ? stratusDelete(req, `${prev.folderKey}/${prev.spriteName}.css`) : Promise.resolve()
                ]);
            }
            index.entries = (index.entries || []).filter(e => !sameMine(e));
            const entry = entryOf(prev, { folderKey });
            index.entries.unshift(entry);
            await spWriteIndex(req, index);
            console.log(`[save-sprite] Saved to Stratus: ${folderKey}${owner ? ` by ${owner.email}` : ""}${entry.shared ? " (shared)" : ""}`);
            return res.json({ success: true, id: entryId, spriteName: safeName, savedAt, owner: entry.owner, shared: entry.shared, sharedWith: entry.sharedWith, message: "Sprite saved to Stratus" });
        }

        // ── Local disk fallback ───────────────────────────────────────────────
        const localDir = path.join(LOCAL_SP_DIR, owner ? spSlug(owner.email) : "", entryId);
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, `${safeName}.svg`), svgContent, "utf8");
        if (cssContent) fs.writeFileSync(path.join(localDir, `${safeName}.css`), cssContent, "utf8");

        const idx  = localSpRead();
        const prev = idx.entries.find(sameMine) || null;
        if (prev && prev.localDir && prev.localDir !== localDir) { try { fs.rmSync(prev.localDir, { recursive: true, force: true }); } catch (_) {} }
        idx.entries = idx.entries.filter(e => !sameMine(e));
        const entry = entryOf(prev, { localDir });
        idx.entries.unshift(entry);
        localSpWrite(idx);

        console.log(`[save-sprite] Saved locally: ${localDir}`);
        return res.json({ success: true, id: entryId, spriteName: safeName, savedAt, owner: entry.owner, shared: entry.shared, sharedWith: entry.sharedWith, message: "Sprite saved locally" });

    } catch (err) {
        console.error("[save-sprite]", err);
        return res.status(500).json({ success: false, message: err.message || "Save failed" });
    }
});

// ===================================
// LIST SAVED SPRITES (new endpoint)
// GET /api/list-saved-sprites
// ===================================
app.get("/api/list-saved-sprites", async (req, res) => {
    try {
        const viewer    = await spViewer(req);
        const inStratus = shouldUseStratus(req);
        // Admins get every user's folders (the client groups them per user); ?scope=mine narrows to their own.
        const mineOnly  = String(req.query.scope || "") === "mine";
        const visible   = (entries) => (entries || []).filter(e => spCanSee(e, viewer) && (!mineOnly || spIsMine(e, viewer) || !spEntryOwner(e)));

        if (inStratus) {
            const index   = await spReadIndex(req);
            const sprites = visible(index.entries).map(e => spPublic(e, viewer));
            return res.json({ success: true, sprites, viewer });
        }

        // ── Local disk fallback ───────────────────────────────────────────────
        const idx = localSpRead();
        const sprites = visible(idx.entries).map(e => spPublic(e, viewer, {
            folderKey: `local:${e.id}`,
            svgBytes:  e.svgBytes || localFileSize(e.localDir, `${e.spriteName}.svg`),
            cssBytes:  e.cssBytes || (e.hasCss ? localFileSize(e.localDir, `${e.spriteName}.css`) : 0),
            localDir:  e.localDir
        }));
        return res.json({ success: true, sprites, viewer });

    } catch (err) {
        console.error("[list-saved-sprites]", err);
        return res.status(500).json({ success: false, message: err.message || "List failed" });
    }
});

// ===================================
// SHARE / UNSHARE A SAVED SPRITE (owner or admin)
// POST /api/saved-sprite/:id/share   Body: { shared: true } (all users) | { sharedWith: [emails] } | { shared: false } (private)
// Shared folders are listed for every signed-in user (or the chosen users); private ones only for their owner (and admins).
// ===================================
app.post("/api/saved-sprite/:id/share", async (req, res) => {
    try {
        const entryId = req.params.id;
        const viewer  = await spViewer(req);
        const inStratus = shouldUseStratus(req);

        const index = inStratus ? await spReadIndex(req) : localSpRead();
        const entry = (index.entries || []).find(e => e.id === entryId);
        if (!entry) return res.status(404).json({ success: false, message: "Not found" });
        if (!spCanManage(entry, viewer)) return res.status(403).json({ success: false, message: "Only the owner or an admin can change sharing" });

        // The owner is never in their own list (an admin changing it keeps it that way).
        const sharing = spSharingOf(req.body, entry.owner || null) || { shared: false, sharedWith: [] };
        const anyone  = sharing.shared || sharing.sharedWith.length > 0;
        entry.shared = sharing.shared;
        entry.sharedWith = sharing.sharedWith;
        entry.sharedAt = anyone ? new Date().toISOString() : null;
        entry.sharedBy = anyone ? (viewer.email || null) : null;
        if (inStratus) await spWriteIndex(req, index); else localSpWrite(index);
        console.log(`[saved-sprite/share] ${entryId} shared=${sharing.shared} users=${sharing.sharedWith.length} by ${viewer.email || "anonymous"}`);
        return res.json({ success: true, id: entryId, shared: sharing.shared, sharedWith: sharing.sharedWith });
    } catch (err) {
        console.error("[saved-sprite/share]", err);
        return res.status(500).json({ success: false, message: err.message || "Share failed" });
    }
});

// ===================================
// GET SPRITE SVG CONTENT
// GET /api/get-sprite-file?key=...
// ===================================
app.get("/api/get-sprite-file", async (req, res) => {
    const key = String(req.query.key || "");
    if (!key) return res.status(400).json({ success: false, message: "Missing key" });

    if (key.startsWith("local:")) {
        const rest     = key.slice(6);
        const slash    = rest.indexOf("/");
        const entryId  = rest.slice(0, slash);
        const fname    = rest.slice(slash + 1);
        const idx      = localSpRead();
        const entry    = idx.entries.find(e => e.id === entryId);
        if (!entry) return res.status(404).send("Not found");
        const fpath = path.join(entry.localDir, fname);
        if (!fs.existsSync(fpath)) return res.status(404).send("File not found");
        res.setHeader("Content-Type", fname.endsWith(".css") ? "text/css" : "image/svg+xml");
        return res.sendFile(fpath);
    }

    try {
        const buf  = await stratusGet(req, key);
        const fname = key.split("/").pop() || "file";
        res.setHeader("Content-Type", fname.endsWith(".css") ? "text/css" : "image/svg+xml");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.send(buf);
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
    }
});

// ===================================
// DELETE SAVED SPRITE (new endpoint)
// DELETE /api/delete-saved-sprite/:id
// ===================================
app.delete("/api/delete-saved-sprite/:id", async (req, res) => {
    try {
        const entryId   = req.params.id;
        const inStratus = shouldUseStratus(req);
        const viewer    = await spViewer(req);
        const forbidden = () => res.status(403).json({ success: false, message: "Only the owner or an admin can delete this sprite" });

        if (inStratus) {
            const index = await spReadIndex(req);
            const entry = (index.entries || []).find(e => e.id === entryId);
            if (!entry) return res.status(404).json({ success: false, message: "Not found" });
            if (!spCanManage(entry, viewer)) return forbidden();
            await Promise.all([
                stratusDelete(req, `${entry.folderKey}/${entry.spriteName}.svg`),
                entry.hasCss ? stratusDelete(req, `${entry.folderKey}/${entry.spriteName}.css`) : Promise.resolve()
            ]);
            index.entries = index.entries.filter(e => e.id !== entryId);
            await spWriteIndex(req, index);
            return res.json({ success: true });
        }

        // ── Local disk fallback ───────────────────────────────────────────────
        const idx   = localSpRead();
        const entry = idx.entries.find(e => e.id === entryId);
        if (!entry) return res.status(404).json({ success: false, message: "Not found" });
        if (!spCanManage(entry, viewer)) return forbidden();
        if (entry.localDir) { try { fs.rmSync(entry.localDir, { recursive: true, force: true }); } catch (_) {} }
        idx.entries = idx.entries.filter(e => e.id !== entryId);
        localSpWrite(idx);
        return res.json({ success: true });

    } catch (err) {
        console.error("[delete-saved-sprite]", err);
        return res.status(500).json({ success: false, message: err.message || "Delete failed" });
    }
});

app.delete("/api/delete-file/:folder/:file", (req, res) => {
    res.status(200).json({ success: true, _note: "local dev no-op" });
});

app.delete("/api/delete-folder/:folder", (req, res) => {
    res.status(200).json({ success: true, _note: "local dev no-op" });
});

// ===================================
// CHECK IF SPRITE EXISTS BY NAME
// ===================================
app.get("/check-sprite/:name", async (req, res) => {
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const name = decodeURIComponent(req.params.name).replace(/'/g, "''");

        const result = await zcql.executeZCQLQuery(
            `SELECT sprite_name, file_id, CREATEDTIME FROM ${TABLE_NAME} WHERE sprite_name = '${name}'`
        );

        if (result && result.length > 0) {
            res.status(200).json({ exists: true, sprite: result[0][TABLE_NAME] });
        } else {
            res.status(200).json({ exists: false });
        }
    } catch (error) {
        console.error("CHECK ERROR:", error);
        res.status(500).json({ exists: false, message: error.message });
    }
});

// ===================================
// SAVE SVG SPRITE
// Uploads to File Store + registers name→fileId in Data Store
// Accepts optional `mode` in body: "replace" (default) or "new"
// ===================================
app.post("/save-sprite", async (req, res) => {
    if (!isCatalystRuntime(req)) {
        return res.status(503).json({ success: false, message: "Sprite save requires Catalyst runtime. Use `catalyst serve` or deploy to Catalyst." });
    }
    try {
        const catalystApp = catalyst.initialize(req);
        const folder = catalystApp.filestore().folder(FOLDER_ID);
        const table = catalystApp.datastore().table(TABLE_NAME);
        const zcql = catalystApp.zcql();

        const { spriteName, svgContent, mode } = req.body;

        if (!spriteName || !svgContent) {
            return res.status(400).json({
                success: false,
                message: "Missing spriteName or svgContent"
            });
        }
        const unsafeSprite = svgSanitize.checkSprite(String(svgContent));
        if (unsafeSprite.length) {
            await svgRefused(req, unsafeSprite, "saving a sprite");
            return res.status(400).json({ success: false, message: svgSanitize.refusal(unsafeSprite, "this sprite").message, rejected: unsafeSprite });
        }

        const saveMode = mode || "replace"; // "replace" or "new"

        // Check for existing sprite
        const escapedName = spriteName.replace(/'/g, "''");
        const existing = await zcql.executeZCQLQuery(
            `SELECT ROWID, file_id FROM ${TABLE_NAME} WHERE sprite_name = '${escapedName}'`
        );

        // If mode is "new" and name exists, generate unique name
        let finalName = spriteName;
        if (saveMode === "new" && existing && existing.length > 0) {
            let counter = 1;
            let candidateName = `${spriteName}(${counter})`;
            let candidateEscaped = candidateName.replace(/'/g, "''");
            let check = await zcql.executeZCQLQuery(
                `SELECT ROWID FROM ${TABLE_NAME} WHERE sprite_name = '${candidateEscaped}'`
            );
            while (check && check.length > 0) {
                counter++;
                candidateName = `${spriteName}(${counter})`;
                candidateEscaped = candidateName.replace(/'/g, "''");
                check = await zcql.executeZCQLQuery(
                    `SELECT ROWID FROM ${TABLE_NAME} WHERE sprite_name = '${candidateEscaped}'`
                );
            }
            finalName = candidateName;
            console.log(`Mode=new: renamed "${spriteName}" → "${finalName}"`);
        }

        // Sanitize file name
        const safeName = finalName.replace(/[^a-zA-Z0-9-_()]/g, "_");
        const fileName = safeName.endsWith(".svg") ? safeName : `${safeName}.svg`;
        const filePath = path.join("/tmp", fileName);

        // Write SVG to temp file and upload
        fs.writeFileSync(filePath, svgContent);

        const uploadResult = await folder.uploadFile({
            code: fs.createReadStream(filePath),
            name: fileName
        });

        // Clean up temp file
        fs.unlinkSync(filePath);

        const fileId = String(uploadResult.id || uploadResult.file_id);
        console.log("Upload result — fileId:", fileId, "fileName:", fileName);

        // Check if this finalName already exists in Data Store (for replace mode)
        const finalEscaped = finalName.replace(/'/g, "''");
        const finalExisting = (saveMode === "new")
            ? [] // new mode already has a unique name
            : (existing || []);

        if (finalExisting.length > 0) {
            // Delete the OLD file from File Store to avoid orphans
            const oldFileId = finalExisting[0][TABLE_NAME].file_id;
            if (oldFileId) {
                try {
                    await folder.deleteFile(oldFileId);
                    console.log(`Deleted old file ${oldFileId} from File Store`);
                } catch (delErr) {
                    console.warn(`Could not delete old file ${oldFileId}:`, delErr.message);
                    // Continue anyway — the old file becomes orphaned but save still works
                }
            }

            // Update existing record with new fileId
            const rowId = finalExisting[0][TABLE_NAME].ROWID;
            await table.updateRow({
                ROWID: rowId,
                file_id: fileId,
                file_name: fileName
            });
            console.log(`Updated existing record ROWID=${rowId} for "${finalName}" (old file ${oldFileId} → new file ${fileId})`);
        } else {
            // Insert new record
            await table.insertRow({
                sprite_name: finalName,
                file_id: fileId,
                file_name: fileName
            });
            console.log(`Inserted new record for "${finalName}"`);
        }

        res.status(200).json({
            success: true,
            message: "Sprite saved successfully",
            fileId: fileId,
            fileName: fileName,
            spriteName: finalName
        });

    } catch (error) {
        console.error("SAVE ERROR:", error);
        res.status(500).json({
            success: false,
            message: error.message || "Error saving sprite"
        });
    }
});

// ===================================
// FIND SPRITE BY NAME
// Looks up fileId from Data Store by sprite name
// ===================================
app.get("/find-sprite/:name", async (req, res) => {
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const name = decodeURIComponent(req.params.name);
        const escapedName = name.replace(/'/g, "''");

        console.log("Finding sprite by name:", name);

        const result = await zcql.executeZCQLQuery(
            `SELECT file_id, file_name, sprite_name, CREATEDTIME FROM ${TABLE_NAME} WHERE sprite_name = '${escapedName}'`
        );

        if (result && result.length > 0) {
            const row = result[0][TABLE_NAME];
            res.status(200).json({
                success: true,
                fileId: row.file_id,
                fileName: row.file_name,
                spriteName: row.sprite_name,
                createdAt: row.CREATEDTIME
            });
        } else {
            res.status(404).json({
                success: false,
                message: `Sprite "${name}" not found`
            });
        }

    } catch (error) {
        console.error("FIND ERROR:", error);
        res.status(500).json({
            success: false,
            message: error.message || "Error finding sprite"
        });
    }
});

// ===================================
// LIST ALL SPRITES
// Returns all saved sprite names with their fileIds.
// In standalone local runs (no Catalyst runtime headers) returns an empty list
// gracefully instead of crashing with app/invalid_project_details.
// ===================================
app.get("/list-sprites", async (req, res) => {
    // Standalone local run — no Catalyst credentials present.
    if (!isCatalystRuntime(req)) {
        return res.status(200).json({ success: true, count: 0, sprites: [],
            _note: "Catalyst credentials unavailable — saved sprites require `catalyst serve`" });
    }
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const result = await zcql.executeZCQLQuery(
            `SELECT sprite_name, file_id, file_name, CREATEDTIME FROM ${TABLE_NAME} ORDER BY CREATEDTIME DESC`
        );
        const sprites = (result || []).map(row => ({
            name: row[TABLE_NAME].sprite_name,
            fileId: row[TABLE_NAME].file_id,
            fileName: row[TABLE_NAME].file_name,
            createdAt: row[TABLE_NAME].CREATEDTIME
        }));
        console.log(`Found ${sprites.length} sprites`);
        res.status(200).json({ success: true, count: sprites.length, sprites });
    } catch (error) {
        console.error("LIST ERROR:", error);
        res.status(500).json({ success: false, message: error.message || "Error listing sprites" });
    }
});

// ===================================
// RETRIEVE SVG SPRITE BY FILE ID
// Downloads actual SVG from File Store
// ===================================
app.get("/get-sprite/:fileId", async (req, res) => {
    try {
        const catalystApp = catalyst.initialize(req);
        const folder = catalystApp.filestore().folder(FOLDER_ID);
        const fileId = req.params.fileId;

        console.log("Downloading file by ID:", fileId);

        const fileContent = await folder.downloadFile(fileId);

        res.setHeader("Content-Type", "image/svg+xml");
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Cache-Control", "public, max-age=86400"); // Cache for 24h

        if (Buffer.isBuffer(fileContent)) {
            res.status(200).send(fileContent);
        } else if (fileContent && typeof fileContent.pipe === "function") {
            fileContent.pipe(res);
        } else {
            res.status(200).send(fileContent);
        }

    } catch (error) {
        console.error("RETRIEVE ERROR:", error);
        if (!res.headersSent) {
            res.status(500).json({
                success: false,
                message: error.message || "Error retrieving sprite"
            });
        }
    }
});

// ===================================
// RETRIEVE SVG SPRITE BY NAME (single URL)
// Looks up name in Data Store → downloads from File Store
// This is the URL you share / use as background-image
// Usage: GET /sprite/icon1  or  GET /sprite/icon1.svg
// ===================================
app.get("/sprite/:name", async (req, res) => {
    if (!isCatalystRuntime(req)) {
        return res.status(404).json({ success: false, message: "Sprite endpoint requires Catalyst runtime. Use /api/get-sprite-file for local dev." });
    }
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const folder = catalystApp.filestore().folder(FOLDER_ID);

        let name = decodeURIComponent(req.params.name);
        // Strip .svg extension if provided for lookup
        const lookupName = name.replace(/\.svg$/i, "");
        const escapedName = lookupName.replace(/'/g, "''");

        console.log("Sprite by name:", lookupName);
        console.log("ZCQL query:", `SELECT file_id FROM ${TABLE_NAME} WHERE sprite_name = '${escapedName}'`);

        // Look up fileId from Data Store
        const result = await zcql.executeZCQLQuery(
            `SELECT file_id FROM ${TABLE_NAME} WHERE sprite_name = '${escapedName}'`
        );

        console.log("ZCQL result:", JSON.stringify(result));

        if (!result || result.length === 0) {
            return res.status(404).json({
                success: false,
                message: `Sprite "${lookupName}" not found`
            });
        }

        const fileId = result[0][TABLE_NAME].file_id;
        console.log("Resolved fileId:", fileId, "type:", typeof fileId);

        // Download from File Store — pass as string (same as working /get-sprite endpoint)
        const fileContent = await folder.downloadFile(fileId);

        res.setHeader("Content-Type", "image/svg+xml");
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Cache-Control", "public, max-age=86400");

        if (Buffer.isBuffer(fileContent)) {
            res.status(200).send(fileContent);
        } else if (fileContent && typeof fileContent.pipe === "function") {
            fileContent.pipe(res);
        } else {
            res.status(200).send(fileContent);
        }

    } catch (error) {
        console.error("SPRITE BY NAME ERROR:", error.message, error.stack);
        if (!res.headersSent) {
            res.status(500).json({
                success: false,
                message: error.message || "Error retrieving sprite by name"
            });
        }
    }
});

// ===================================
// DELETE SPRITE BY NAME
// Removes from both File Store and Data Store
// ===================================
app.delete("/delete-sprite/:name", async (req, res) => {
    try {
        const catalystApp = catalyst.initialize(req);
        const zcql = catalystApp.zcql();
        const name = decodeURIComponent(req.params.name);
        const escapedName = name.replace(/'/g, "''");

        console.log("Deleting sprite:", name);

        // Find the record
        const result = await zcql.executeZCQLQuery(
            `SELECT ROWID, file_id FROM ${TABLE_NAME} WHERE sprite_name = '${escapedName}'`
        );

        if (!result || result.length === 0) {
            return res.status(404).json({
                success: false,
                message: `Sprite "${name}" not found`
            });
        }

        const row = result[0][TABLE_NAME];
        const fileId = row.file_id;
        const rowId = row.ROWID;

        // Delete from File Store
        try {
            await catalystApp.filestore().folder(FOLDER_ID).deleteFile(parseInt(fileId));
            console.log("File deleted from File Store:", fileId);
        } catch (e) {
            console.warn("File delete failed (may already be deleted):", e.message);
        }

        // Delete from Data Store
        const table = catalystApp.datastore().table(TABLE_NAME);
        await table.deleteRow(rowId);
        console.log("Record deleted from Data Store:", rowId);

        res.status(200).json({
            success: true,
            message: `Sprite "${name}" deleted successfully`
        });

    } catch (error) {
        console.error("DELETE ERROR:", error);
        res.status(500).json({
            success: false,
            message: error.message || "Error deleting sprite"
        });
    }
});

// ===================================
// WEBFONT: SVG files → WOFF2/WOFF/TTF/EOT/CSS icon font
// ===================================

const WEBFONT_FOLDER_ID = process.env.WEBFONT_FOLDER_ID || "";

const WF_SKIP_ID = /^(stop|path\d|gradient|linear|radial|clip|filter|mask|title|defs|layer|svg|metadata|guide|grid|perspective|base|namedview)/i;

let _wfSvgtofont;
async function _getWfSvgtofont() {
    if (!_wfSvgtofont) { const m = await import("svgtofont"); _wfSvgtofont = m.default; }
    return _wfSvgtofont;
}

function wfSanitizeName(raw, fallback) {
    return String(raw || "").replace(/\.svg$/i, "").replace(/[^a-zA-Z0-9]/g, "-")
        .toLowerCase().replace(/-+/g, "-").replace(/^-+|-+$/g, "") || fallback || "icon";
}

// An icon's name in a web font: the name it was uploaded with — capitals and "_" stay. Only what a CSS class cannot
// hold (spaces, dots, other signs) becomes "-". (The FONT's name goes through wfSanitizeName and stays lower case.)
function wfIconName(raw) {
    return String(raw || "").replace(/\.svg$/i, "").replace(/[^a-zA-Z0-9_-]/g, "-")
        .replace(/-+/g, "-").replace(/^-+|-+$/g, "") || "icon";
}
// Names that differ only in capitals are one icon: "Mail" and "mail" cannot both be in a font.
const wfNameKey = (name) => String(name || "").toLowerCase();

const { evenOddToNonZero: wfEvenOddToNonZero } = require("./lib/font-winding");

function wfPrepSvg(svgText) {
    // Strip XML declaration — cheerio/svgtofont's css-what parser treats the
    // whole file content as a CSS selector when an <?xml …?> prolog is present.
    const cleaned = svgText.replace(/^<\?xml[^?]*\?>\s*/i, "");
    try {
        const $d = cheerio.load(cleaned, { xmlMode: true });
        const $svg = $d("svg");
        if (!$svg.length) return svgText;
        if (!$svg.attr("viewBox")) {
            const w = parseFloat($svg.attr("width")) || 24;
            const h = parseFloat($svg.attr("height")) || 24;
            $svg.attr("viewBox", `0 0 ${w} ${h}`);
        }
        $svg.removeAttr("width").removeAttr("height");
        if (($svg.attr("fill") || "").toLowerCase() === "none") $svg.removeAttr("fill");
        $svg.removeAttr("stroke");
        // A font glyph is only outlines: it cannot clip or mask. The font builder draws EVERY shape it finds, so the
        // frame design tools export (<clipPath><rect width="16" height="16"/></clipPath>) became a solid square
        // covering the icon. Clip and mask definitions are dropped, with the attributes that point at them.
        $d("clipPath, mask").remove();
        $d("[clip-path]").removeAttr("clip-path");
        $d("[mask]").removeAttr("mask");
        $d("defs").each((_, el) => { if (!$d(el).children().length) $d(el).remove(); });
        // A font knows only the non-zero fill rule: holes of fill-rule="evenodd" paths were filled in. Those paths
        // are redrawn with their holes running the opposite way, which looks the same in a font.
        $d("path[d]").each((_, el) => {
            const $p = $d(el);
            const rule = $p.attr("fill-rule") || (/fill-rule\s*:\s*([a-z]+)/i.exec($p.attr("style") || "") || [])[1]
                || $p.closest("[fill-rule]").attr("fill-rule") || "";
            if (String(rule).toLowerCase() !== "evenodd") return;
            $p.attr("d", wfEvenOddToNonZero($p.attr("d")));
            $p.attr("fill-rule", "nonzero");
            if ($p.attr("style")) $p.attr("style", $p.attr("style").replace(/fill-rule\s*:\s*[a-z]+\s*;?/i, ""));
        });
        return $d.html();
    } catch (_) { return svgText; }
}

async function wfReadBuf(p) {
    try { return await fsAsync.readFile(p); } catch (_) { return null; }
}

function wfParseGlyphs(css, fontName) {
    const glyphs = [];
    const re = new RegExp(`\\.${fontName}-([\\w-]+):before\\s*\\{[^}]*content:\\s*["']\\\\([0-9a-fA-F]+)["']`, "gi");
    let m;
    while ((m = re.exec(css)) !== null) glyphs.push({ name: m[1], cp: m[2].toLowerCase() });
    return glyphs;
}

async function wfUploadFont(folder, fileName, buffer) {
    const tmp = `/tmp/${uuidv4()}-${fileName}`;
    await fsAsync.writeFile(tmp, buffer);
    try {
        const result = await folder.uploadFile({ code: fs.createReadStream(tmp), name: fileName });
        return String(result.id || result.file_id);
    } finally {
        await fsAsync.unlink(tmp).catch(() => {});
    }
}

const WF_MAX_FILES = 2000;
// multer drops the files of a refused upload one inside the other; with thousands of files that overflowed the call
// stack and stopped the whole server. Here each file is dropped on its own turn.
const wfMemory = multer.memoryStorage();
wfMemory._removeFile = (req, file, cb) => { delete file.buffer; setImmediate(cb, null); };
const wfUpload = multer({
    storage: wfMemory,
    // icons arrive as SVG files, or all together in one text field ("icons") — a large set is far over 500 files
    limits: { fileSize: 10 * 1024 * 1024, files: WF_MAX_FILES, fieldSize: 40 * 1024 * 1024 },
    fileFilter(req, file, cb) {
        cb(null, file.mimetype === "image/svg+xml" || file.originalname.toLowerCase().endsWith(".svg"));
    }
});

// An upload that breaks a limit is answered in JSON like every other error (not with Express's HTML error page).
function wfUploadFiles(req, res, next) {
    wfUpload.array("files", WF_MAX_FILES)(req, res, (err) => {
        if (!err) return next();
        const msg = err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? `Too many files in one upload (at most ${WF_MAX_FILES})`
            : err.code === "LIMIT_FILE_SIZE" || err.code === "LIMIT_FIELD_VALUE" ? "The upload is too large"
            : (err.message || "The upload could not be read");
        res.status(400).json({ error: msg });
    });
}

// ── Saved web fonts: one entry per name, with versions (lib/webfont-store.js) ──
const wfLib = require("./lib/webfont-store");
// Strokes become outlines in a font, with the stroke width chosen for the font or for one icon (lib/font-stroke.js)
const wfStroke = require("./lib/font-stroke");
// The SVG sanitizer (lib/svg-sanitize.js): every route that STORES an uploaded SVG asks it first. An unsafe icon is
// refused with status 400 and `rejected: [{ icon, problems }]`, and the refusal is kept for the Activity log.
const svgSanitize = require("./lib/svg-sanitize");
async function svgRefused(req, rejected, where) {
    const cur = getSession(req), u = (cur && cur.session && cur.session.user) || {};
    console.warn(`[sanitizer] ${where}: ${svgSanitize.describe(rejected)}`);
    await require("./lib/activity-log").track(req, "svg_rejected", { ok: false, email: u.email, name: u.name,
        icons: rejected.map((r) => r.icon), error: `Refused at ${where} — ${svgSanitize.describe(rejected)}` });
}

// Where the saved fonts live: Stratus on the deployed tool, a folder on disk in local development.
function wfIo(req) {
    if (shouldUseStratus(req)) {
        return { get: k => stratusGet(req, k), put: (k, b, ct) => stratusPut(req, k, b, ct), del: k => stratusDelete(req, k) };
    }
    const root = path.join(LOCAL_WF_DIR, "store");
    const at = (k) => {
        const f = path.join(root, String(k));
        if (!f.startsWith(root + path.sep)) throw new Error("Bad key");
        return f;
    };
    return {
        get: (k) => fsAsync.readFile(at(k)),
        put: async (k, b) => { await fsAsync.mkdir(path.dirname(at(k)), { recursive: true }); await fsAsync.writeFile(at(k), b); },
        del: (k) => fsAsync.unlink(at(k)).catch(() => {})
    };
}

// Who is asking. Without sessions (local development with no SESSION_SECRET) everything is allowed.
async function wfViewer(req) {
    const v = await spViewer(req);
    v.open = !SESSION_SECRET;
    return v;
}
// Everyone may open and download a font; only its creator and admins may add icons to it or delete it.
const wfCanEdit = (entry, viewer) => viewer.open || viewer.role === "admin" || (!!entry.owner && entry.owner === viewer.email);
// Who sees a saved font — the same three choices as a saved sprite: private (its creator and admins), all users,
// or the users it is shared with. A font saved before ownership existed (no owner) is listed for everyone.
const wfSharedWith = (entry) => (Array.isArray(entry.sharedWith) ? entry.sharedWith : []);
const wfIsMine = (entry, viewer) => !!viewer.email && !!entry.owner && entry.owner === viewer.email;
const wfCanSee = (entry, viewer) => viewer.open || viewer.role === "admin" || !entry.owner || entry.shared === true
    || wfIsMine(entry, viewer) || wfSharedWith(entry).includes(viewer.email);

function wfPublic(entry, viewer) {
    const latest = entry.versions.find(x => x.v === entry.version) || entry.versions[entry.versions.length - 1];
    return {
        id: entry.id, fontName: entry.fontName, owner: entry.owner || "", ownerName: entry.ownerName || "",
        createdAt: entry.createdAt || null, updatedAt: entry.updatedAt || null, savedAt: entry.updatedAt || entry.createdAt || null,
        ts: String(latest.ts || ""), version: entry.version, iconCount: entry.iconCount, folderKey: latest.folderKey,
        stroke: entry.stroke != null ? entry.stroke : null,
        canEdit: wfCanEdit(entry, viewer),
        isMine: wfIsMine(entry, viewer), shared: entry.shared === true, sharedWithMe: wfSharedWith(entry).includes(viewer.email),
        // the list is shown to the creator and admins; everyone else only learns it was shared with them
        sharedWith: wfCanEdit(entry, viewer) ? wfSharedWith(entry) : [],
        versions: entry.versions.slice().sort((a, b) => b.v - a.v)
            .map(x => ({ v: x.v, ts: x.ts, by: x.byName || x.by || "", iconCount: x.iconCount, added: x.added, folderKey: x.folderKey }))
    };
}

// A font name is also the CSS class prefix (.name-icon), so it starts with a letter.
function wfFontNameProblem(name) {
    if (!name) return "Give the web font a name";
    if (!/^[a-z]/.test(name)) return "The name must start with a letter";
    if (name.length > 32) return "The name can have at most 32 characters";
    return "";
}

// A font draws filled outlines only. True when nothing in the drawing is filled: every shape has fill="none" (its
// own, or inherited from a group or the root) — an icon made of strokes.
function wfNothingFilled(svgText) {
    try {
        const $ = cheerio.load(String(svgText).replace(/^<\?xml[^?]*\?>\s*/i, ""), { xmlMode: true });
        const fillOf = (el) => {
            for (let n = el; n && n.type === "tag"; n = n.parent) {
                const st = /(?:^|;)\s*fill\s*:\s*([^;]+)/i.exec((n.attribs && n.attribs.style) || "");
                const v = st ? st[1] : n.attribs && n.attribs.fill;
                if (v != null && String(v).trim() !== "") return String(v).trim().toLowerCase();
            }
            return "black";
        };
        let filled = false;
        $("path, rect, circle, ellipse, polygon, polyline").each((_, el) => {
            if ($(el).closest("clipPath, mask, defs").length) return;
            if (fillOf(el) !== "none") filled = true;
        });
        return !filled;
    } catch (_) { return false; }
}

// The uploaded icons as [{ name, svg }]: one per file, or one per symbol / named shape of a sprite.
function wfIncomingIcons(mode, files, bundle) {
    const out = [];
    // the page sends every icon in one text field: [{ name, svg }]
    if (bundle) {
        let list = [];
        try { list = JSON.parse(bundle); } catch (_) { list = []; }
        for (const ic of Array.isArray(list) ? list : []) {
            if (ic && typeof ic.svg === "string" && /<svg[\s>]/i.test(ic.svg)) out.push({ name: wfIconName(ic.name), svg: ic.svg });
        }
    }
    if (!files.length) return out;
    if (mode !== "sprite") {
        for (const file of files) out.push({ name: wfIconName(file.originalname), svg: file.buffer.toString("utf8") });
        return out;
    }
    const $ = cheerio.load(files[0].buffer.toString("utf8"), { xmlMode: true });
    const svgNs  = $("svg").first().attr("xmlns") || wfLib.SVG_NS;
    const nsAttr = ` xmlns="${svgNs}"`;
    const elById = {};
    $("[id]").each((_, el) => { elById[$(el).attr("id")] = el; });
    $("symbol[id]").each((_, sym) => {
        const rawId = $(sym).attr("id");
        if (!rawId || WF_SKIP_ID.test(rawId)) return;
        const $sym = $(sym).clone();
        $sym.find("use").each((_, use) => {
            const href = ($(use).attr("href") || $(use).attr("xlink:href") || "").replace(/^#/, "");
            if (href && elById[href]) $(use).replaceWith($(elById[href]).clone());
        });
        out.push({ name: wfIconName(rawId), svg: `<svg${nsAttr} viewBox="${$(sym).attr("viewBox") || "0 0 24 24"}">${$sym.html() || ""}</svg>` });
    });
    $("svg > path[id], svg > g[id]").each((_, el) => {
        const rawId = $(el).attr("id");
        if (!rawId || WF_SKIP_ID.test(rawId)) return;
        const rootVb = $("svg").attr("viewBox") || `0 0 ${parseFloat($("svg").attr("width")) || 24} ${parseFloat($("svg").attr("height")) || 24}`;
        out.push({ name: wfIconName(rawId), svg: `<svg${nsAttr} viewBox="${rootVb}">${$.html(el)}</svg>` });
    });
    return out;
}

// Codes of the extra colour layers of an icon (the icons themselves start at 0xe001 and stay far below).
const WF_LAYER_FIRST = 0xf000, WF_LAYER_LAST = 0xf8ff;

// What the page and the style sheet need to know of one icon: its code, and its colour layers when it has any.
//   { name, cp, color?, opacity?, layers?: [{ cp, color?, opacity? }] }   — layers = the 2nd, 3rd … layer
function wfGlyphInfo(ic) {
    const g = { name: ic.name, cp: ic.cp.toString(16) };
    const ls = Array.isArray(ic.layers) ? ic.layers : [];
    if (ls[0]) { if (ls[0].color) g.color = ls[0].color; if (ls[0].opacity != null) g.opacity = ls[0].opacity; }
    if (ls.length > 1) g.layers = ls.slice(1).map(l => Object.assign({}, l, { cp: Number(l.cp).toString(16) }));
    return g;
}
// The icon as HTML. One or two layers need ONE element (the layers are its :before and :after); with three or more
// layers every further layer is an inner <span class="pathN">. (Inner elements are spans, never <i>: an <i> is
// italic by itself, and a browser slants a glyph to fake the italic.)
const wfInner = (g) => ((g.layers || []).length > 1 ? g.layers.map((_, i) => `<span class="path${i + 2}"></span>`).join("") : "");
const wfGlyphTag = (tag, cls, g) => `<${tag} class="${cls}">${wfInner(g)}</${tag}>`;
// The selector of the layer after the first: i = 0 for the 2nd layer.
const wfLayerSel = (fontName, g, i) => (g.layers.length === 1 ? `.${fontName}-${g.name}:after` : `.${fontName}-${g.name} .path${i + 2}:before`);

function wfCssAndPreview(fontName, glyphs, has) {
    const ts       = Date.now();
    const still    = [];   // every animated selector: switched off for people who ask for reduced motion
    const srcParts = [
        has.eot   ? `url("${fontName}.eot?t=${ts}#iefix") format("embedded-opentype")` : null,
        has.woff2 ? `url("${fontName}.woff2?t=${ts}") format("woff2")`  : null,
        has.woff  ? `url("${fontName}.woff?t=${ts}") format("woff")`    : null,
        has.ttf   ? `url("${fontName}.ttf?t=${ts}") format("truetype")` : null,
        has.svg   ? `url("${fontName}.svg?t=${ts}#${fontName}") format("svg")` : null
    ].filter(Boolean).join(",\n       ");

    const css = [
        `@font-face {`, `  font-family: "${fontName}";`,
        has.eot ? `  src: url("${fontName}.eot?t=${ts}");` : null,
        `  src: ${srcParts};`, `  font-weight: normal;`, `  font-style: normal;`, `}`, ``,
        `[class^="${fontName}-"], [class*=" ${fontName}-"] {`,
        `  font-family: "${fontName}" !important;`, `  speak: none;`, `  font-style: normal;`,
        `  font-weight: normal;`, `  font-variant: normal;`, `  text-transform: none;`,
        `  line-height: 1;`, `  -webkit-font-smoothing: antialiased;`,
        `  -moz-osx-font-smoothing: grayscale;`, `}`, ``,
        ...glyphs.map(g => {
            const look = (l) => (l.color ? ` color: ${l.color};` : "") + (l.opacity != null ? ` opacity: ${l.opacity};` : "");
            // An animated icon: its @keyframes get a name of their own in this font; what moves is the icon's element
            // (the whole icon) or the :before of one layer. A transform needs a box, hence inline-block.
            const mo = g.motion || { layers: [], keyframes: {} };
            const kf = (name) => `${fontName}-${g.name}-${name}`.replace(/[^\w-]/g, "");
            const move = (a) => {
                if (!a) return "";
                still.push(a.sel);
                const value = a.value.split(/\s+/).map(t => (t === a.name ? kf(a.name) : t)).join(" ");
                return ` display: inline-block; animation: ${value}; transform-origin: ${a.origin};`;
            };
            const at = (a, sel) => (a ? Object.assign({ sel }, a) : null);
            const rows = Object.keys(mo.keyframes).map(name => `@keyframes ${kf(name)} { ${mo.keyframes[name]} }`);
            if (mo.whole) rows.push(`.${fontName}-${g.name} {${move(at(mo.whole, `.${fontName}-${g.name}`))} }`);
            rows.push(`.${fontName}-${g.name}:before { content: "\\${g.cp}";${look(g)}${move(at(mo.layers[0], `.${fontName}-${g.name}:before`))} }`);
            // a further colour layer is drawn over the first: one glyph back (every glyph is 1em wide)
            (g.layers || []).forEach((l, i) => rows.push(`${wfLayerSel(fontName, g, i)} { content: "\\${l.cp}"; margin-left: -1em;${look(l)}${move(at(mo.layers[i + 1], wfLayerSel(fontName, g, i)))} }`));
            return rows.join("\n");
        }),
        () => (still.length ? `@media (prefers-reduced-motion: reduce) {\n  ${still.join(",\n  ")} { animation: none; }\n}` : null)
    ].map(l => (typeof l === "function" ? l() : l)).filter(l => l !== null).join("\n");

    const previewHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${fontName}</title><link rel="stylesheet" href="${fontName}.css"><style>body{font-family:-apple-system,sans-serif;padding:24px;background:#f8f9fa;margin:0}h1{color:#1a1a2e;margin-bottom:4px}.sub{color:#666;margin-bottom:24px;font-size:14px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:12px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px 8px;text-align:center;cursor:pointer;transition:all .15s}.card:hover{box-shadow:0 4px 16px rgba(0,0,0,.1);border-color:#6366f1}.card i{font-size:28px;display:block;margin-bottom:8px;color:#374151}.card i span{font-size:inherit}.card span.n{font-size:10px;color:#6b7280;display:block;word-break:break-all}.t{position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(100px);background:#1e293b;color:#fff;padding:10px 20px;border-radius:8px;font-size:14px;transition:transform .2s;pointer-events:none}.t.show{transform:translateX(-50%) translateY(0)}</style></head><body><h1>${fontName}</h1><p class="sub">${glyphs.length} icon${glyphs.length !== 1 ? "s" : ""} &mdash; click to copy class</p><div class="grid">${glyphs.map(g => `<div class="card" onclick="cp('${fontName}-${g.name}')">${wfGlyphTag("i", `${fontName}-${g.name}`, g)}<span class="n">${g.name}</span></div>`).join("")}</div><div class="t" id="t">Copied!</div><script>function cp(c){navigator.clipboard.writeText(c).catch(function(){var x=document.createElement("textarea");x.value=c;document.body.appendChild(x);x.select();document.execCommand("copy");document.body.removeChild(x)});var t=document.getElementById("t");t.classList.add("show");setTimeout(function(){t.classList.remove("show")},2000)}</script></body></html>`;

    return { css, previewHtml };
}

const wfB64 = (buf) => (buf ? Buffer.from(buf).toString("base64") : null);

// GET /webfont-name?name= — is this font name free?
app.get("/webfont-name", async (req, res) => {
    try {
        const name = wfSanitizeName(req.query.name, "");
        const problem = wfFontNameProblem(name);
        if (problem) return res.json({ name, valid: false, available: false, message: problem });
        const idx = await wfLib.createStore(wfIo(req)).readIndex();
        const taken = !!wfLib.findByName(idx, name);
        res.json({ name, valid: true, available: !taken, message: taken ? `A web font named "${name}" already exists` : "" });
    } catch (err) {
        console.error("[webfont-name]", err);
        res.status(500).json({ error: err.message || "Could not check the name" });
    }
});

// POST /generate — build a font and save it.
//   fontName            a NEW font (the name must be free)
//   baseId              add the uploaded icons to this saved font: its icons stay, with their codes; icons whose
//                       name is already in the font are skipped; the new ones follow. Saved as the next version.
//   mode, files         the icons: SVG files, or one sprite
//   icons               the icons as one JSON text field [{ name, svg }] (what the page sends: no limit on file count)
//   stroke              stroke width for every icon drawn with strokes: a number, or "" for "as drawn". Not sent →
//                       the saved font keeps its own.
//   iconStroke          JSON { "<icon name>": number | null } — a stroke width for single icons (null = as the font)
// With baseId and no new icon, a changed stroke width alone makes the next version.
app.post("/generate", wfUploadFiles, async (req, res) => {
    const mode  = req.body.mode === "sprite" ? "sprite" : "files";
    const files = req.files || [];
    const tmpDir = path.join(os.tmpdir(), `wf-${uuidv4()}`);

    try {
        const viewer = await wfViewer(req);
        if (!viewer.open && !viewer.email) return res.status(401).json({ error: "Sign in to create a web font" });

        const store  = wfLib.createStore(wfIo(req));
        let idx      = await store.readIndex();
        const baseId = String(req.body.baseId || "").trim();
        let entry = null, existing = [], fontName;

        if (baseId) {
            entry = wfLib.findById(idx, baseId);
            if (!entry) return res.status(404).json({ error: "This saved web font no longer exists" });
            if (!wfCanEdit(entry, viewer)) return res.status(403).json({ error: "Only the person who created this web font, or an admin, can add icons to it" });
            fontName = entry.fontName;
            existing = await store.loadIcons(entry);
            if (!existing.length) return res.status(409).json({ error: "The icons of this saved web font could not be read, so it cannot be extended" });
        } else {
            fontName = wfSanitizeName(req.body.fontName, "");
            const problem = wfFontNameProblem(fontName);
            if (problem) return res.status(400).json({ error: problem });
            if (wfLib.findByName(idx, fontName)) return res.status(409).json({ error: `A web font named "${fontName}" already exists. Choose another name, or add icons to the saved one.` });
        }

        // Stroke widths: one for the font, and one for single icons.
        const hadStroke = entry && entry.stroke != null ? entry.stroke : null;
        const fontStroke = req.body.stroke === undefined ? hadStroke : wfStroke.widthOf(req.body.stroke);
        let iconStroke = {};
        try { iconStroke = JSON.parse(req.body.iconStroke || "{}") || {}; } catch (_) { iconStroke = {}; }
        let strokeChanged = fontStroke !== hadStroke;
        existing = existing.map(ic => {
            if (!Object.prototype.hasOwnProperty.call(iconStroke, ic.name)) return ic;
            const sw = wfStroke.widthOf(iconStroke[ic.name]);
            if ((ic.sw != null ? ic.sw : null) === sw) return ic;
            strokeChanged = true;
            const next = { name: ic.name, cp: ic.cp, svg: ic.svg };
            if (sw != null) next.sw = sw;
            return next;
        });

        const incoming = wfIncomingIcons(mode, files, req.body.icons);
        if (!incoming.length && !(entry && strokeChanged)) return res.status(400).json({ error: "No SVG files received" });

        // Which uploaded icons are new.
        const inFont = new Set(existing.map(i => wfNameKey(i.name)));
        const drawn = new Map(); // what an icon looks like → its name
        existing.forEach(i => { const k = wfLib.drawKey(i.svg); if (k && !drawn.has(k)) drawn.set(k, i.name); });
        const seen = new Set();
        const skipped = [];
        const rejected = [];   // refused by the SVG sanitizer: [{ icon, problems }]
        let fresh = [];
        for (const ic of incoming) {
            const unsafe = svgSanitize.checkSvg(ic.svg);
            if (unsafe.length) { rejected.push({ icon: ic.name, problems: unsafe }); continue; }
            if (inFont.has(wfNameKey(ic.name))) { skipped.push({ name: ic.name, reason: "already in font" }); continue; }
            if (seen.has(wfNameKey(ic.name))) { skipped.push({ name: ic.name, reason: "same name twice in this upload" }); continue; }
            // the same drawing under another name is a duplicate too
            const key = wfLib.drawKey(ic.svg);
            if (key && drawn.has(key)) { skipped.push({ name: ic.name, reason: "same drawing as " + drawn.get(key), sameAs: drawn.get(key) }); continue; }
            if (key) drawn.set(key, ic.name);
            seen.add(wfNameKey(ic.name)); fresh.push(ic);
        }
        // A drawing with nothing filled and nothing stroked has no outline to put in a font: it is left out and named.
        const failed = [];
        fresh = fresh.filter(ic => {
            if (!wfNothingFilled(ic.svg) || wfStroke.hasStroke(ic.svg)) return true;
            failed.push({ name: ic.name, reason: "nothing to draw (no filled shape and no stroke)" });
            return false;
        });
        if (rejected.length) await svgRefused(req, rejected, "the web font upload");
        if (!fresh.length && !(entry && strokeChanged)) {
            return res.status(400).json({
                error: rejected.length ? svgSanitize.refusal(rejected).message
                    : failed.length ? "None of the new icons can be put in a font: they draw nothing"
                    : entry ? "Every icon is already in this web font — there is nothing new to add" : "No valid icons found",
                skipped, failed, rejected
            });
        }
        if (existing.length + fresh.length > wfLib.MAX_ICONS) {
            return res.status(400).json({ error: `A web font can hold ${wfLib.MAX_ICONS} icons. This one would have ${existing.length + fresh.length}.` });
        }

        // Codes: an icon keeps its code for ever, new icons get the next ones.
        let next = existing.reduce((m, i) => Math.max(m, i.cp), wfLib.FIRST_CODE - 1) + 1;
        fresh = fresh.map(ic => {
            const row = { name: ic.name, cp: next++, svg: ic.svg };
            const sw = wfStroke.widthOf(iconStroke[ic.name]);
            if (sw != null) row.sw = sw;
            return row;
        });

        // A font has no strokes: an icon drawn with strokes goes in as the outline of its strokes, at the width
        // chosen for it, else for the font, else as drawn. Icons without strokes keep their own curves.
        const widthFor = (ic) => (ic.sw != null ? ic.sw : fontStroke);
        // A glyph has one colour: an icon in several colours is several glyphs laid over each other (its first layer
        // has the icon's own code, the others get codes from WF_LAYER_FIRST on, given anew at every build). Every
        // layer sits in a frame put around the drawing, so the empty border of an icon file does not shrink it.
        // Animations of the icons (not kept with the icon: they are read from its SVG at every build)
        const motion = new Map();   // icon name → { whole, layers: [anim | null], keyframes, unsupported }
        const build = (icons, n) => {
            const list = [];
            let layerCode = WF_LAYER_FIRST;
            for (const ic of icons) {
                let layers = wfStroke.layersOf(ic.svg, widthFor(ic));
                if (!layers || !layers.length) layers = [{ color: "", opacity: 1, svg: wfPrepSvg(ic.svg) }];
                if (layerCode + layers.length - 1 > WF_LAYER_LAST) layers = [{ color: "", opacity: 1, svg: wfStroke.outline(ic.svg, widthFor(ic)) || wfPrepSvg(ic.svg) }];
                const info = layers.map((l, i) => {
                    const cp = i === 0 ? ic.cp : layerCode++;
                    list.push({ name: i === 0 ? ic.name : `${ic.name}.p${i + 1}`, cp, svg: l.svg });
                    const row = { cp };
                    if (l.color) row.color = l.color;
                    if (l.opacity < 1) row.opacity = l.opacity;
                    return row;
                });
                // kept with the icon (icons.json) only when there is something to say: colours, or more than one layer
                if (info.length > 1 || info[0].color || info[0].opacity != null) ic.layers = info; else delete ic.layers;
                if (layers.whole || layers.some(l => l.anim) || layers.unsupported) {
                    motion.set(ic.name, { whole: layers.whole || null, layers: layers.map(l => l.anim || null), keyframes: layers.keyframes || {}, unsupported: layers.unsupported || 0 });
                }
            }
            return wfLib.buildFont({ fontName, dir: path.join(tmpDir, String(n)), glyphs: list });
        };
        const all  = existing.concat(fresh);
        const bufs = await build(all, 1);

        const glyphs = all.map(ic => {
            const g = wfGlyphInfo(ic), mo = motion.get(ic.name);
            if (mo && (mo.whole || mo.layers.some(Boolean))) g.motion = mo;
            return g;
        });
        // an animation a glyph cannot show (a line being drawn): the icon is in the font, standing still
        const still = all.filter(ic => (motion.get(ic.name) || {}).unsupported).map(ic => ic.name);
        const { css, previewHtml } = wfCssAndPreview(fontName, glyphs, { eot: true, woff2: true, woff: true, ttf: true, svg: true });
        // the sprite keeps real strokes, at the same widths as the font
        const sprite = wfLib.buildSprite(all.map(ic => (widthFor(ic) != null ? { name: ic.name, svg: wfStroke.withStrokeWidth(ic.svg, widthFor(ic)) } : ic)));

        // Save as the next version.
        const now = new Date();
        const v   = entry ? entry.version + 1 : 1;
        const id  = entry ? entry.id : fontName;
        const ver = { v, ts: now.getTime(), by: viewer.email || "", byName: viewer.name || "", iconCount: all.length, added: fresh.length, folderKey: `webfonts/${id}/v${v}`, stroke: fontStroke };
        await store.saveVersion({ fontName }, ver, {
            [`${fontName}.woff2`]: bufs.woff2, [`${fontName}.woff`]: bufs.woff, [`${fontName}.ttf`]: bufs.ttf,
            [`${fontName}.eot`]: bufs.eot, [`${fontName}.svg`]: bufs.svg, [`${fontName}.css`]: css,
            [`${fontName}_preview.html`]: previewHtml, [`${fontName}-sprite.svg`]: sprite,
            "icons.json": JSON.stringify(all)
        });

        idx = await store.readIndex(); // read again: another save may have happened while this font was built
        let saved = wfLib.findById(idx, id);
        if (!entry && saved) return res.status(409).json({ error: `A web font named "${fontName}" already exists. Choose another name.` });
        if (!saved) {
            saved = { id, fontName, owner: viewer.email || "", ownerName: viewer.name || "", createdAt: now.toISOString(), versions: [] };
            // sharing chosen when the font is created (private when nothing is said)
            let sharing = null;
            try { sharing = spSharingOf(JSON.parse(req.body.sharing || "null"), viewer.email ? { email: viewer.email } : null); } catch (_) { /* private */ }
            saved.shared = !!(sharing && sharing.shared);
            saved.sharedWith = sharing ? sharing.sharedWith : [];
            idx.entries.unshift(saved);
        }
        saved.versions = saved.versions.filter(x => x.v !== v).concat([ver]);
        saved.version = v;
        saved.iconCount = all.length;
        saved.stroke = fontStroke;
        saved.updatedAt = now.toISOString();
        delete saved.legacy;
        await store.writeIndex(idx);
        console.log(`[webfont] saved ${id} v${v}: ${all.length} icons (${fresh.length} new)`);

        res.json({
            fontName, icons: glyphs.map(g => g.name), glyphs, css, previewHtml, sprite,
            added: fresh.map(ic => ic.name), skipped, failed, still, rejected,
            stroke: fontStroke, iconStroke: all.reduce((m, ic) => { if (ic.sw != null) m[ic.name] = ic.sw; return m; }, {}),
            saved: wfPublic(saved, viewer),
            fonts: { woff2: wfB64(bufs.woff2), woff: wfB64(bufs.woff), ttf: wfB64(bufs.ttf), eot: wfB64(bufs.eot), svg: wfB64(bufs.svg) }
        });
    } catch (err) {
        // the font builder puts a glyph's whole path in its message: only the reason is shown
        const msg = String(err.message || "Font generation failed").replace(/,?\s*d="[\s\S]*$/, ")");
        console.error("[webfont]", msg);
        res.status(500).json({ error: msg.slice(0, 400) });
    } finally {
        fsAsync.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

// GET /webfont/:id?v= — one saved font (a version of it) in the shape of a generate result, with its icons.
app.get("/webfont/:id", async (req, res) => {
    try {
        const viewer = await wfViewer(req);
        const store  = wfLib.createStore(wfIo(req));
        const entry  = wfLib.findById(await store.readIndex(), req.params.id);
        if (!entry) return res.status(404).json({ error: "This saved web font no longer exists" });
        if (!wfCanSee(entry, viewer)) return res.status(403).json({ error: "This web font is private. Ask its creator to share it with you." });
        const ver = store.versionOf(entry, req.query.v);
        if (!ver) return res.status(404).json({ error: "This version does not exist" });
        const n = entry.fontName;
        const [woff2, woff, ttf, eot, svg, cssBuf, htmlBuf, spriteBuf] = await Promise.all(
            [`${n}.woff2`, `${n}.woff`, `${n}.ttf`, `${n}.eot`, `${n}.svg`, `${n}.css`, `${n}_preview.html`, `${n}-sprite.svg`].map(f => store.readFile(entry, ver.v, f)));
        let sources = [];
        try { sources = await store.loadIcons(entry, ver.v); } catch (e) { console.warn("[webfont] icons unreadable:", e.message); }
        const glyphs = sources.map(wfGlyphInfo);
        res.json({
            fontName: n, version: ver.v, icons: glyphs.map(g => g.name), glyphs, sources,
            stroke: ver.stroke != null ? ver.stroke : null,
            css: cssBuf ? cssBuf.toString("utf8") : "", previewHtml: htmlBuf ? htmlBuf.toString("utf8") : "",
            sprite: spriteBuf ? spriteBuf.toString("utf8") : wfLib.buildSprite(sources),
            saved: wfPublic(entry, viewer),
            fonts: { woff2: wfB64(woff2), woff: wfB64(woff), ttf: wfB64(ttf), eot: wfB64(eot), svg: wfB64(svg) }
        });
    } catch (err) {
        console.error("[webfont:get]", err);
        res.status(500).json({ error: err.message || "Could not open the web font" });
    }
});

// ===================================
// SAVE WEBFONT
// Stratus: webfonts/YYYY-MM-DD_HHmmss_fontName/  — date-time folder, no auth required
// Index:   webfonts/_index.json  — global catalogue
// Local fallback: os.tmpdir()/svgforge-wf/
// ===================================
app.post("/save-webfont", async (req, res) => {
    try {
        const { fontName, fonts, css, previewHtml } = req.body || {};

        if (!fontName || !fonts) {
            return res.status(400).json({ success: false, message: "Missing fontName or fonts" });
        }

        const safeName = String(fontName).replace(/[^a-zA-Z0-9-_]/g, "_").slice(0, 32);
        const ts       = Date.now();

        // Build human-readable date-time folder name: YYYY-MM-DD_HHmmss_fontName
        const dtObj    = new Date(ts);
        const pad      = n => String(n).padStart(2, "0");
        const datePart = `${dtObj.getFullYear()}-${pad(dtObj.getMonth()+1)}-${pad(dtObj.getDate())}`;
        const timePart = `${pad(dtObj.getHours())}${pad(dtObj.getMinutes())}${pad(dtObj.getSeconds())}`;
        const entryId  = `${datePart}_${timePart}_${safeName}`;
        const folderKey = `webfonts/${entryId}`;

        const inCatalyst = shouldUseStratus(req);

        if (inCatalyst) {
            // Upload all font files to Stratus under the date-time folder
            const uploads = [];
            const fontMimes = { woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", eot: "application/vnd.ms-fontobject", svg: "image/svg+xml" };
            for (const [ext, mime] of Object.entries(fontMimes)) {
                if (fonts[ext]) uploads.push(stratusPut(req, `${folderKey}/${safeName}.${ext}`, Buffer.from(fonts[ext], "base64"), mime));
            }
            if (css)         uploads.push(stratusPut(req, `${folderKey}/${safeName}.css`,          Buffer.from(css, "utf8"),         "text/css"));
            if (previewHtml) uploads.push(stratusPut(req, `${folderKey}/${safeName}_preview.html`, Buffer.from(previewHtml, "utf8"), "text/html"));

            await Promise.all(uploads);

            // Update global index
            let index;
            try { index = JSON.parse((await stratusGet(req, "webfonts/_index.json")).toString("utf8")); }
            catch (_) { index = { entries: [] }; }

            index.entries.unshift({ id: entryId, fontName: safeName, ts: String(ts), folderKey, savedAt: dtObj.toISOString() });

            await stratusPut(req, "webfonts/_index.json", Buffer.from(JSON.stringify(index, null, 2), "utf8"), "application/json");

            console.log(`[save-webfont] Saved to Stratus: ${folderKey}`);
            return res.json({ success: true, id: entryId, fontName: safeName, folderKey, savedAt: dtObj.toISOString(), message: "WebFont saved to Stratus successfully" });
        }

        // ── Local development fallback ──────────────────────────────────────────
        const localDir = path.join(LOCAL_WF_DIR, entryId);
        fs.mkdirSync(localDir, { recursive: true });

        const savedFiles = {};
        for (const t of ["woff2", "woff", "ttf", "eot", "svg"]) {
            if (fonts[t]) {
                fs.writeFileSync(path.join(localDir, `${safeName}.${t}`), Buffer.from(fonts[t], "base64"));
                savedFiles[t] = true;
            }
        }
        if (css)         { fs.writeFileSync(path.join(localDir, `${safeName}.css`),          css,         "utf8"); savedFiles.css  = true; }
        if (previewHtml) { fs.writeFileSync(path.join(localDir, `${safeName}_preview.html`), previewHtml, "utf8"); savedFiles.html = true; }

        const idx = localWfRead();
        idx.entries.unshift({ id: entryId, fontName: safeName, ts: String(ts), localDir, savedAt: dtObj.toISOString(), files: savedFiles });
        localWfWrite(idx);

        console.log(`[save-webfont] Saved locally: ${localDir}`);
        return res.json({ success: true, id: entryId, fontName: safeName, savedAt: dtObj.toISOString(), message: "WebFont saved locally" });

    } catch (err) {
        console.error("[save-webfont]", err);
        return res.status(500).json({ success: false, message: err.message || "Save failed" });
    }
});

// ===================================
// LIST SAVED WEBFONTS — one shared list; canEdit says whether this user may add icons or delete
// ===================================
app.get("/list-webfonts", async (req, res) => {
    try {
        const viewer = await wfViewer(req);
        const idx = await wfLib.createStore(wfIo(req)).readIndex();
        res.json({ success: true, fonts: idx.entries.filter(e => wfCanSee(e, viewer)).map(e => wfPublic(e, viewer)) });
    } catch (err) {
        console.error("[list-webfonts]", err);
        res.status(500).json({ success: false, message: err.message || "List failed" });
    }
});

// POST /webfont/:id/share   Body: { shared: true } (all users) | { sharedWith: [emails] } | { shared: false } (private)
// The same choices and body as a saved sprite. Creator or admin only.
app.post("/webfont/:id/share", async (req, res) => {
    try {
        const viewer = await wfViewer(req);
        const store  = wfLib.createStore(wfIo(req));
        const idx    = await store.readIndex();
        const entry  = wfLib.findById(idx, req.params.id);
        if (!entry) return res.status(404).json({ success: false, message: "Not found" });
        if (!wfCanEdit(entry, viewer)) return res.status(403).json({ success: false, message: "Only the person who created this web font, or an admin, can change sharing" });
        const sharing = spSharingOf(req.body, entry.owner ? { email: entry.owner } : null) || { shared: false, sharedWith: [] };
        const anyone  = sharing.shared || sharing.sharedWith.length > 0;
        entry.shared = sharing.shared;
        entry.sharedWith = sharing.sharedWith;
        entry.sharedAt = anyone ? new Date().toISOString() : null;
        entry.sharedBy = anyone ? (viewer.email || null) : null;
        await store.writeIndex(idx);
        console.log(`[webfont/share] ${entry.id} shared=${sharing.shared} users=${sharing.sharedWith.length} by ${viewer.email || "anonymous"}`);
        return res.json({ success: true, id: entry.id, shared: sharing.shared, sharedWith: sharing.sharedWith });
    } catch (err) {
        console.error("[webfont/share]", err);
        return res.status(500).json({ success: false, message: err.message || "Share failed" });
    }
});

// ===================================
// DELETE SAVED WEBFONT — creator or admin. ?v=N removes one version, without it the whole font goes.
// ===================================
app.delete("/delete-webfont/:id", async (req, res) => {
    try {
        const viewer = await wfViewer(req);
        const store  = wfLib.createStore(wfIo(req));
        const idx    = await store.readIndex();
        const entry  = wfLib.findById(idx, req.params.id);
        if (!entry) return res.status(404).json({ success: false, message: "Not found" });
        if (!wfCanEdit(entry, viewer)) return res.status(403).json({ success: false, message: "Only the person who created this web font, or an admin, can delete it" });

        const one = Number(req.query.v) || 0;
        if (one && entry.versions.length > 1) {
            const ver = entry.versions.find(x => x.v === one);
            if (!ver) return res.status(404).json({ success: false, message: "This version does not exist" });
            await store.deleteVersion(entry, ver);
            entry.versions = entry.versions.filter(x => x.v !== one);
            const latest = entry.versions.reduce((a, b) => (b.v > a.v ? b : a));
            entry.version = latest.v;
            entry.iconCount = latest.iconCount;
        } else {
            for (const ver of entry.versions) await store.deleteVersion(entry, ver);
            idx.entries = idx.entries.filter(e => e.id !== entry.id);
        }
        await store.writeIndex(idx);
        return res.json({ success: true });
    } catch (err) {
        console.error("[delete-webfont]", err);
        res.status(500).json({ success: false, message: err.message || "Delete failed" });
    }
});

// ===================================
// DOWNLOAD WEBFONT FILE
// GET /get-webfont-file?key=webfonts/<id>/v<N>/<filename>
// ===================================
app.get("/get-webfont-file", async (req, res) => {
    const key = String(req.query.key || "");
    if (!key) return res.status(400).json({ success: false, message: "Missing key param" });

    try {
        if (!shouldUseStratus(req) && !key.startsWith("webfonts/")) return res.status(404).send("Not found");
        // a file of a saved font: only for the people who can see that font (the page adds session_id to the link)
        const m = /^webfonts\/([^/]+)\/v\d+\//.exec(key);
        if (m) {
            const entry = wfLib.findById(await wfLib.createStore(wfIo(req)).readIndex(), m[1]);
            if (entry && !wfCanSee(entry, await wfViewer(req))) return res.status(403).send("This web font is private");
        }
        const buffer = shouldUseStratus(req) ? await stratusGet(req, key) : await wfIo(req).get(key);
        const fname  = key.split("/").pop() || "download";
        res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.send(buffer);
    } catch (err) {
        if (!res.headersSent) res.status(err.code === "ENOENT" ? 404 : 500).json({ success: false, message: err.message });
    }
});

// ============================================================
// ICON LIBRARY — Stratus: library/_index.json + library/{name}.svg
//                Local:   os.tmpdir()/svgforge-lib/_index.json
// ============================================================

const LOCAL_LIB_DIR   = path.join(os.tmpdir(), "svgforge-lib");
const LOCAL_LIB_INDEX = path.join(LOCAL_LIB_DIR, "_index.json");

function localLibRead()  {
    try { return JSON.parse(fs.readFileSync(LOCAL_LIB_INDEX, "utf8")); } catch (_) { return { entries: [] }; }
}
function localLibWrite(idx) {
    fs.mkdirSync(LOCAL_LIB_DIR, { recursive: true });
    fs.writeFileSync(LOCAL_LIB_INDEX, JSON.stringify(idx, null, 2));
}

// ── POST /api/library/upload ─────────────────────────────────────────────────
// Body: { iconName: string, svgContent: string }
// Stores SVG under library/<safeName>.svg (Stratus or local disk)
// and upserts an entry in library/_index.json
app.post("/api/library/upload", async (req, res) => {
    try {
        const { iconName, svgContent } = req.body || {};
        if (!iconName || !svgContent) {
            return res.status(400).json({ success: false, message: "Missing iconName or svgContent" });
        }
        const unsafeIcon = svgSanitize.checkContent(String(svgContent));
        if (unsafeIcon.length) {
            const rejected = [{ icon: String(iconName).slice(0, 128), problems: unsafeIcon }];
            await svgRefused(req, rejected, "the library upload");
            return res.status(400).json({ success: false, message: svgSanitize.refusal(rejected).message, rejected });
        }

        const safeName = String(iconName).replace(/[^a-zA-Z0-9-_]/g, "_").slice(0, 128);
        const key      = `library/${safeName}.svg`;
        const savedAt  = new Date().toISOString();

        if (shouldUseStratus(req)) {
            await stratusPut(req, key, Buffer.from(svgContent, "utf8"), "image/svg+xml");

            // Upsert index
            let index;
            try { index = JSON.parse((await stratusGet(req, "library/_index.json")).toString("utf8")); }
            catch (_) { index = { entries: [] }; }
            index.entries = index.entries.filter(e => e.name !== safeName);
            index.entries.unshift({ name: safeName, key, savedAt, size: Buffer.byteLength(svgContent, "utf8") });
            await stratusPut(req, "library/_index.json",
                Buffer.from(JSON.stringify(index, null, 2), "utf8"), "application/json");

            console.log(`[library/upload] Stratus: ${key}`);
            return res.json({ success: true, iconName: safeName, key, savedAt });
        }

        // ── Local disk fallback ───────────────────────────────────────────────
        fs.mkdirSync(LOCAL_LIB_DIR, { recursive: true });
        fs.writeFileSync(path.join(LOCAL_LIB_DIR, `${safeName}.svg`), svgContent, "utf8");

        const idx = localLibRead();
        idx.entries = idx.entries.filter(e => e.name !== safeName);
        idx.entries.unshift({ name: safeName, key: `local:${safeName}.svg`, savedAt, size: Buffer.byteLength(svgContent, "utf8") });
        localLibWrite(idx);

        console.log(`[library/upload] Local: ${safeName}.svg`);
        return res.json({ success: true, iconName: safeName, key: `local:${safeName}.svg`, savedAt });

    } catch (err) {
        console.error("[library/upload]", err);
        return res.status(500).json({ success: false, message: err.message || "Upload failed" });
    }
});

// ── GET /api/library/list ────────────────────────────────────────────────────
// Returns { success, icons: [{ name, key, savedAt, size }] }
app.get("/api/library/list", async (req, res) => {
    try {
        if (shouldUseStratus(req)) {
            let index;
            try { index = JSON.parse((await stratusGet(req, "library/_index.json")).toString("utf8")); }
            catch (_) { index = { entries: [] }; }
            return res.json({ success: true, icons: index.entries || [] });
        }

        // Local disk fallback
        const idx = localLibRead();
        return res.json({ success: true, icons: idx.entries || [] });

    } catch (err) {
        console.error("[library/list]", err);
        return res.status(500).json({ success: false, message: err.message || "List failed" });
    }
});

// ── GET /api/library/icon/:name ──────────────────────────────────────────────
// Serves SVG content. :name may include or omit .svg extension.
app.get("/api/library/icon/:name", async (req, res) => {
    try {
        const raw      = decodeURIComponent(req.params.name || "");
        const safeName = raw.replace(/\.svg$/i, "").replace(/[^a-zA-Z0-9-_]/g, "_");

        if (shouldUseStratus(req)) {
            const buf = await stratusGet(req, `library/${safeName}.svg`);
            res.setHeader("Content-Type", "image/svg+xml");
            res.setHeader("Cache-Control", "public, max-age=3600");
            return res.send(buf);
        }

        // Local disk fallback
        const fpath = path.join(LOCAL_LIB_DIR, `${safeName}.svg`);
        if (!fs.existsSync(fpath)) return res.status(404).json({ success: false, message: "Icon not found" });
        res.setHeader("Content-Type", "image/svg+xml");
        res.setHeader("Cache-Control", "public, max-age=3600");
        return res.sendFile(fpath);

    } catch (err) {
        if (!res.headersSent) res.status(404).json({ success: false, message: "Icon not found" });
    }
});

// ── DELETE /api/library/icon/:name ───────────────────────────────────────────
app.delete("/api/library/icon/:name", async (req, res) => {
    try {
        const raw      = decodeURIComponent(req.params.name || "");
        const safeName = raw.replace(/\.svg$/i, "").replace(/[^a-zA-Z0-9-_]/g, "_");

        if (shouldUseStratus(req)) {
            await stratusDelete(req, `library/${safeName}.svg`);

            let index;
            try { index = JSON.parse((await stratusGet(req, "library/_index.json")).toString("utf8")); }
            catch (_) { index = { entries: [] }; }
            index.entries = index.entries.filter(e => e.name !== safeName);
            await stratusPut(req, "library/_index.json",
                Buffer.from(JSON.stringify(index, null, 2), "utf8"), "application/json");

            console.log(`[library/delete] Stratus: ${safeName}.svg`);
            return res.json({ success: true });
        }

        // Local disk fallback
        const fpath = path.join(LOCAL_LIB_DIR, `${safeName}.svg`);
        try { fs.rmSync(fpath, { force: true }); } catch (_) {}

        const idx = localLibRead();
        idx.entries = idx.entries.filter(e => e.name !== safeName);
        localLibWrite(idx);

        console.log(`[library/delete] Local: ${safeName}.svg`);
        return res.json({ success: true });

    } catch (err) {
        console.error("[library/delete]", err);
        return res.status(500).json({ success: false, message: err.message || "Delete failed" });
    }
});

module.exports = app;

// Local development only — Catalyst runs the app via module.exports.
// NOTE: env vars are already loaded at the top of this file (.env.production
//       takes priority over .env). No extra dotenv.config() call needed here.
if (require.main === module) {
    const http = require('http');
    const PORT = process.env.PORT || 3001;
    http.createServer(app).listen(PORT, () => {
        console.log(`[local] spriteForgeJoin running on localhost port ${PORT}`);
        console.log(`[local] Loaded env  : ${
            (() => {
                const fs        = require('fs');
                const path      = require('path');
                const forced    = String(process.env.FORCE_LOCAL_ENV || '').toLowerCase() === 'true';
                const prodEnvP  = path.join(__dirname, '.env.production');
                const localEnvP = path.join(__dirname, '.env');
                if (forced && fs.existsSync(localEnvP))                return '.env (FORCE_LOCAL_ENV)';
                if (!forced && fs.existsSync(prodEnvP))                return '.env.production';
                if (fs.existsSync(localEnvP))                          return '.env';
                return '(none)';
            })()
        }`);
        console.log(`[local] Stratus     : ${
            String(process.env.STRATUS_ALLOW_LOCAL_FALLBACK).toLowerCase() === 'true'
                ? 'local disk fallback (os.tmpdir)'
                : `bucket → ${process.env.STRATUS_BUCKET_NAME || '(not set)'}`
        }`);
        console.log(`[local] Auth enforce: ${process.env.AUTH_ENFORCE || 'false'}`);
        console.log(`[local] Master UI Library (direct from repo): ${process.env.REPO_NAME || 'crm_core_icons'}@${process.env.REPO_BRANCH || 'MOCK_BRANCH'} via ${process.env.REPO_PROVIDER || 'git'} (token ${process.env.REPO_TOKEN ? 'set' : 'NOT set'})`);
    });
}
