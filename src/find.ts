import {toDate, type When} from "./archive.ts"
import type {Post} from "./types.ts"
import {postView, type PostView, type ViewOptions} from "./views.ts"

// finding posts where someone asks for something: "is there an app that...", "any tool for...",
// "what do you all use to track...". scored by how clearly it's a request and whether it's about your terms.
// good for support bots (answer people asking how to do X), community managers, and makers who want to
// answer people looking for what they made (say that you made it, see the README)

export interface RequestMatch {
    /** higher is a clearer request about your terms. 0 means not a request */
    score: number
    /** the request phrases that matched, e.g. "is there an app" */
    phrases: string[]
    /** your terms found in the title or text */
    terms: string[]
}

// what people ask for, and up to five words in front of it ("a turbulence forecast app", "good free or
// minimally priced apps", "free/cheap apps"). not words that start something else: "any updates on the app",
// "is there a way to sync my app" aren't asking for one
const THING = String.raw`(?:apps?|tools?|websites?|sites?|programs?|extensions?|services?|trackers?|calculators?|software|platforms?)`
const GAP_WORD = String.raw`(?!(?:to|with|on|in|about|from|by|my|your|his|her|their|our|its|i|we|it|you|he|she|they|is|are|was|were|do|does|did)\b)[\w'’/-]+`
const FILL = String.raw`(?:${GAP_WORD} ){0,5}?`
const ARTICLE = String.raw`(?:(?:an?y?|some|the|a good|the best|a free|an easy) )?`
const WHO = String.raw`(?:you|y'?all|you all|you guys|people|everyone|everybody|others|folks|anyone|anybody)`
const ASKED = String.raw`(?:any(?:one|body)|some(?:one|body)|you(?: all| guys)?|y'?all|people|folks)`
const r = (source: string, flags = "i") => new RegExp(source, flags)

// [pattern, weight, label]. the weights add up, each label counts once
const REQUEST_PATTERNS: [RegExp, number, string][] = [
    [r(String.raw`\b(?:is|are) there ${ARTICLE}${FILL}${THING}\b`), 4, "is there an app"],
    [r(String.raw`\b(?:any(?:one|body)? (?:know|recommend|have|use|tried)s? (?:of )?|any )${ARTICLE}${FILL}${THING}\b`), 3, "any app"],
    [r(String.raw`\b${THING} (?:recommendations?|suggestions?|recs?|advice)\b`), 4, "app recommendations"],
    // "I'd recommend the app" is someone answering, not asking
    [r(String.raw`\b(?<!\b(?:i'?d|i|we|would|highly|definitely|totally|strongly|def) )recommend(?:ations?|ed)? (?:me )?(?:for )?${ARTICLE}${FILL}${THING}\b`), 4, "recommend an app"],
    [r(String.raw`\b(?:looking|searching|hunting|asking) for ${ARTICLE}${FILL}(?:${THING}|ways? to (?:track|log|keep track|check|monitor|find|see|know))\b`), 4, "looking for an app"],
    [r(String.raw`\b(?:what|which) ${FILL}${THING}\b`), 3, "what app"],
    [r(String.raw`\bbest ${FILL}${THING}\b`), 3, "best app"],
    [r(String.raw`^\s*(?:(?:any|an?|good|best|free|the) )*${THING}(?: and [\w'’-]+)? (?:for|to|that)\b`), 3, "app for"],
    [r(String.raw`\bwhat (?:do|does|did|should|would) ${WHO} (?:all )?(?:use|recommend|suggest)\b`), 3, "what do you use"],
    [r(String.raw`\b(?:(?:can|could|would|will|do|does|did) ${ASKED} (?:here )?|(?:if|whether|hoping|hope) ${ASKED} (?:here )?(?:can|could|would|might|will) )(?:please )?(?:suggest|recommend)\b`), 3, "can anyone recommend"],
    [r(String.raw`\b${THING} (?:that )?(?:you|y'?all|you guys|people) (?:would |'d |all )?(?:recommend|suggest)\b`), 3, "apps you recommend"],
    [r(String.raw`\b(?:any|best|recommend(?:ations?)?(?: for)?|suggestions? for) (?:good |nice |quiet |late[- ]night |cheap )?(?:[\w'’-]+ )?(?:spots?|places?|caf[eé]s?|coffee shops?|bars?|restaurants?) (?:to|for|in|near|around|that|open|where)\b`), 3, "place recommendations"],
    [r(String.raw`\b(?:alternatives?|replacements?|substitutes?) (?:to|for)\b`), 2, "alternative to"],
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:use|know|have|recommend|track)\b`), 2, "does anyone use"],
    [r(String.raw`\bhow (?:do|does|did|should|can) (?:${WHO}|i) (?:all )?(?:track|keep track|log|monitor|check|remember|find|know)\b`), 2, "how do you track"],
    [r(String.raw`\bwhere (?:can|do|should|could) (?:i|we|you|people) (?:go|find|get|study|work)\b`), 2, "where can i"]
]

// these only add to a request found above: "an app that tracks X" is also how people announce what they made
const SUPPORTING_PATTERNS: [RegExp, number, string][] = [
    [r(String.raw`\b${THING} (?:that|which|to|for) (?:can |will |would |actually |automatically )?(?:tracks?|tracking|logs?|logging|tells?|shows?|helps?|reminds?|lets?|predicts?|finds?|measures?|calculates?|keeps? track|forecasts?|warns?|alerts?|notif(?:y|ies))\b`), 3, "app that does it"],
    [r(String.raw`\b(?:suggestions?|recommendations?|recs|advice|ideas)\s*\??\s*$`, "im"), 1, "asks for suggestions"]
]

// someone showing what they made, not asking
const MAKER = r(String.raw`\b(?:i|we) (?:just )?(?:made|built|created|developed|launched|released|wrote|am building|'m building|are building)\b|\b(?:my|our) (?:new |own |free )?(?:app|tool|site|website|extension)\b`)

const APPISH = r(String.raw`\b(?:${THING.slice(3, -1)}|spots?|places?|caf[eé]s?)\b`)

function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function termRegex(term: string): RegExp {
    // whole words, and "uv index" also matches "uv-index"
    const words = term.trim().split(/\s+/).map(escapeRegex).join("[\\s-]+")
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${words}(?:$|[^\\p{L}\\p{N}])`, "iu")
}

/** how clearly a post asks for something, and whether it's about `terms` (any of them) */
export function requestIntent(title: string, text: string, terms: readonly string[] = []): RequestMatch {
    const phrases: string[] = []
    let score = 0
    const both = `${title}\n${text}`
    const tally = (patterns: [RegExp, number, string][]) => {
        for (const [pattern, weight, label] of patterns) {
            // the title counts more: it's where people put the actual ask
            if (pattern.test(title)) {
                score += weight + 1
                phrases.push(label)
            } else if (pattern.test(text)) {
                score += weight
                phrases.push(label)
            }
        }
    }
    tally(REQUEST_PATTERNS)
    if (phrases.length === 0) return {score: 0, phrases, terms: []}
    tally(SUPPORTING_PATTERNS)
    if (/\?\s*$/.test(title.trim()) && APPISH.test(both)) score += 1
    if (MAKER.test(title)) score -= 4
    else if (MAKER.test(text)) score -= 2

    const matched: string[] = []
    for (const term of terms) {
        const regex = termRegex(term)
        if (regex.test(title)) {
            score += 2
            matched.push(term)
        } else if (regex.test(text)) {
            score += 1
            matched.push(term)
        }
    }
    if (terms.length > 0 && matched.length === 0) return {score: 0, phrases, terms: matched}
    return {score: Math.max(score, 0), phrases, terms: matched}
}

/** one place to get posts from: the archive or reddit's api, see tools.ts */
export interface PostSource {
    name: "reddit" | "archive"
    /** posts in `subreddit` matching `term` posted after `since`, newest first */
    searchPosts(subreddit: string, term: string, since: Date, limit: number, signal?: AbortSignal): Promise<Post[]>
    /**
     * every post in `subreddit` since `since` (up to `max`). when a source has this, the finder reads each
     * subreddit's window once and scores it locally instead of searching per term: fewer calls, and it
     * catches requests worded in ways a keyword search wouldn't
     */
    scan?(subreddit: string, since: Date, max: number, signal?: AbortSignal): Promise<Post[]>
}

export interface FindOptions extends ViewOptions {
    subreddits: readonly string[]
    /** what they'd be asking about: "turbulence", "uv index", "injection site". searched one at a time */
    terms: readonly string[]
    /** how far back, default "30d" */
    since?: When
    /** posts fetched per subreddit and term, default 100 */
    perSearch?: number
    /** when the source can scan: posts read per subreddit at most, default 2000 */
    maxScan?: number
    /** drop anything scoring below this, default 4 */
    minScore?: number
    /** keep locked, archived and removed posts too, default false */
    includeClosed?: boolean
    /** skip posts by these authors (yourself) */
    excludeAuthors?: readonly string[]
    signal?: AbortSignal
}

export interface Candidate extends PostView {
    score: number
    phrases: string[]
    terms: string[]
    ageDays: number
    /** not locked, removed or archived, and young enough that reddit still takes comments (under 180 days) */
    open: boolean
}

export interface FindResult {
    candidates: Candidate[]
    /** capped: it stopped at maxScan or perSearch before the start of the window, and only read back to `oldest` */
    searched: {subreddit: string, term: string, found: number, capped?: boolean, oldest?: string}[]
    errors: {subreddit: string, term: string, error: string}[]
    source: "reddit" | "archive"
}

const ARCHIVE_AFTER_DAYS = 180 // reddit stops taking comments on posts this old, unless the sub turned that off

export async function findRequests(source: PostSource, options: FindOptions): Promise<FindResult> {
    const since = toDate(options.since ?? "30d")
    const perSearch = options.perSearch ?? 100
    const minScore = options.minScore ?? 4
    const exclude = new Set((options.excludeAuthors ?? []).map((name) => name.toLowerCase().replace(/^\/?u\//, "")))
    const terms = options.terms.map((term) => term.trim()).filter(Boolean)
    const seen = new Map<string, Post>()
    const searched: FindResult["searched"] = []
    const errors: FindResult["errors"] = []

    // a full page means there was probably more: say how far back it got, so the caller can raise the limit
    const tried = (subreddit: string, term: string, posts: Post[], limit: number) => {
        if (posts.length < limit || posts.length === 0) return {subreddit, term, found: posts.length}
        const oldest = Math.min(...posts.map((post) => post.data.created_utc))
        return {subreddit, term, found: posts.length, capped: true, oldest: new Date(oldest * 1000).toISOString()}
    }

    for (const subreddit of options.subreddits) {
        if (source.scan) {
            try {
                const maxScan = options.maxScan ?? 2000
                const posts = await source.scan(subreddit, since, maxScan, options.signal)
                searched.push(tried(subreddit, "*", posts, maxScan))
                for (const post of posts) if (!seen.has(post.data.id)) seen.set(post.data.id, post)
            } catch (err) {
                if (options.signal?.aborted) throw err
                errors.push({subreddit, term: "*", error: (err as Error).message})
            }
            continue
        }
        // no terms: one search for the plain word "app" so it still finds requests
        for (const term of terms.length > 0 ? terms : ["app"]) {
            try {
                const posts = await source.searchPosts(subreddit, term, since, perSearch, options.signal)
                searched.push(tried(subreddit, term, posts, perSearch))
                for (const post of posts) if (!seen.has(post.data.id)) seen.set(post.data.id, post)
            } catch (err) {
                if (options.signal?.aborted) throw err
                errors.push({subreddit, term, error: (err as Error).message})
            }
        }
    }

    const now = Date.now()
    const candidates: Candidate[] = []
    for (const post of seen.values()) {
        if (exclude.has(String(post.data.author).toLowerCase())) continue
        const match = requestIntent(post.data.title ?? "", typeof post.data.selftext === "string" ? post.data.selftext : "", terms)
        if (match.score < minScore) continue
        const view = postView(post, {maxText: options.maxText ?? 600})
        const ageDays = Math.round((now - post.data.created_utc * 1000) / 86_400_000 * 10) / 10
        const open = !view.locked && !view.archived && !view.removed && ageDays < ARCHIVE_AFTER_DAYS
        if (!open && !options.includeClosed) continue
        candidates.push({...view, score: match.score, phrases: match.phrases, terms: match.terms, ageDays, open})
    }
    candidates.sort((a, b) => b.score - a.score || a.ageDays - b.ageDays)
    return {candidates, searched, errors, source: source.name}
}
