// Progressive enhancement for the homepage "最近动态" card.
// Mirrors scripts/update-github-activity.py in the browser using anonymous,
// rate-limit-friendly requests; the Hugo-rendered snapshot stays as fallback.
(() => {
    'use strict';

    const USER = 'Lazarus-glhf';
    const API = 'https://api.github.com/';
    const EVENTS = `users/${USER}/events/public?per_page=100`;
    const BLOG_REPOS = new Set([`${USER}/HugoBlog`, `${USER}/${USER}.github.io`].map(name => name.toLowerCase()));
    const LIMIT = 3;
    const MAX_LOOKUPS = 6;          // star description / commit subject requests per refresh
    const TIMEOUT = 8000;           // per request, including the body
    const FRESH = 30 * 60e3;        // reuse a successful refresh this long
    const RETRY = 5 * 60e3;         // wait this long after a failure
    const MAX_WAIT = 60 * 60e3;     // cap for rate-limit waits; longer stored values are ignored
    const CACHE_KEY = 'github-activity:v1';
    const KINDS = new Set(['收藏', '发布', '推送']);
    const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
    const REPO = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

    const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
    const byDateDesc = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

    function githubUrl(value) {
        if (typeof value !== 'string') return null;
        try {
            const url = new URL(value);
            const ok = url.protocol === 'https:' && url.hostname === 'github.com'
                && !url.port && !url.username && !url.password;
            return ok ? url.href : null;
        } catch {
            return null;
        }
    }

    // Returns a normalized copy of a snapshot entry, or null if anything is off.
    function cleanItem(item) {
        if (!item || typeof item !== 'object') return null;
        const { repo, date, kind, subject = '', text, url } = item;
        if (typeof repo !== 'string' || !REPO.test(repo) || BLOG_REPOS.has(repo.toLowerCase())) return null;
        if (typeof date !== 'string' || !DATE.test(date) || Number.isNaN(Date.parse(date))) return null;
        if (!KINDS.has(kind) || typeof subject !== 'string' || typeof text !== 'string' || !text.trim()) return null;
        const href = url === undefined || url === null || url === '' ? '' : githubUrl(url);
        if (href === null) return null;
        return { repo, date, kind, subject: clip(subject, 100), text: clip(text, 300), url: href };
    }

    // Per repo (case-insensitive) keep the newest valid entry across all lists.
    function mergeItems(...lists) {
        const byRepo = new Map();
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const raw of list) {
                const item = cleanItem(raw);
                if (!item) continue;
                const key = item.repo.toLowerCase();
                const known = byRepo.get(key);
                if (!known || item.date > known.date) byRepo.set(key, item);
            }
        }
        return byRepo;
    }

    const latest = byRepo => [...byRepo.values()].sort(byDateDesc).slice(0, LIMIT);

    async function summarize(event, repo, lookup) {
        const { type, payload } = event;
        if (type === 'WatchEvent' && payload.action === 'started') {
            const { description } = (await lookup(`repos/${repo}`)) || {};
            return { kind: '收藏', text: description || `收藏了 ${repo}`, url: `https://github.com/${repo}` };
        }
        if (type === 'ReleaseEvent' && payload.action === 'published' && payload.release) {
            const { name, tag_name: tag, html_url: url } = payload.release;
            return { kind: '发布', text: name || tag, url };
        }
        if (type === 'PushEvent' && typeof payload.head === 'string' && payload.head) {
            const commit = await lookup(`repos/${repo}/commits/${encodeURIComponent(payload.head)}`);
            const message = commit?.commit?.message;
            if (typeof message !== 'string') return null;
            return { kind: '推送', text: message.split(/\r\n|\r|\n/)[0], url: commit.html_url };
        }
        return null;
    }

    const isEvent = event => event && typeof event === 'object'
        && typeof event.created_at === 'string' && DATE.test(event.created_at)
        && typeof event.repo?.name === 'string' && REPO.test(event.repo.name)
        && typeof event.actor?.login === 'string'
        && event.payload && typeof event.payload === 'object';

    // Same algorithm as refresh() in scripts/update-github-activity.py.
    async function refreshItems(previousItems, fetchJson) {
        const previous = mergeItems(previousItems);
        const events = await fetchJson(EVENTS);
        if (!Array.isArray(events)) throw new Error('Unexpected GitHub events payload');

        const dates = [...previous.values()].map(item => item.date).sort().reverse();
        const cutoff = dates.length >= LIMIT ? dates[LIMIT - 1] : null;
        const updated = new Set();
        let lookups = 0;
        const lookup = path => (++lookups > MAX_LOOKUPS
            ? Promise.reject(Object.assign(new Error('Lookup budget exhausted'), { budget: true }))
            : fetchJson(path));

        const ordered = events.filter(isEvent)
            .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
        for (const event of ordered) {
            if (cutoff && event.created_at < cutoff) break;
            const repo = event.repo.name;
            const key = repo.toLowerCase();
            if (updated.has(key) || BLOG_REPOS.has(key) || event.actor.login.toLowerCase() !== USER.toLowerCase()) continue;
            if (previous.has(key) && previous.get(key).date >= event.created_at) continue;
            let summary;
            try {
                summary = await summarize(event, repo, lookup);
            } catch (error) {
                if (error.budget) break;
                // Old events can outlive a repository or commit.
                if (error.status === 404 || error.status === 410) continue;
                throw error;
            }
            if (!summary) continue;
            const item = cleanItem({ repo, date: event.created_at, subject: repo.split('/').pop(), ...summary });
            if (!item) continue;
            previous.set(key, item);
            updated.add(key);
            if (updated.size === LIMIT) break;
        }
        return latest(previous);
    }

    function createFetchJson(fetchImpl, timeout = TIMEOUT) {
        return async path => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeout);
            try {
                const response = await fetchImpl(API + path, {
                    credentials: 'omit',
                    headers: { Accept: 'application/vnd.github+json' },
                    signal: controller.signal
                });
                if (!response.ok) {
                    const error = new Error(`GitHub API HTTP ${response.status}`);
                    error.status = response.status;
                    const reset = Number(response.headers.get('x-ratelimit-reset'));
                    const retryAfter = Number(response.headers.get('retry-after'));
                    if (response.headers.get('x-ratelimit-remaining') === '0' && reset > 0) error.resetAt = reset * 1000;
                    else if (retryAfter > 0) error.resetAt = Date.now() + retryAfter * 1000;
                    throw error;
                }
                return await response.json();
            } finally {
                clearTimeout(timer);
            }
        };
    }

    function backoff(error, now) {
        const wait = Number(error?.resetAt) - now;
        return Number.isFinite(wait) ? Math.min(MAX_WAIT, Math.max(RETRY, wait)) : RETRY;
    }

    function readCache(storage) {
        try {
            const data = JSON.parse(storage.getItem(CACHE_KEY));
            return { items: Array.isArray(data?.items) ? data.items : [], next: Number.isFinite(data?.next) ? data.next : 0 };
        } catch {
            return { items: [], next: 0 };
        }
    }

    function writeCache(storage, items, next) {
        try {
            storage.setItem(CACHE_KEY, JSON.stringify({ items, next }));
        } catch {
            // Storage blocked or full: the page still works, it just refreshes more often.
        }
    }

    // Same markup as layouts/_partials/sidebar/home-rail.html, text-only.
    function render(list, items) {
        const doc = list.ownerDocument;
        const make = (tag, text) => {
            const element = doc.createElement(tag);
            if (text !== undefined) element.textContent = text;
            return element;
        };
        list.replaceChildren(...items.map(item => {
            const row = make('li');
            const time = make('time', `${item.date.slice(5, 7)}.${item.date.slice(8, 10)}`);
            time.setAttribute('datetime', item.date);
            const body = make('div');
            body.append(make('small', item.subject ? `${item.kind} · ${item.subject}` : item.kind));
            if (item.url) {
                const link = make('a', item.text);
                link.setAttribute('href', item.url);
                link.setAttribute('target', '_blank');
                link.setAttribute('rel', 'noopener');
                body.append(link);
            } else {
                body.append(item.text);
            }
            row.append(time, body);
            return row;
        }));
    }

    function readStatic(section) {
        try {
            return JSON.parse(section.querySelector('script[type="application/json"]').textContent);
        } catch {
            return [];
        }
    }

    async function start({ section, storage, fetchImpl, now = Date.now }) {
        const list = section.querySelector('ol');
        if (!list) return;
        const staticItems = readStatic(section);
        const cache = readCache(storage);
        let shown = latest(mergeItems(staticItems));
        const show = items => {
            if (!items.length || JSON.stringify(items) === JSON.stringify(shown)) return;
            render(list, items);
            shown = items;
        };

        const known = latest(mergeItems(staticItems, cache.items));
        show(known);
        const time = now();
        if (cache.next > time && cache.next <= time + MAX_WAIT) return;
        try {
            const items = await refreshItems(known, createFetchJson(fetchImpl));
            show(items);
            writeCache(storage, items.length ? items : known, now() + FRESH);
        } catch (error) {
            writeCache(storage, known, now() + backoff(error, now()));
        }
    }

    if (typeof document === 'object' && typeof fetch === 'function' && typeof AbortController === 'function') {
        const section = document.querySelector('.activity-note[data-github-activity]');
        if (section) {
            let storage = null;
            try {
                storage = window.localStorage;
            } catch {
                // Access itself can throw when storage is disabled.
            }
            start({ section, storage, fetchImpl: fetch.bind(window) }).catch(() => {});
        }
    }

    if (typeof module === 'object' && module.exports) {
        module.exports = {
            CACHE_KEY, FRESH, RETRY, MAX_WAIT, MAX_LOOKUPS,
            cleanItem, mergeItems, latest, refreshItems, createFetchJson, backoff, render, start
        };
    }
})();
