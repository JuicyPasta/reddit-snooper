import {setTimeout as sleep} from "node:timers/promises"
import {ApiError, SnooperError} from "./errors.ts"
import {httpRequest, Limiter, type HttpResponse, type Params} from "./http.ts"
import type {SubredditRule} from "./checks.ts"
import {SharedLimiter} from "./shared-limiter.ts"
import type {Comment, CommentData, Post, PostData} from "./types.ts"
import {VERSION} from "./version.ts"

// snooper.archive: reading reddit with no api keys at all, through Arctic Shift
// (https://arctic-shift.photon-reddit.com), a public archive that keeps up with reddit within minutes.
//
// why: reddit stopped handing out api keys on its own in november 2025 (new apps need their approval now)
// and blocks logged out .json requests from most places, so this is the read path that works anywhere.
// it's an archive though: scores and comment counts are from when it saw the post (usually minutes after
// it went up), and stuff deleted after that is still in it. reddit's own api is better when you have keys

export const ARCHIVE_URL = "https://arctic-shift.photon-reddit.com/"

// when it says it's busy: wait 1, 2, 4 and then 12 times retryBaseMs (5s, 10s, 20s, a minute) before trying again.
// the last wait is long on purpose: the archive has bad minutes, and most calls that failed after the first
// three went through a minute later. a call stops retrying once it has taken retryBudgetMs
const RETRY_STEPS = [1, 2, 4, 12]

/** a Date, an ISO date, unix seconds, or how long ago: "30d", "12h", "90m", "2w" */
export type When = Date | string | number

const AGO_UNITS: Record<string, number> = {m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000}

export function toDate(when: When, now = Date.now()): Date {
    if (when instanceof Date) return when
    if (typeof when === "number") return new Date(when < 1e11 ? when * 1000 : when) // seconds or ms
    const ago = when.trim().match(/^(\d+(?:\.\d+)?)\s*([mhdw])$/i)
    if (ago) return new Date(now - parseFloat(ago[1]!) * AGO_UNITS[ago[2]!.toLowerCase()]!)
    if (/^\d+$/.test(when.trim())) return toDate(Number(when.trim()), now)
    const date = new Date(when)
    if (isNaN(date.getTime())) throw new TypeError(`can't read ${JSON.stringify(when)} as a date (try 2026-12-01, 30d or 12h)`)
    return date
}

function unixSeconds(when: When | undefined): number | undefined {
    return when === undefined ? undefined : Math.floor(toDate(when).getTime() / 1000)
}

function cleanName(subreddit: string): string {
    return subreddit.trim().replace(/^\/?r\//i, "").replace(/\/+$/, "")
}

function bareId(id: string): string {
    return id.trim().replace(/^t[0-9]_/, "")
}

export interface ArchiveOptions {
    /** default https://arctic-shift.photon-reddit.com/ */
    url?: string
    /** default 30. it starts saying "slow down" if you go much faster */
    requestsPerMinute?: number
    userAgent?: string
    /** the first wait when it says it's busy. the waits are 1, 2, 4 and 12 times this. default 5000 */
    retryBaseMs?: number
    /** no new retry once a call has taken this long, so one call gives up within about 3.5 minutes. default 150000 */
    retryBudgetMs?: number
    /**
     * share the rate limit with every process that uses this folder (the command line tool and the mcp server use
     * their config folder): a few agents reading at once then stay at requestsPerMinute together. without it the
     * limit is this process's own
     */
    sharedLimitDir?: string
}

export interface ArchiveSearch {
    subreddit?: string
    author?: string
    /** posts: words in the title or text */
    query?: string
    /** posts: words in the title */
    title?: string
    /** posts: words in the text */
    selftext?: string
    /** comments: words in the comment */
    body?: string
    /** comments under one post (t3_ or bare id) */
    post?: string
    /** comments replying to this comment or post */
    parent?: string
    after?: When
    before?: When
    /** 1 to 100, default 25 */
    limit?: number
    /** by date, newest first unless you say asc */
    sort?: "asc" | "desc"
    signal?: AbortSignal
}

/** what the archive knows about a subreddit (the fields reddit's /about has) */
export interface SubredditInfo {
    display_name: string
    subscribers: number | null
    public_description: string
    /** the sidebar (old reddit's), markdown */
    description?: string
    /** what reddit shows people on the submit page */
    submit_text?: string
    created_utc: number
    over18: boolean
    subreddit_type: string
    /** when the archive copied this, unix seconds */
    retrieved_on?: number
    [field: string]: unknown
}

/** a subreddit's rules as the archive copied them */
export interface RuleSnapshot {
    rules: SubredditRule[]
    /** when it copied them, unix seconds. the archive's copies can be a year old or more */
    retrieved_on: number | null
}

export interface WikiPage {
    path: string
    content_md: string
    revision_date?: number | null
    [field: string]: unknown
}

interface ArchiveBody<T> {
    data?: T | null
    error?: string | null
}

// the archive's way of saying "slow down", or a search it couldn't finish in time
function isBusy(res: HttpResponse): boolean {
    const error = typeof res.body === "object" && res.body !== null ? (res.body as ArchiveBody<unknown>).error : undefined
    return res.status === 429 || res.status >= 500 || (typeof error === "string" && /timeout|slow down|too many/i.test(error))
}

export class Archive {
    readonly url: string
    readonly userAgent: string
    readonly #limiter: Limiter
    readonly #shared: SharedLimiter | null
    readonly #retryBaseMs: number
    readonly #retryBudgetMs: number

    constructor(options: ArchiveOptions = {}) {
        this.url = (options.url ?? ARCHIVE_URL).replace(/\/*$/, "/")
        this.userAgent = options.userAgent || `node:reddit-snooper:v${VERSION} (archive reader)`
        const requestsPerMinute = options.requestsPerMinute ?? 30
        this.#limiter = new Limiter(requestsPerMinute)
        this.#shared = options.sharedLimitDir ? new SharedLimiter({dir: options.sharedLimitDir, requestsPerMinute}) : null
        this.#retryBaseMs = options.retryBaseMs ?? 5000
        this.#retryBudgetMs = options.retryBudgetMs ?? 150_000
    }

    /** one archive call, gives back what's in its `data` */
    async request<T>(path: string, query: Params = {}, signal?: AbortSignal): Promise<T> {
        const where = "/" + path.replace(/^\/+/, "")
        const started = Date.now()
        for (let attempt = 0; ; attempt++) {
            await this.#limiter.take("normal", signal)
            await this.#shared?.take(signal)
            let res: HttpResponse
            try {
                res = await httpRequest({url: new URL(path.replace(/^\/+/, ""), this.url).toString(), method: "GET", query, headers: {"User-Agent": this.userAgent}, signal, timeoutMs: 60_000})
            } catch (err) {
                if (signal?.aborted) throw signal.reason
                const wait = this.#retryWait(attempt, started)
                if (wait !== null) {
                    await sleep(wait, undefined, {signal})
                    continue
                }
                throw new SnooperError(`couldn't reach the archive for ${where}: ${(err as Error).message}`, {cause: err})
            }

            const wait = isBusy(res) ? this.#retryWait(attempt, started, res) : null
            if (wait !== null) {
                // it asks nicely, so wait properly, and hold everything else back too (other processes included)
                this.#limiter.backoff(wait)
                await this.#shared?.backoff(wait)
                continue
            }

            const body = (typeof res.body === "object" && res.body !== null ? res.body : {}) as ArchiveBody<T>
            if (res.status < 200 || res.status >= 300 || body.error) {
                const said = body.error ?? (typeof res.body === "string" ? res.body.slice(0, 200) : "")
                const hint = isBusy(res) ? ". the archive is busy or the search was too broad: narrow it (a later `after`, one subreddit, a smaller limit)" : ""
                throw new ApiError(`the archive said no to ${where} (${res.status})${said ? `: ${said}` : ""}${hint}`, {status: res.status, method: "GET", path: where, body: res.body})
            }
            return (body.data ?? null) as T
        }
    }

    // how long to wait before trying again, or null to give up
    #retryWait(attempt: number, started: number, res?: HttpResponse): number | null {
        const step = RETRY_STEPS[attempt]
        if (step === undefined) return null
        let wait = this.#retryBaseMs * step
        // a 429 says when its window resets (seconds). a minute at most, the windows are a minute long
        const reset = res?.status === 429 ? parseFloat(res.headers["x-ratelimit-reset"] ?? "") : NaN
        if (reset > 0) wait = Math.max(wait, Math.min(reset * 1000, 60_000))
        if (Date.now() - started + wait > this.#retryBudgetMs) return null
        return wait
    }

    /** posts by subreddit, author, words, and date, newest first */
    async posts(search: ArchiveSearch): Promise<Post[]> {
        const data = await this.request<PostData[]>("api/posts/search", {
            ...this.#common(search),
            query:    search.query,
            title:    search.title,
            selftext: search.selftext
        }, search.signal)
        return (data ?? []).map((post) => ({kind: "t3", data: post}))
    }

    /**
     * every post matching `search` (usually a subreddit and an `after`), newest first, paging back until
     * `max` posts or the start of the window. cheaper for the archive than keyword searches, which time out
     * on busy subreddits: pull the window once and filter it yourself. `onPage` gets each page's new posts as
     * they come, so a caller can show progress, or keep what it had when a later page fails
     */
    async allPosts(search: ArchiveSearch & {max?: number, onPage?: (page: Post[]) => void}): Promise<Post[]> {
        const max = search.max ?? 2000
        const {onPage, ...rest} = search
        const out = new Map<string, Post>()
        let before = search.before
        for (;;) {
            const page = await this.posts({...rest, before, limit: 100, sort: "desc"})
            const added: Post[] = []
            for (const post of page) {
                if (!out.has(post.data.id) && out.size < max) {
                    out.set(post.data.id, post)
                    added.push(post)
                }
            }
            if (added.length > 0) onPage?.(added)
            if (page.length < 100 || added.length === 0 || out.size >= max) break
            // the next page ends where this one did. +1 second and the dedupe above, so posts sharing that second aren't lost
            before = Math.min(...page.map((post) => post.data.created_utc)) + 1
        }
        return [...out.values()]
    }

    /** comments by subreddit, author, words, post and date, newest first */
    async comments(search: ArchiveSearch): Promise<Comment[]> {
        const data = await this.request<CommentData[]>("api/comments/search", {
            ...this.#common(search),
            body:      search.body,
            link_id:   search.post ? bareId(search.post) : undefined,
            parent_id: search.parent ? search.parent.trim() : undefined
        }, search.signal)
        return (data ?? []).map((comment) => ({kind: "t1", data: comment}))
    }

    /**
     * a post's comments as a tree, like reddit's own /comments/{id}: top level comments with `replies` listings
     * under them. past `limit` (default 500) the rest come back collapsed as {kind: "more"}
     */
    async tree(post: string, options: {limit?: number, parent?: string, signal?: AbortSignal} = {}): Promise<Comment[]> {
        const data = await this.request<Comment[]>("api/comments/tree", {
            link_id:   "t3_" + bareId(post),
            parent_id: options.parent,
            limit:     options.limit ?? 500
        }, options.signal)
        return data ?? []
    }

    /** posts (t3_) and comments (t1_) by id, mixed is fine. missing ones just aren't there */
    async byId(ids: readonly string[], signal?: AbortSignal): Promise<(Post | Comment)[]> {
        const posts = ids.filter((id) => !id.startsWith("t1_")).map(bareId)
        const comments = ids.filter((id) => id.startsWith("t1_")).map(bareId)
        const found: (Post | Comment)[] = []
        for (let i = 0; i < posts.length; i += 500) {
            const data = await this.request<PostData[]>("api/posts/ids", {ids: posts.slice(i, i + 500).join(",")}, signal)
            found.push(...(data ?? []).map((post): Post => ({kind: "t3", data: post})))
        }
        for (let i = 0; i < comments.length; i += 500) {
            const data = await this.request<CommentData[]>("api/comments/ids", {ids: comments.slice(i, i + 500).join(",")}, signal)
            found.push(...(data ?? []).map((comment): Comment => ({kind: "t1", data: comment})))
        }
        return found
    }

    /** each subreddit's rules, keyed by the name you asked with. subreddits it doesn't know come back empty */
    async rules(subreddits: readonly string[], signal?: AbortSignal): Promise<Record<string, SubredditRule[]>> {
        const snapshots = await this.ruleSnapshots(subreddits, signal)
        return Object.fromEntries(Object.entries(snapshots).map(([name, snapshot]) => [name, snapshot?.rules ?? []]))
    }

    /**
     * each subreddit's rules with the date the archive copied them, keyed by the name you asked with. null when
     * the archive has no rules for it, which isn't the same as the subreddit having none: read its sidebar
     */
    async ruleSnapshots(subreddits: readonly string[], signal?: AbortSignal): Promise<Record<string, RuleSnapshot | null>> {
        const names = subreddits.map(cleanName).filter(Boolean)
        const out: Record<string, RuleSnapshot | null> = Object.fromEntries(names.map((name) => [name, null]))
        if (names.length === 0) return out
        const data = await this.request<{subreddit: string, rules?: SubredditRule[], retrieved_on?: number}[]>("api/subreddits/rules", {subreddits: names.join(",")}, signal)
        for (const entry of data ?? []) {
            const asked = names.find((name) => name.toLowerCase() === String(entry.subreddit).toLowerCase())
            const retrieved = Number(entry.retrieved_on)
            out[asked ?? entry.subreddit] = {rules: entry.rules ?? [], retrieved_on: retrieved > 0 ? retrieved : null}
        }
        return out
    }

    /** a subreddit's about info (subscribers, sidebar, description...), null if the archive doesn't have it */
    async subreddit(name: string, signal?: AbortSignal): Promise<SubredditInfo | null> {
        const wanted = cleanName(name)
        const exact = (data: SubredditInfo[] | null) => (data ?? []).find((sub) => sub.display_name?.toLowerCase() === wanted.toLowerCase()) ?? null
        // by name, and if that finds nothing (it may care about case), by prefix
        return exact(await this.request<SubredditInfo[]>("api/subreddits/search", {subreddit: wanted, limit: 1}, signal))
            ?? exact(await this.request<SubredditInfo[]>("api/subreddits/search", {subreddit_prefix: wanted, limit: 10}, signal))
    }

    /** the paths of a subreddit's wiki pages (/r/sub/wiki/faq...) */
    async wikiPages(subreddit: string, signal?: AbortSignal): Promise<string[]> {
        const data = await this.request<string[]>("api/subreddits/wikis/list", {subreddit: cleanName(subreddit)}, signal)
        return data ?? []
    }

    /**
     * one wiki page ("faq", "index"...), null if the archive doesn't have it. the archive's copy can be old:
     * retrieved_on says when it took it
     */
    async wiki(subreddit: string, page: string, signal?: AbortSignal): Promise<WikiPage | null> {
        const path = `/r/${cleanName(subreddit)}/wiki/${page.replace(/^\/+|\/+$/g, "")}`
        const data = await this.request<Record<string, unknown>[]>("api/subreddits/wikis", {paths: path}, signal)
        const found = (data ?? []).find((wiki) => String(wiki["path"]).toLowerCase() === path.toLowerCase()) ?? data?.[0]
        if (!found) return null
        return {
            ...found,
            path:          String(found["path"] ?? path),
            content_md:    String(found["content_md"] ?? found["content"] ?? ""),
            revision_date: typeof found["revision_date"] === "number" ? found["revision_date"] : null
        }
    }

    /** where a share link (/r/sub/s/AbCd123) goes, null if the archive can't say */
    async resolveShortLink(path: string, signal?: AbortSignal): Promise<string | null> {
        const clean = path.replace(/^https?:\/\/[^/]+/i, "")
        const data = await this.request<unknown>("api/short_links", {paths: clean}, signal)
        const first = Array.isArray(data) ? data[0] : data
        if (typeof first === "string") return first
        if (typeof first === "object" && first !== null) {
            const target = (first as Record<string, unknown>)["url"] ?? (first as Record<string, unknown>)["resolved"] ?? (first as Record<string, unknown>)["target"]
            if (typeof target === "string") return target
        }
        return null
    }

    #common(search: ArchiveSearch): Params {
        if (search.limit !== undefined && !(search.limit >= 1 && search.limit <= 100)) {
            throw new RangeError(`the archive returns 1 to 100 results a call, got ${search.limit}`)
        }
        return {
            subreddit: search.subreddit ? cleanName(search.subreddit) : undefined,
            author:    search.author?.replace(/^\/?u(ser)?\//i, ""),
            after:     unixSeconds(search.after),
            before:    unixSeconds(search.before),
            limit:     search.limit ?? 25,
            sort:      search.sort ?? "desc"
        }
    }
}
