"use strict";

/**
 * Master UI Library routes — served DIRECTLY from the repository.
 *
 * The CRM_UI_LIBRARY icon files
 *
 *   crmutil_icons.svg, svg_cssicons.svg, svg-icons.less, svg-path.less
 *
 * are read from the configured repository branch and kept only in an
 * in-memory cache (plus the git client's scratch clone in os.tmpdir()).
 * Nothing is copied into Catalyst Stratus / File Store: the repository is the
 * single source of truth. "Sync" re-fetches the branch tip and replaces the
 * cache; "Save" commits + pushes and then updates the cache with what was
 * pushed.
 *
 * Routes (all under /api/master-library):
 *   GET  /config           → public repo config (no token)
 *   GET  /                 → file listing; ?refresh=1 (or legacy ?sync=1 when empty) re-fetches the repo
 *   POST /sync             → fetch the latest branch tip from the repository
 *   GET  /file?name=x.svg  → raw file content (from the repository cache)
 *   POST /save             → { files:[{name, content}], message } → commit + push
 *   POST /test-connection  → verify token / branch
 *   GET  /diagnose         → public reachability check (no secrets): git binary, DNS, HTTPS to the git host
 */

const fs = require("fs");
const os = require("os");
const dns = require("dns");
const https = require("https");
const path = require("path");
const express = require("express");
const { execFile } = require("child_process");

const repoConfig = require("../lib/repo-config");
const { createRepoClient } = require("../lib/repo-client");
const npmRelease = require("../lib/npm-release");
const svgSanitize = require("../lib/svg-sanitize");
const activity = require("../lib/activity-log");

/**
 * @param {object} deps
 * @param {(req)=>{session}|null}         deps.getSession
 * @param {(req,res,next)=>void}          deps.requireSession
 */
function createMasterLibraryRouter(deps) {
    const router = express.Router();
    const cfg    = deps.cfg || repoConfig.load();
    const tag    = deps.tag || "master-library";
    const client = createRepoClient(cfg);
    const byName = new Map(cfg.files.map((f) => [f.name, f]));

    const contentType = (name) => {
        if (/\.svg$/i.test(name))  return "image/svg+xml; charset=utf-8";
        if (/\.less$/i.test(name)) return "text/x-less; charset=utf-8";
        if (/\.css$/i.test(name))  return "text/css; charset=utf-8";
        return "application/octet-stream";
    };

    // ── in-memory repository cache ─────────────────────────────────────────
    // files: name → { content: Buffer, commit, updatedAt, updatedBy, source, pushError? }
    const cache = { files: new Map(), missing: [], commit: null, commitInfo: null, fetchedAt: null, error: null, version: null };
    let inflight = null;

    function notConfigured() {
        return Object.assign(new Error("Repository token (" + (deps.tokenVar || "REPO_TOKEN") + ") is not configured on the server"), { status: 503 });
    }

    /** Exact "version" of the package.json (or configured file) at the branch tip. null when absent/unreadable. */
    function parseVersion(r) {
        if (!r || r.missing || !r.content) return null;
        try {
            const j = JSON.parse(Buffer.isBuffer(r.content) ? r.content.toString("utf8") : String(r.content));
            if (!j || typeof j.version !== "string" || !j.version) return null;
            return { name: typeof j.name === "string" ? j.name : null, version: j.version, file: cfg.versionFile, commit: r.commit || null };
        } catch (_) { return null; }
    }

    /** Re-read the version after a commit (best effort — never fails the save). */
    async function refreshVersion() {
        if (!cfg.versionFile) return;
        try {
            const [r] = await withDeadline(client.readFiles([cfg.versionFile]), "Reading the version");
            cache.version = parseVersion(r);
        } catch (e) { console.warn("[" + tag + "] version refresh:", e.message); }
    }

    /** Fetch every configured file from the repository branch tip. Concurrent callers share one fetch. */
    function fetchFromRepo() {
        if (!cfg.isConfigured) return Promise.reject(notConfigured());
        if (inflight) return inflight;
        inflight = (async () => {
            try {
                const wantVersion = !!cfg.versionFile;
                const results = await client.readFiles(cfg.files.map((f) => f.repoPath).concat(wantVersion ? [cfg.versionFile] : []));
                const now = new Date().toISOString();
                const files = new Map();
                const missing = [];
                let info = null;
                let commit = null;
                let version = null;
                for (const r of results) {
                    if (wantVersion && r.repoPath === cfg.versionFile) { version = parseVersion(r); continue; }
                    const meta = cfg.files.find((f) => f.repoPath === r.repoPath);
                    if (!meta) continue;
                    if (r.commit) commit = r.commit;
                    if (r.commitInfo) info = r.commitInfo;
                    if (r.missing || !r.content) { missing.push(meta.name); continue; }
                    files.set(meta.name, { content: r.content, commit: r.commit || null, updatedAt: now, updatedBy: null, source: "repo" });
                }
                cache.files = files;
                cache.missing = missing;
                cache.commit = commit;
                cache.commitInfo = info;
                cache.version = version;
                cache.fetchedAt = now;
                cache.error = null;
                return cache;
            } catch (e) {
                // 401/403 from the git host = the server's token was refused, not a network problem.
                if (/\b40[13]\b/.test(e.message || "")) {
                    e.message = `The repository refused this server's token (${deps.tokenVar || "REPO_TOKEN"}). ` +
                        `Create a new ZohoRepository personal access token with repo read/write access and set it in the function's .env. (${e.message})`;
                    e.status = 503;
                }
                cache.error = e.message;
                throw e;
            } finally {
                inflight = null;
            }
        })();
        return inflight;
    }

    /** Answer within the request deadline even if the repository hangs (the fetch keeps going). */
    function withDeadline(promise, what, overrideMs) {
        const ms = overrideMs || cfg.requestTimeoutMs;
        let timer;
        const limit = new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(
                new Error(`${what}: the repository did not answer within ${Math.round(ms / 1000)} s. Open /api/master-library/diagnose to check whether ${hostOf(cfg.gitUrl)} is reachable from this server.`),
                { status: 504 })), ms);
        });
        return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
    }

    function hostOf(u) { try { return new URL(u).host; } catch (_) { return String(u); } }

    async function ensureLoaded(force) {
        if (force || !cache.fetchedAt) await withDeadline(fetchFromRepo(), "Reading the repository");
        return cache;
    }

    function userOf(req) {
        const cur = deps.getSession(req);
        const u = cur && cur.session && cur.session.user;
        return u ? { name: u.name || "", email: u.email || "" } : null;
    }

    function commitAccess(req) {
        const user = userOf(req);
        const allowed = repoConfig.canCommit(cfg, user);
        return {
            canCommit: allowed,
            commitUser: user ? (user.email || user.name || null) : null,
            commitRestrictedReason: allowed ? null
                : `${(user && user.email) || "Your account"} does not have commit access to ${cfg.repoName} (${cfg.branch}). Ask a maintainer to add you to REPO_COMMIT_USERS.`
        };
    }

    function listing() {
        const files = cfg.files
            .filter((f) => cache.files.has(f.name))
            .map((f) => {
                const e = cache.files.get(f.name);
                return {
                    name: f.name, repoPath: f.repoPath, kind: f.kind, ext: f.ext, webUrl: f.webUrl,
                    size: e.content.length, commit: e.commit, updatedAt: e.updatedAt,
                    updatedBy: e.updatedBy, source: e.source, pushError: e.pushError || null
                };
            });
        return {
            folder: cfg.folder,
            source: "repository",
            repo: repoConfig.publicConfig(cfg),
            lastSyncAt: cache.fetchedAt,
            lastCommit: cache.commit,
            lastCommitInfo: cache.commitInfo,
            packageVersion: cache.version,
            files,
            missing: cfg.files.filter((f) => !cache.files.has(f.name)).map((f) => f.name),
            error: cache.error
        };
    }

    // ── auth gate ──────────────────────────────────────────────────────────
    const gate = (req, res, next) => (cfg.requireLogin ? deps.requireSession(req, res, next) : next());

    // ── routes ─────────────────────────────────────────────────────────────
    const engineOf = () => (typeof client.engine === "function" ? client.engine() : (client.engine || client.provider));

    router.get("/config", (req, res) => {
        // engine: "git-cli" | "isomorphic-git" | "pending" (decided on first repository call)
        res.json({ success: true, ...repoConfig.publicConfig(cfg), engine: engineOf(), lastError: cache.error || null });
    });

    router.get("/", gate, async (req, res) => {
        const force = String(req.query.refresh || "") === "1";
        try {
            await ensureLoaded(force);
            res.json({ success: true, ...listing(), ...commitAccess(req) });
        } catch (err) {
            console.error("[" + tag + "] list:", err.message);
            // Still answer with whatever is cached so the UI can show the error next to stale data.
            res.status(err.status || 502).json({ success: false, message: err.message, ...listing() });
        }
    });

    router.post("/sync", gate, async (req, res) => {
        try {
            await withDeadline(fetchFromRepo(), "Sync");
            const l = listing();
            res.json({ success: true, synced: l.files.map((f) => f.name), ...l, ...commitAccess(req) });
        } catch (err) {
            console.error("[" + tag + "] sync:", err.message);
            res.status(err.status || 502).json({ success: false, message: err.message, ...listing() });
        }
    });

    router.get("/file", gate, async (req, res) => {
        const name = path.posix.basename(String(req.query.name || ""));
        if (!name || !byName.has(name)) {
            return res.status(400).json({ success: false, message: `Unknown file. Allowed: ${[...byName.keys()].join(", ")}` });
        }
        try {
            await ensureLoaded(false);
        } catch (err) {
            return res.status(err.status || 502).json({ success: false, message: err.message });
        }
        const entry = cache.files.get(name);
        if (!entry) {
            return res.status(404).json({ success: false, message: `${name} was not found in ${cfg.repoName}@${cfg.branch} (${byName.get(name).repoPath})` });
        }
        res.setHeader("Content-Type", contentType(name));
        res.setHeader("Cache-Control", "no-store");
        if (entry.commit) res.setHeader("X-Repo-Commit", entry.commit);
        res.send(entry.content);
    });

    // ── Asset Store: every image under cfg.assetsDir (any image format) ───────
    const IMAGE_TYPES = {
        svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", jpe: "image/jpeg", jfif: "image/jpeg",
        gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
        tif: "image/tiff", tiff: "image/tiff", apng: "image/apng", heic: "image/heic", heif: "image/heif"
    };
    const extOf = (p) => path.posix.extname(p).replace(/^\./, "").toLowerCase();
    const assets = { files: [], commit: null, commitInfo: null, fetchedAt: null };
    let assetsInflight = null;

    function loadAssets() {
        if (!cfg.assetsDir) return Promise.reject(Object.assign(new Error("No assets folder is configured for this repository"), { status: 404 }));
        if (!cfg.isConfigured) return Promise.reject(notConfigured());
        if (assetsInflight) return assetsInflight;
        assetsInflight = (async () => {
            try {
                if (typeof client.listFiles !== "function") throw Object.assign(new Error("The configured repository provider cannot list files"), { status: 501 });
                const r = await client.listFiles(cfg.assetsDir);
                const prefix = cfg.assetsDir ? cfg.assetsDir + "/" : "";
                assets.files = r.files
                    .filter((f) => IMAGE_TYPES[extOf(f.repoPath)])
                    .map((f) => {
                        const rel = f.repoPath.slice(prefix.length);
                        return { path: f.repoPath, name: path.posix.basename(f.repoPath), folder: path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel), ext: extOf(f.repoPath), type: IMAGE_TYPES[extOf(f.repoPath)] };
                    })
                    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
                assets.commit = r.commit;
                assets.commitInfo = r.commitInfo;
                assets.fetchedAt = new Date().toISOString();
                return assets;
            } finally {
                assetsInflight = null;
            }
        })();
        return assetsInflight;
    }

    router.get("/assets", gate, async (req, res) => {
        try {
            if (String(req.query.refresh || "") === "1" || !assets.fetchedAt) await withDeadline(loadAssets(), "Reading the assets");
            res.json({
                success: true, dir: cfg.assetsDir, repo: repoConfig.publicConfig(cfg), commit: assets.commit,
                commitInfo: assets.commitInfo, fetchedAt: assets.fetchedAt, count: assets.files.length, files: assets.files
            });
        } catch (err) {
            console.error("[" + tag + "] assets:", err.message);
            res.status(err.status || 502).json({ success: false, message: err.message });
        }
    });

    router.get("/asset", gate, async (req, res) => {
        const p = String(req.query.path || "").replace(/^\/+/, "");
        const type = IMAGE_TYPES[extOf(p)];
        if (!cfg.assetsDir || !p || p.split("/").includes("..") || !type || p.indexOf(cfg.assetsDir + "/") !== 0) {
            return res.status(400).json({ success: false, message: "Not an image inside the " + (cfg.assetsDir || "assets") + " folder" });
        }
        try {
            if (!assets.fetchedAt) await withDeadline(loadAssets(), "Reading the assets");
            let [r] = await client.readAt(assets.commit, [p]);
            if (!r.content) {
                // The scratch clone may have been recycled — refetch once and retry.
                await withDeadline(loadAssets(), "Reading the assets");
                [r] = await client.readAt(assets.commit, [p]);
            }
            if (!r.content) return res.status(404).json({ success: false, message: p + " was not found in " + cfg.repoName + "@" + cfg.branch });
            res.setHeader("Content-Type", type);
            res.setHeader("Cache-Control", "private, max-age=300");
            if (type === "image/svg+xml") res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
            if (assets.commit) res.setHeader("X-Repo-Commit", assets.commit);
            res.send(r.content);
        } catch (err) {
            console.error("[" + tag + "] asset:", err.message);
            res.status(err.status || 502).json({ success: false, message: err.message });
        }
    });

    // deps.saveGuard: extra middleware for commits (the master branch only takes admin pushes).
    const saveGuards = deps.saveGuard ? [deps.saveGuard] : [];
    /**
     * Commit + push files to this repository branch (and run the npm release when it is enabled here).
     * Used by POST /save and by the server-side push of an approved request (routes/workflow.js).
     * @param {{name:string,email:string}} user   commit author
     * @param {Array<{name:string, content:string}>} files
     * @param {string} [customMessage]
     * @returns the /save answer; throws an Error with .status on a bad input or a repository failure
     */
    async function saveFiles(user, files, customMessage) {
        if (!cfg.isConfigured) throw notConfigured();
        files = Array.isArray(files) ? files : [];
        user = user || { name: "SpriteForge user", email: "" };
        if (!files.length) throw Object.assign(new Error("No files supplied"), { status: 400 });

        const prepared = [];
        for (const f of files) {
            const name = path.posix.basename(String(f.name || ""));
            const meta = byName.get(name);
            if (!meta) throw Object.assign(new Error(`"${name}" is not a Master UI Library file. Allowed: ${[...byName.keys()].join(", ")}`), { status: 400 });
            if (typeof f.content !== "string" || !f.content.trim()) throw Object.assign(new Error(`"${name}" has no content`), { status: 400 });
            prepared.push({ meta, buf: Buffer.from(f.content, "utf8") });
        }

        // The SVG sanitizer: this is the one place every sprite passes on its way into a repository (Library add and
        // replace, mock push, master push, the Cliq bot's push). A commit that brings in an unsafe icon — a script,
        // an event attribute, embedded content, something loaded from outside the file — is refused, and the answer
        // names the icon. Only what THIS commit adds counts: a problem the live file has already does not stop it.
        for (const f of files) {
            const name = path.posix.basename(String(f.name || ""));
            if (!/\.svg$/i.test(name)) continue;
            let current = null;
            try { current = await readText(name); } catch (e) { console.warn(`[${tag}] sanitizer: could not read the live ${name} (${e.message}); checking the whole file`); }
            const rejected = svgSanitize.newProblems(current, f.content);
            if (rejected.length) {
                console.warn(`[${tag}] sanitizer refused ${name}: ${svgSanitize.describe(rejected)}`);
                throw svgSanitize.refusal(rejected, name);
            }
        }

        const message = customMessage || `Update ${prepared.map((p) => p.meta.name).join(", ")} via SpriteForge (${user.name || user.email})`;
        const writeOpts = { message, authorName: user.name || cfg.authorName, authorEmail: user.email || cfg.authorEmail };
        let release = null;
        const external = !!(cfg.npm && cfg.npm.enabled && cfg.npm.mode === "external");
        if (cfg.npm && cfg.npm.enabled && !external) {
            // Release: bump <dir>/package.json → npm publish → commit + push (the push only happens after a successful publish).
            // Deferred mode (the cloud cannot reach the registry): bump + commit + push here; scripts/npm-publisher.js
            // on a machine inside the office network publishes the committed version a minute later.
            const pkgPath = path.posix.join(cfg.npm.dir, "package.json");
            const deferred = cfg.npm.mode === "deferred";
            writeOpts.prepare = async (read) => {
                const buf = await read(pkgPath);
                if (!buf) throw Object.assign(new Error(`${pkgPath} was not found on ${cfg.branch}`), { keep: true, status: 409 });
                const text = buf.toString("utf8");
                const taken = deferred ? null : await npmRelease.registryVersions(JSON.parse(text).name, cfg.npm);
                release = npmRelease.bumpPackageJson(text, cfg.npm, taken);
                return { files: [{ repoPath: pkgPath, content: Buffer.from(release.text, "utf8") }], message: `${message} [${release.to}]` };
            };
            if (!deferred) writeOpts.beforePush = (oid, exportDir) => npmRelease.publish(exportDir, cfg.npm, release);
        }
        const repoResult = await withDeadline(client.writeFiles(
            prepared.map((p) => ({ repoPath: p.meta.repoPath, content: p.buf })),
            writeOpts
        ), "Commit", cfg.npm && cfg.npm.enabled ? cfg.npm.timeoutMs : undefined);

        // External release: only the icon is committed; npm-publisher bumps + publishes + pushes the version.
        if (repoResult.changed && external) {
            repoResult.published = { name: (cache.version && cache.version.name) || null, version: null, from: cache.version && cache.version.version,
                registry: cfg.npm.registry, tag: cfg.npm.distTag || cfg.npm.preTag || "latest", pending: true, external: true };
        }
        // Deferred release: the version is committed; npm-publisher publishes it (status "pending" until then).
        if (repoResult.changed && release && cfg.npm.mode === "deferred" && !repoResult.published) {
            repoResult.published = { name: release.name, version: release.to, from: release.from, registry: cfg.npm.registry,
                tag: cfg.npm.distTag || cfg.npm.preTag || "latest", pending: true };
        }

        // The repository now holds exactly what was pushed — mirror it in the cache.
        const now = new Date().toISOString();
        for (const p of prepared) {
            cache.files.set(p.meta.name, {
                content: p.buf, commit: repoResult.commit || null, updatedAt: now,
                updatedBy: user, source: "tool"
            });
        }
        if (repoResult.commit) {
            cache.commit = repoResult.commit;
            if (repoResult.changed) cache.commitInfo = { sha: repoResult.commit, date: now, author: user.name || user.email || cfg.authorName, subject: repoResult.message };
        }
        if (!cache.fetchedAt) cache.fetchedAt = now;
        if (repoResult.changed) await refreshVersion();
        // The version just published is the branch version now, even if the re-read above failed.
        if (repoResult.published && (!cache.version || cache.version.version !== repoResult.published.version)) {
            cache.version = { name: repoResult.published.name, version: repoResult.published.version, file: cfg.versionFile, commit: repoResult.commit || null };
        }

        return {
            success: true,
            stored: prepared.map((p) => p.meta.name),
            pushed: !!repoResult.pushed,
            changed: !!repoResult.changed,
            commit: repoResult.commit || null,
            branch: cfg.branch,
            commitMessage: repoResult.message,
            release: repoResult.published || null,   // { name, version, from, registry, files, dryRun } when npm publish ran
            // A branch with a package.json but the release switched off on this server: say so instead of skipping silently.
            releaseOff: !(cfg.npm && cfg.npm.enabled) && !!cfg.versionFile,
            pushError: null,
            ...listing()
        };
    }

    /** Text of one configured file at the branch tip (fresh: true re-reads the repository first). */
    async function readText(name, fresh) {
        if (!byName.has(name)) throw Object.assign(new Error(`Unknown file ${name}. Allowed: ${[...byName.keys()].join(", ")}`), { status: 400 });
        await ensureLoaded(!!fresh);
        const entry = cache.files.get(name);
        return entry ? entry.content.toString("utf8") : null;
    }
    router.repo = { saveFiles, readText, branch: cfg.branch, files: cfg.files.map((f) => f.name), canCommit: (user) => repoConfig.canCommit(cfg, user) };

    router.post("/save", gate, ...saveGuards, async (req, res) => {
        try {
            const access = commitAccess(req);
            if (!access.canCommit) {
                console.warn(`[master-library] commit refused for ${access.commitUser || "unknown user"}`);
                return res.status(403).json({ success: false, restricted: true, message: access.commitRestrictedReason, ...access });
            }
            res.json(await saveFiles(userOf(req), (req.body || {}).files, (req.body || {}).message));
        } catch (err) {
            console.error("[" + tag + "] save:", err.message);
            if (err.sanitizer) { // kept for the admins' Activity log: who tried to bring in what
                const u = userOf(req) || {};
                await activity.track(req, "svg_rejected", { ok: false, email: u.email, name: u.name, branch: cfg.branch,
                    icons: err.rejected.map((r) => r.icon), error: "Refused at the commit — " + svgSanitize.describe(err.rejected) });
            }
            res.status(err.status || 502).json({ success: false, message: err.message, pushError: err.message, rejected: err.rejected });
        }
    });

    router.post("/test-connection", gate, async (req, res) => {
        try {
            const r = await withDeadline(client.test(), "Connection test");
            res.status(r.ok ? 200 : 502).json({ success: !!r.ok, ...r, engine: r.engine || engineOf(), branch: cfg.branch, gitUrl: cfg.provider === "git" ? cfg.gitUrl : undefined });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // ── public diagnostics (no session, no secrets) ─────────────────────────
    function timed(fn, ms) {
        const t0 = Date.now();
        let timer;
        return Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms); })
        ]).then((v) => ({ ok: true, ms: Date.now() - t0, ...v }), (e) => ({ ok: false, ms: Date.now() - t0, error: e.message }))
          .finally(() => clearTimeout(timer));
    }

    function httpsStatus(url, headers, ms) {
        return new Promise((resolve, reject) => {
            const req = https.get(url, { headers: { "User-Agent": "git/2.40 SpriteForge-diagnose", ...(headers || {}) }, timeout: ms }, (r) => {
                r.resume();
                resolve({ status: r.statusCode });
            });
            req.on("timeout", () => req.destroy(new Error(`no answer within ${ms} ms`)));
            req.on("error", reject);
        });
    }

    router.get("/diagnose", async (req, res) => {
        const host = hostOf(cfg.gitUrl);
        const refsUrl = cfg.gitUrl.replace(/\/+$/, "") + "/info/refs?service=git-upload-pack";
        const auth = cfg.token ? { Authorization: "Basic " + Buffer.from(`${cfg.tokenUser}:${cfg.token}`).toString("base64") } : null;
        const tmp = os.tmpdir();
        const [gitCli, lookup, anon, authed] = await Promise.all([
            timed(() => new Promise((resolve, reject) => execFile("git", ["--version"], { timeout: 5000 }, (e, out) => (e ? reject(new Error(e.code === "ENOENT" ? "git binary not installed" : e.message)) : resolve({ version: String(out).trim() })))), 6000),
            timed(() => dns.promises.lookup(host).then((a) => ({ address: a.address })), 6000),
            timed(() => httpsStatus(refsUrl, null, 8000), 9000),
            auth ? timed(() => httpsStatus(refsUrl, auth, 8000), 9000) : Promise.resolve({ ok: false, error: "REPO_TOKEN not set" })
        ]);
        let tmpWritable = false;
        try { const f = path.join(tmp, `sf-diag-${process.pid}`); fs.writeFileSync(f, "x"); fs.unlinkSync(f); tmpWritable = true; } catch (_) {}
        const reachable = anon.ok || authed.ok;
        // ?npm=1 → the release step: npm present, registry reachable, token accepted, current dist-tag (no secrets).
        let release = cfg.npm ? { enabled: !!cfg.npm.enabled, mode: cfg.npm.mode, registry: cfg.npm.registry || null, tokenSet: !!cfg.npm.token, tag: cfg.npm.distTag || cfg.npm.preTag || "latest" } : null;
        if (cfg.npm && String(req.query.npm || "") === "1") {
            release = { mode: cfg.npm.mode, ...(await timed(() => npmRelease.check(cfg.npm, (cache.version && cache.version.name) || "@zohocrm/crm-ui-library"), 90000)) };
        }
        // ?read=1 → really read the branch with the configured engine (names, sizes and commit only).
        let read = null;
        if (String(req.query.read || "") === "1") {
            read = await timed(async () => {
                await withDeadline(fetchFromRepo(), "Diagnose read");
                return { commit: cache.commit, files: [...cache.files.entries()].map(([n, e]) => ({ name: n, size: e.content.length })), missing: cache.missing };
            }, cfg.requestTimeoutMs + 2000);
        }
        res.json({
            success: true,
            gitHost: host,
            branch: cfg.branch,
            engine: engineOf(),
            runtime: { node: process.version, platform: process.platform, tmpdir: tmp, tmpWritable },
            gitCli,
            dns: lookup,
            httpsAnonymous: anon,     // expect status 401 (host reachable, auth required)
            httpsWithToken: authed,   // expect status 200 (token accepted)
            read,
            release,
            lastError: cache.error || null,
            hint: !lookup.ok ? `DNS lookup for ${host} failed on this server — the host is not resolvable from here (internal network only?).`
                : !reachable ? `${host} resolves but does not answer HTTPS from this server — it is likely only reachable inside the Zoho corporate network.`
                : authed.ok && authed.status === 401 ? "Host reachable, but the token was rejected (check REPO_TOKEN / REPO_TOKEN_USER)."
                : authed.ok && authed.status === 200 ? "Host reachable and token accepted."
                : "Host reachable."
        });
    });

    return router;
}

module.exports = { createMasterLibraryRouter };
