// compact shapes of posts and comments for agents and scripts: the same whether they came from reddit's
// api or the archive, dates as ISO strings, full urls, and only the fields worth reading.
// reddit's own objects have ~100 fields each, which is a lot of tokens to read about one comment

import type {Comment, CommentData, Post, PostData} from "./types.ts"

export const REDDIT = "https://www.reddit.com"

/** reddit stops taking comments and votes on posts this old (a subreddit can turn that off, few do) */
export const ARCHIVE_AFTER_DAYS = 180

/** a post, flattened */
export interface PostView {
    kind: "post"
    id: string              // abc123
    name: string            // t3_abc123
    subreddit: string
    title: string
    author: string
    created: string         // ISO, UTC
    score: number | null
    comments: number | null
    url: string             // the post on reddit
    link?: string           // where a link post points
    text?: string           // a text post's body (markdown), cut to maxText
    textChars?: number      // how long the full text is, when it got cut
    flair?: string
    locked?: boolean
    archived?: boolean      // too old to comment on: reddit said so, or it's over 180 days old
    removed?: boolean       // removed by mods or reddit, or deleted
    nsfw?: boolean
    stickied?: boolean
}

/** a comment, flattened */
export interface CommentView {
    kind: "comment"
    id: string
    name: string            // t1_xyz
    post: string            // t3_ of the post it's under
    parent: string          // t1_ or t3_ it replies to
    subreddit: string
    author: string
    created: string
    score: number | null
    depth?: number          // 0 = top level, in a thread
    url: string
    text: string
    textChars?: number
    removed?: boolean
    mod?: boolean           // distinguished as a moderator or admin
    submitter?: boolean     // the post's author
    locked?: boolean
}

export interface ViewOptions {
    /** cut text longer than this (characters), default 4000. 0 leaves it all */
    maxText?: number
}

function iso(seconds: unknown): string {
    return typeof seconds === "number" && isFinite(seconds) ? new Date(seconds * 1000).toISOString().replace(".000Z", "Z") : ""
}

function num(value: unknown): number | null {
    return typeof value === "number" && isFinite(value) ? value : null
}

function cut(text: string, max: number): {text: string, textChars?: number} {
    const chars = [...text]
    if (max <= 0 || chars.length <= max) return {text}
    return {text: chars.slice(0, max).join("") + " …", textChars: chars.length}
}

function isRemoved(text: unknown, author: unknown, removedBy: unknown): boolean {
    return (typeof removedBy === "string" && removedBy !== "") || text === "[removed]" || text === "[deleted]" || author === "[deleted]"
}

export function postUrl(data: {permalink?: unknown, subreddit?: unknown, id?: unknown}): string {
    if (typeof data.permalink === "string" && data.permalink) return REDDIT + data.permalink
    return `${REDDIT}/r/${String(data.subreddit)}/comments/${String(data.id)}/`
}

function dataOf<T>(thing: {data: T} | T): T {
    return (typeof thing === "object" && thing !== null && "data" in thing && "kind" in thing) ? (thing as {data: T}).data : thing as T
}

export function postView(post: Post | PostData, options: ViewOptions = {}): PostView {
    const data = dataOf<PostData>(post)
    const view: PostView = {
        kind:      "post",
        id:        data.id,
        name:      data.name ?? `t3_${data.id}`,
        subreddit: data.subreddit,
        title:     data.title,
        author:    data.author,
        created:   iso(data.created_utc),
        score:     num(data.score),
        comments:  num(data.num_comments),
        url:       postUrl(data)
    }
    if (!data.is_self && typeof data.url === "string" && data.url && !data.url.includes(`/comments/${data.id}`)) view.link = data.url
    if (typeof data.selftext === "string" && data.selftext) Object.assign(view, cut(data.selftext, options.maxText ?? 4000))
    if (typeof data.link_flair_text === "string" && data.link_flair_text) view.flair = data.link_flair_text
    if (data.locked === true) view.locked = true
    // the archive copies a post minutes after it goes up, so its `archived` is almost always false: go by age too
    if (data.archived === true || Date.now() / 1000 - data.created_utc > ARCHIVE_AFTER_DAYS * 86_400) view.archived = true
    if (isRemoved(data.selftext, data.author, data.removed_by_category)) view.removed = true
    if (data.over_18 === true) view.nsfw = true
    if (data.stickied === true) view.stickied = true
    return view
}

export function commentView(comment: Comment | CommentData, options: ViewOptions & {depth?: number} = {}): CommentView {
    const data = dataOf<CommentData>(comment)
    const view: CommentView = {
        kind:      "comment",
        id:        data.id,
        name:      data.name ?? `t1_${data.id}`,
        post:      data.link_id,
        parent:    data.parent_id,
        subreddit: data.subreddit,
        author:    data.author,
        created:   iso(data.created_utc),
        score:     num(data.score),
        url:       typeof data.permalink === "string" && data.permalink ? REDDIT + data.permalink : `${REDDIT}/r/${data.subreddit}/comments/${String(data.link_id).replace(/^t3_/, "")}/_/${data.id}/`,
        ...cut(typeof data.body === "string" ? data.body : "", options.maxText ?? 4000)
    }
    const depth = options.depth ?? (typeof data.depth === "number" ? data.depth : undefined)
    if (depth !== undefined) view.depth = depth
    if (isRemoved(data.body, data.author, data.removed_by_category)) view.removed = true
    if (data.distinguished === "moderator" || data.distinguished === "admin") view.mod = true
    if (data.is_submitter === true) view.submitter = true
    if (data.locked === true) view.locked = true
    return view
}

export interface FlattenOptions extends ViewOptions {
    /** stop after this many comments, default 200 */
    maxComments?: number
    /** skip replies deeper than this (0 = top level only), default 10 */
    maxDepth?: number
}

export interface Flattened {
    comments: CommentView[]
    /** comments that exist but weren't included (collapsed by reddit, or past the limits) */
    notShown: number
}

// a comment tree (reddit's /comments/{id} or the archive's tree), depth first, the way you'd read it
export function flattenComments(children: readonly unknown[], options: FlattenOptions = {}): Flattened {
    const maxComments = options.maxComments ?? 200
    const maxDepth = options.maxDepth ?? 10
    const out: CommentView[] = []
    let notShown = 0

    const countAll = (items: readonly unknown[]): number => {
        let n = 0
        for (const item of items) {
            const thing = item as {kind?: string, data?: {count?: number, children?: unknown[], replies?: unknown}}
            if (thing?.kind === "more") n += thing.data?.count ?? thing.data?.children?.length ?? 0
            else if (thing?.kind === "t1") n += 1 + countAll(repliesOf(thing.data?.replies))
        }
        return n
    }

    const walk = (items: readonly unknown[], depth: number) => {
        for (const item of items) {
            const thing = item as {kind?: string, data?: CommentData & {count?: number, children?: unknown[]}}
            if (thing?.kind === "more") {
                notShown += thing.data?.count ?? thing.data?.children?.length ?? 0
                continue
            }
            if (thing?.kind !== "t1" || !thing.data) continue
            if (out.length >= maxComments) {
                notShown += 1 + countAll(repliesOf(thing.data.replies))
                continue
            }
            out.push(commentView(thing.data, {maxText: options.maxText, depth}))
            const replies = repliesOf(thing.data.replies)
            if (depth + 1 > maxDepth) notShown += countAll(replies)
            else walk(replies, depth + 1)
        }
    }
    walk(children, 0)
    return {comments: out, notShown}
}

// reddit puts "" where there are no replies, otherwise a Listing. the archive does the same
function repliesOf(replies: unknown): unknown[] {
    if (Array.isArray(replies)) return replies
    const listing = replies as {data?: {children?: unknown[]}} | undefined
    return Array.isArray(listing?.data?.children) ? listing.data.children : []
}

export interface ThreadView {
    post: PostView
    comments: CommentView[]
    notShown: number
    source: "reddit" | "archive"
    /** what to keep in mind about this copy, e.g. that the archive can't see a lock that came later */
    note?: string
}

/** a thread as plain text, the cheapest way for a model to read one */
export function threadText(thread: ThreadView): string {
    const {post} = thread
    const lines = [
        `r/${post.subreddit} · u/${post.author} · ${post.created.slice(0, 10)} · ${post.score ?? "?"} points · ${post.comments ?? "?"} comments${post.locked ? " · LOCKED" : ""}${post.archived ? " · ARCHIVED" : ""}${post.removed ? " · REMOVED" : ""}`,
        ...(thread.note ? [`(${thread.note})`] : []),
        post.title,
        ...(post.link ? [post.link] : []),
        ...(post.text ? ["", post.text] : []),
        post.url,
        ""
    ]
    for (const comment of thread.comments) {
        const pad = "  ".repeat(comment.depth ?? 0)
        const tags = [comment.submitter ? "OP" : "", comment.mod ? "MOD" : ""].filter(Boolean).join(" ")
        lines.push(`${pad}- u/${comment.author}${tags ? ` (${tags})` : ""} · ${comment.score ?? "?"} · ${comment.created.slice(0, 10)} · ${comment.name}`)
        for (const line of comment.text.split("\n")) lines.push(`${pad}  ${line}`)
    }
    if (thread.notShown > 0) lines.push(`(${thread.notShown} more comments not shown)`)
    return lines.join("\n")
}

/** a list of posts or comments as plain text, one block each */
export function listText(items: readonly (PostView | CommentView)[]): string {
    return items.map((item) => item.kind === "post"
        ? `r/${item.subreddit} · ${item.created.slice(0, 10)} · ${item.score ?? "?"} pts · ${item.comments ?? "?"} comments${item.locked ? " · LOCKED" : ""}${item.archived ? " · ARCHIVED" : ""}${item.removed ? " · REMOVED" : ""}\n${item.title}\n${item.url}${item.text ? "\n" + item.text.slice(0, 280).replace(/\s+/g, " ") : ""}`
        : `r/${item.subreddit} · u/${item.author} · ${item.created.slice(0, 10)} · ${item.score ?? "?"} pts\n${item.text.slice(0, 400).replace(/\s+/g, " ")}\n${item.url}`
    ).join("\n\n")
}

/** what a link or id points at */
export interface Ref {
    post?: string        // bare post id
    comment?: string     // bare comment id
    subreddit?: string
    short?: string       // a share link (/r/sub/s/xyz) that needs resolving first
}

/**
 * reads every way people pass a post or comment around: full urls (www, old, new, np, mobile), redd.it links,
 * /r/sub/comments/id/... paths, share links, t3_/t1_ fullnames and bare ids (taken as a post)
 */
export function parseRef(ref: string): Ref {
    const raw = ref.trim()
    const fullname = raw.match(/^(t[13])_([a-z0-9]+)$/i)
    if (fullname) return fullname[1]!.toLowerCase() === "t1" ? {comment: fullname[2]!.toLowerCase()} : {post: fullname[2]!.toLowerCase()}
    if (/^[a-z0-9]{4,10}$/i.test(raw)) return {post: raw.toLowerCase()}

    let path = raw
    try {
        const url = new URL(raw.startsWith("/") ? REDDIT + raw : raw)
        if (/(^|\.)redd\.it$/i.test(url.hostname)) {
            const id = url.pathname.split("/").filter(Boolean)[0]
            if (id) return {post: id.toLowerCase()}
        }
        path = url.pathname
    } catch {
        // not a url, try it as a path
    }

    const share = path.match(/\/r\/([^/]+)\/s\/([A-Za-z0-9]+)/)
    if (share) return {subreddit: share[1], short: `/r/${share[1]}/s/${share[2]}`}

    const comments = path.match(/(?:\/r\/([^/]+))?\/comments\/([a-z0-9]+)(?:\/[^/]*\/([a-z0-9]+))?/i)
    if (comments) {
        const out: Ref = {post: comments[2]!.toLowerCase()}
        if (comments[1]) out.subreddit = comments[1]
        if (comments[3]) out.comment = comments[3].toLowerCase()
        return out
    }
    throw new TypeError(`can't tell which post or comment ${JSON.stringify(ref)} is (give a reddit link, a t3_/t1_ name or a post id)`)
}
