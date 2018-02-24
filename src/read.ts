import type {CallOptions, RedditApi} from "./api.ts"
import {AuthError, SnooperError} from "./errors.ts"
import type {SubredditRule} from "./checks.ts"
import {isListing, type Comment, type Listing, type Post, type Thing} from "./types.ts"

// snooper.read: the reading you'd do by hand on reddit, through reddit's own api. threads with their comments,
// search, a sub's listings, about pages, rules, wikis, users, and your own inbox.
// app only auth (appId + appSecret) covers everything but me() and the inbox, which need a logged in account

export type SearchSort = "relevance" | "hot" | "top" | "new" | "comments"
export type ListingSort = "hot" | "new" | "top" | "rising" | "controversial"
export type Timeframe = "hour" | "day" | "week" | "month" | "year" | "all"

export interface ThreadOptions extends CallOptions {
    /** how many comments reddit sends, default 200 (it caps around 500) */
    limit?: number
    /** how deep the replies go, default 10 */
    depth?: number
    sort?: "confidence" | "top" | "new" | "controversial" | "old" | "qa"
    /** start at this comment (bare id or t1_) and show `context` parents above it */
    comment?: string
    context?: number
}

export interface Thread {
    post: Post
    /** the comment tree: top level comments with `replies` listings, plus {kind: "more"} stubs */
    comments: Thing[]
}

export interface SearchOptions extends CallOptions {
    /** search inside one subreddit (or 'a+b'), otherwise all of reddit */
    subreddit?: string
    sort?: SearchSort
    time?: Timeframe
    /** 1 to 100, default 25 */
    limit?: number
    /** the next page: the last result's name (t3_...) */
    after?: string
}

export interface ListingReadOptions extends CallOptions {
    sort?: ListingSort
    /** for top and controversial */
    time?: Timeframe
    limit?: number
    after?: string
}

export interface SubredditAbout {
    display_name: string
    subscribers: number
    public_description: string
    description: string
    created_utc: number
    over18: boolean
    subreddit_type: string
    [field: string]: unknown
}

export interface UserAbout {
    name: string
    created_utc: number
    link_karma: number
    comment_karma: number
    [field: string]: unknown
}

export interface Me extends UserAbout {
    has_verified_email?: boolean
    inbox_count?: number
}

export interface InboxOptions extends CallOptions {
    /** only unread, default true */
    unread?: boolean
    limit?: number
}

/** a message or a reply in your inbox */
export interface InboxItem {
    kind: string            // t1 (a reply to you) or t4 (a message)
    data: {
        id: string
        name: string
        author: string
        subject: string
        body: string
        created_utc: number
        new: boolean
        context?: string    // for replies: the permalink of the reply
        link_title?: string
        subreddit?: string | null
        parent_id?: string | null
        was_comment?: boolean
        [field: string]: unknown
    }
}

function sub(name: string): string {
    const clean = name.trim().replace(/^\/?r\//i, "").replace(/\/+$/, "")
    if (!/^[A-Za-z0-9_+]{2,}$/.test(clean)) throw new TypeError(`${JSON.stringify(name)} isn't a subreddit name`)
    return clean
}

function user(name: string): string {
    const clean = name.trim().replace(/^\/?u(ser)?\//i, "").replace(/\/+$/, "")
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(clean)) throw new TypeError(`${JSON.stringify(name)} isn't a username`)
    return clean
}

function children<T>(body: unknown, what: string): T[] {
    if (!isListing(body)) throw new SnooperError(`unexpected response from reddit for ${what} (not a listing)`)
    return body.data.children as T[]
}

export class Reader {
    readonly #api: RedditApi

    constructor(api: RedditApi) {
        this.#api = api
    }

    /** a post and its comments */
    async thread(post: string, options: ThreadOptions = {}): Promise<Thread> {
        const id = post.trim().replace(/^t3_/, "")
        const body = await this.#api.get<unknown>(`comments/${id}`, {
            limit:   options.limit ?? 200,
            depth:   options.depth ?? 10,
            sort:    options.sort,
            comment: options.comment?.replace(/^t1_/, ""),
            context: options.comment ? (options.context ?? 3) : undefined
        }, options)
        if (!Array.isArray(body) || body.length < 2) throw new SnooperError(`unexpected response from reddit for GET /comments/${id}`)
        const [postListing, commentListing] = body as [Listing<Post>, Listing<Thing>]
        const found = postListing?.data?.children?.[0]
        if (!found) throw new SnooperError(`reddit didn't send post ${id} back`)
        return {post: found, comments: commentListing?.data?.children ?? []}
    }

    /** posts matching a search, in one subreddit or all of reddit */
    async search(query: string, options: SearchOptions = {}): Promise<Post[]> {
        const path = options.subreddit ? `r/${sub(options.subreddit)}/search` : "search"
        const body = await this.#api.get<unknown>(path, {
            q:           query,
            restrict_sr: options.subreddit ? 1 : undefined,
            sort:        options.sort ?? "relevance",
            t:           options.time ?? "all",
            limit:       options.limit ?? 25,
            after:       options.after,
            type:        "link"
        }, options)
        return children<Post>(body, `GET /${path}`)
    }

    /** a subreddit's hot, new, top... (blank subreddit = the front page) */
    async listing(subreddit: string, options: ListingReadOptions = {}): Promise<Post[]> {
        const sort = options.sort ?? "hot"
        const path = subreddit.trim() ? `r/${sub(subreddit)}/${sort}` : sort
        const body = await this.#api.get<unknown>(path, {t: options.time, limit: options.limit ?? 25, after: options.after}, options)
        return children<Post>(body, `GET /${path}`)
    }

    /** a subreddit's about page: subscribers, description, type */
    async about(subreddit: string, options: CallOptions = {}): Promise<SubredditAbout> {
        const body = await this.#api.get<{data?: SubredditAbout}>(`r/${sub(subreddit)}/about`, {}, options)
        if (!body?.data) throw new SnooperError(`unexpected response from reddit for r/${subreddit}/about`)
        return body.data
    }

    /** a subreddit's rules (works without a logged in account, unlike snooper.post.rules) */
    async rules(subreddit: string, options: CallOptions = {}): Promise<SubredditRule[]> {
        const body = await this.#api.get<{rules?: SubredditRule[]}>(`r/${sub(subreddit)}/about/rules`, {}, options)
        return body?.rules ?? []
    }

    /** the names of a subreddit's wiki pages */
    async wikiPages(subreddit: string, options: CallOptions = {}): Promise<string[]> {
        const body = await this.#api.get<{data?: string[]}>(`r/${sub(subreddit)}/wiki/pages`, {}, options)
        return body?.data ?? []
    }

    /** one wiki page's markdown */
    async wiki(subreddit: string, page: string, options: CallOptions = {}): Promise<{content_md: string, revision_date: number | null, [field: string]: unknown}> {
        const clean = page.trim().replace(/^\/+|\/+$/g, "")
        const body = await this.#api.get<{data?: {content_md: string, revision_date: number | null}}>(`r/${sub(subreddit)}/wiki/${clean}`, {}, options)
        if (!body?.data) throw new SnooperError(`unexpected response from reddit for r/${subreddit}/wiki/${clean}`)
        return body.data
    }

    /** a user's about page and their newest posts and comments */
    async user(name: string, options: CallOptions & {limit?: number} = {}): Promise<{about: UserAbout, recent: (Post | Comment)[]}> {
        const who = user(name)
        const about = await this.#api.get<{data?: UserAbout}>(`user/${who}/about`, {}, options)
        if (!about?.data) throw new SnooperError(`unexpected response from reddit for u/${who}`)
        const overview = await this.#api.get<unknown>(`user/${who}/overview`, {limit: options.limit ?? 25, sort: "new"}, options)
        return {about: about.data, recent: children<Post | Comment>(overview, `GET /user/${who}/overview`)}
    }

    /** the account you're logged in as */
    async me(options: CallOptions = {}): Promise<Me> {
        this.#needsUser("me()")
        return this.#api.get<Me>("api/v1/me", {}, options)
    }

    /** replies and messages to you, unread only unless you say otherwise */
    async inbox(options: InboxOptions = {}): Promise<InboxItem[]> {
        this.#needsUser("the inbox")
        const path = (options.unread ?? true) ? "message/unread" : "message/inbox"
        const body = await this.#api.get<unknown>(path, {limit: options.limit ?? 25}, options)
        return children<InboxItem>(body, `GET /${path}`)
    }

    /** mark inbox items (t1_ and t4_ names) as read */
    async markRead(names: readonly string[], options: CallOptions = {}): Promise<void> {
        this.#needsUser("marking messages read")
        if (names.length === 0) return
        await this.#api.request("POST", "api/read_message", {form: {id: names.join(",")}, signal: options.signal, priority: options.priority})
    }

    #needsUser(what: string): void {
        if (!this.#api.hasUser) throw new AuthError(`${what} needs a logged in account: auth with a refreshToken or username + password`)
    }
}
