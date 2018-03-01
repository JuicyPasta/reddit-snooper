import {toDate, type When} from "./archive.ts"
import type {Post} from "./types.ts"
import {ARCHIVE_AFTER_DAYS, postView, type PostView, type ViewOptions} from "./views.ts"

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
    /** it reads like someone showing what they made (a launch post), so it scored 0 or lower than its phrases */
    maker?: true
}

export interface IntentOptions {
    /** a post that mentions none of the terms can still count, on its request phrases alone. default false */
    termsOptional?: boolean
}

// what people ask for, and up to five words in front of it ("a turbulence forecast app", "good free or
// minimally priced apps", "free/cheap apps"). not words that start something else: "any updates on the app",
// "is there a way to sync my app" aren't asking for one
// not "looking for app testers", "app founders", "App Store"
const THING_WORDS = String.raw`apps?|tools?|websites?|sites?|programs?|extensions?|services?|trackers?|calculators?|software|platforms?|games?|resources?`
const THING = String.raw`(?:${THING_WORDS})(?![\s-]+(?:testers?|developers?|devs?|founders?|makers?|ideas?|designers?|store)\b)`
const PLACE = String.raw`(?:spots?|places?|caf[eé]s?|coffee ?shops?|bars?|restaurants?|diners?|librar(?:y|ies))`
const GAP_WORD = String.raw`(?!(?:to|with|on|in|about|from|by|my|your|his|her|their|our|its|i|we|it|you|he|she|they|is|are|was|were|do|does|did)\b)[\w'’/-]+`
const FILL = String.raw`(?:${GAP_WORD} ){0,5}?`
const ARTICLE = String.raw`(?:(?:an?y?|some|the|a good|the best|a free|an easy) )?`
const WHO = String.raw`(?:you|y'?all|you all|you guys|people|everyone|everybody|others|folks|anyone|anybody)`
const ASKED = String.raw`(?:any(?:one|body)|some(?:one|body)|you(?: all| guys)?|y'?all|people|folks)`
// recommendations, and how people spell it: recomendations, reccomendations, recommandations
const RECS = String.raw`(?:rec+om+[ae]nd?ations?|recs?|suggestions?)`
const r = (source: string, flags = "i") => new RegExp(source, flags)

const APPISH = r(String.raw`\b(?:${THING_WORDS}|${PLACE.slice(3, -1)})\b`)

// [pattern, weight, label, and something the post has to mention for it to count]. the weights add up, each label counts once
type Pattern = [RegExp, number, string, RegExp?]

const REQUEST_PATTERNS: Pattern[] = [
    // not "why are there so many dice games?"
    [r(String.raw`(?<!\bwhy )\b(?:is|are) there ${ARTICLE}${FILL}${THING}\b`), 4, "is there an app"],
    [r(String.raw`\b(?:is|are) there (?:(?:any|some)where|${ARTICLE}(?:[\w'’-]+ ){0,2}${PLACE})\b`), 3, "is there a place"],
    // "any game" on its own has to start a sentence or be in a question: not "it can handle any game"
    [r(String.raw`\bany(?:one|body) (?:know|recommend|have|use|tried)s? (?:of )?${ARTICLE}${FILL}${THING}\b|(?:^|[.!?;:]\s+|\n\s*)any ${FILL}${THING}\b|\bany ${FILL}${THING}\b[^.!?\n]*\?`), 3, "any app"],
    // "Any tips? Apps?", "Dash quest : similar games ?": the thing on its own as a question
    [r(String.raw`(?:^|[.!?;:]\s+|\n\s*)(?:any |which |what )?(?:(?:good|other|free|similar) )?${THING}\s*\?`), 3, "apps?"],
    [r(String.raw`\b${THING} ${RECS}\b|\b${THING} advice\b`), 4, "app recommendations"],
    // not "I don't think I need any other tool"
    [r(String.raw`\b(?<!\b(?:don'?t|don’t|do not|didn'?t|didn’t|never) (?:think|thought|feel|felt|believe) )(?:i|we) (?:really |just |still )?(?:need|want|would like|'d like) ${ARTICLE}${FILL}${THING}\b|\bwish there (?:was|were) ${ARTICLE}${FILL}${THING}\b`), 3, "i need an app"],
    // "I'd recommend the app" is someone answering, not asking, and "I can't recommend this game" a review
    [r(String.raw`\b(?<!\b(?:i'?d|i|we|would|highly|definitely|totally|strongly|def|not|cannot|can'?t|can’t|don'?t|don’t|wouldn'?t|wouldn’t|won'?t|won’t) )(?:recommend(?:ations?|ed)?|suggest(?:ions?)?) (?:me )?(?:for )?${ARTICLE}${FILL}${THING}\b`), 4, "recommend an app"],
    [r(String.raw`\b(?:looking|searching|hunting|asking) for ${ARTICLE}${FILL}(?:${THING}|ways? to (?:track|log|keep track|check|monitor|find|see|know))\b`), 4, "looking for an app"],
    // not "..., which gives a semi-meta game" or "to see what the game was like"
    [r(String.raw`\b(?:what(?! the\b)|(?<![,;]\s)which) ${FILL}${THING}\b`), 3, "what app"],
    // "...a new japanese learning app. which ones are actually good?"
    [r(String.raw`\bwhich (?:ones?|of (?:them|these|those)) (?:are|is|do|does|did|would|should|have|has|works?|worked)\b`), 3, "which one", APPISH],
    // "what's the best app", not "Shattered Pixel Dungeon is the best game" or "one of the best games"
    [r(String.raw`(?<!(?<!\b(?:what|which))(?:\sis|\swas|'s|’s) the |\bone of the )\bbest ${FILL}${THING}\b`), 3, "best app"],
    // "App for logging doses?", "Apps and tips for a newbie". starting with a/an/the or "free" it needs a question
    // mark: "a free tool to find kanji by description" and "Free App for learning Kanji" are someone sharing one
    [r(String.raw`^\s*(?:(?:(?:any|good|best) )*${THING}(?: and [\w'’-]+)? (?:for|to|that)\b|(?:(?:an?|the) )?(?:(?:good|best|free) )*${THING}(?: and [\w'’-]+)? (?:for|to|that)\b.*\?)`), 3, "app for"],
    [r(String.raw`\bwhat (?:(?:do|does|did|should|would) ${WHO} (?:all )?(?:use|recommend|suggest)|(?:are|is) ${WHO} (?:all )?using)\b`), 3, "what do you use"],
    [r(String.raw`\b(?:(?:can|could|would|will|do|does|did) ${ASKED} (?:here )?|(?:if|whether|hoping|hope) ${ASKED} (?:here )?(?:can|could|would|might|will) |please )(?:suggest|recommend)\b`), 3, "can anyone recommend"],
    [r(String.raw`\b${THING} (?:that )?(?:you|y'?all|you guys|people) (?:would |'d |all )?(?:recommend|suggest)\b`), 3, "apps you recommend"],
    [r(String.raw`\b(?:any|best|recommend(?:ations?)?(?: for)?|suggestions? for) (?:good |nice |quiet |late[- ]night |cheap )?(?:[\w'’-]+ )?(?:spots?|places?|caf[eé]s?|coffee shops?|bars?|restaurants?) (?:to|for|in|near|around|that|open|where)\b`), 3, "place recommendations"],
    // "Alternative to Shotsy?", "does anyone know a free alternative". not "it's a simpler alternative to X",
    // "any low carb alternatives that don't taste like cardboard?" or a substitute for sour cream
    [r(String.raw`^\s*(?:(?:any|good|best|free|cheaper|better) )*(?:alternatives?|replacements?)\b|\b(?:alternatives?|replacements?) (?:to|for)\b[^.!?\n]*\?|\b(?:need|want|looking for|searching for|know(?: of)?|recommend|suggest)(?:s|ing)? (?:an?|any|some)(?: good| free| cheaper| better)? (?:[\w'’-]+ )?(?:alternatives?|replacements?)\b`), 2, "alternative to"],
    // "does anyone have any tips for mashed potatoes" isn't asking for an app: knowing or having needs one named,
    // or recommendations in a post about apps or places
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:use|recommend|track)\b(?! (?:them|it|these|those|this|that)\b)`), 2, "does anyone use"],
    // "Are zero calorie water flavorings okay? Does anyone use them?": then what they use has to be an app or a place
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:use|recommend|track) (?:them|it|these|those|this|that)\b`), 2, "does anyone use", APPISH],
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:know|have) (?:of )?${ARTICLE}${FILL}(?:${THING}|${PLACE})\b`), 3, "do you know an app"],
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:know|have) (?:any |some )?(?:good |other )?${RECS}\b|(?:^|[.!?;:]\s+|\n\s*)any (?:good |other )?${RECS}\b`), 3, "any recommendations", APPISH],
    [r(String.raw`\b(?:does|do|did) ${WHO} (?:know|have) (?:of )?(?:a|an|any|some) (?:good |easy |simple |better )?(?:solution|way|workaround|method)s?\b`), 2, "does anyone have a way"],
    [r(String.raw`\bhow (?:do|does|did|should|can|are|is) (?:${WHO}|i) (?:all |guys )?(?:track(?:ing)?|keep(?:ing)? track|log(?:ging)?|count(?:ing)?)\b`), 3, "how do you track"],
    [r(String.raw`\bhow (?:do|does|did|should|can) (?:${WHO}|i) (?:all )?(?:monitor|check|remember|find|know)\b`), 2, "how do you find"],
    [r(String.raw`\bwhere (?:can|do|should|could) (?:i|we|you|people) (?:go|study|work)\b`), 2, "where can i"],
    // "Where do I find those low calorie buns?" is shopping
    [r(String.raw`\bwhere (?:can|do|should|could) (?:i|we|you|people) (?:find|get)\b`), 2, "where can i", APPISH]
]

// these only add to a request found above: "an app that tracks X" is also how people announce what they made
const SUPPORTING_PATTERNS: Pattern[] = [
    [r(String.raw`\b${THING} (?:that|which|to|for) (?:can |will |would |actually |automatically )?(?:tracks?|tracking|logs?|logging|tells?|shows?|helps?|reminds?|lets?|predicts?|finds?|measures?|calculates?|keeps? track|forecasts?|warns?|alerts?|notif(?:y|ies))\b`), 3, "app that does it"],
    [r(String.raw`\b(?:suggestions?|recommendations?|recs|advice|ideas)\s*\??\s*$`, "im"), 1, "asks for suggestions"]
]

// someone showing what they made, not asking. any of these in the title makes it a launch post
const LAUNCH_TITLE: RegExp[] = [
    // "[Dev]", "[Free]", "[$9.99/yr today, $29.99 tomorrow]", "[50% off]"
    r(String.raw`^\s*\[[^\]]*(?:\$\s?\d|\d+\s?% off|\bfree\b|\bsale\b|\bdev(?:eloper)?\b|giveaway|lifetime|launch|promo)[^\]]*\]`),
    // "Made a free popup that...", "I built an app for...", "I've been working on a kanji app"
    r(String.raw`(?:^\s*|\b(?:i|we) (?:just |finally )?)(?:made|built|created|developed|launched|released|shipped|coded) (?:a|an|my|our|this|another)\b`),
    r(String.raw`\b(?:i|we)(?:'ve| have) been (?:working on|building|developing|making) (?:a|an|my|our)\b`),
    // "v2 is out", "just launched", "Black Friday Sale!", "50% off". not "the pill is out, any apps for it?"
    r(String.raw`\b(?:is (?:now )?(?:out|live|available)|went live|just (?:launched|released|shipped|dropped))\b(?![^?]*\?)`),
    r(String.raw`\b(?:black friday|cyber monday|holiday|christmas|launch|lifetime|limited[- ]time) (?:sale|deal|discount|offer)\b|\bsale!|\b\d+\s?% off\b|\bpromo codes?\b`)
]

// in the text (or title) each of these is a hint. two different ones make it a launch post, one costs 3
// (or makes it one with a store link: on its own a link is usually someone showing what they already use)
const STORE_LINK = r(String.raw`\b(?:apps|itunes)\.apple\.com\/|\bplay\.google\.com\/store\/apps|\btestflight\.apple\.com\/`)
const MAKER_HINTS: ((text: string) => boolean)[] = [
    // made it: "I created Unmapped", "So I made YomiDesktop", "I built it because", "I've been working on a kanji app".
    // not "I made a spreadsheet" or "we made the switch"
    matchesAny(
        r(String.raw`\b(?:i|we)(?:'ve| have)? (?:just |finally |recently |also |actually )?(?:made|built|created|developed|launched|released|shipped|coded|wrote) (?:a|an|my|our|this|some) (?:[\w'’/-]+ ){0,3}?(?:apps?|tools?|sites?|websites?|extensions?|games?|bots?|trackers?|calculators?|platforms?|widgets?|plugins?|popups?|keyboards?|decks?|dashboards?|scripts?|library|program|service|software)\b`),
        r(String.raw`\b(?:i|we) (?:just |finally )?(?:made|built|created|developed|launched|released|shipped|coded) (?:it|this|one) (?:because|after|myself|using|so that|when i)\b`),
        /\b[Ii] (?:just |finally |recently )?(?:made|built|created|developed|launched|released|shipped|coded) \**[A-Z][\w-]+/, // a name
        r(String.raw`\b(?:i|we)(?:'ve| have|'m| am|'re| are) (?:been )?(?:working on|building|developing|making) (?:a|an|my|our|this) (?:[\w'’/-]+ ){0,3}?(?:apps?|tools?|sites?|websites?|extensions?|games?|bots?|trackers?|platforms?)\b`)
    ),
    // it's theirs: "I'm the solo dev", "I'm Nick, the solo developer of", "dev here", "my app"
    matchesAny(r(String.raw`\b(?:i'?m|i am) (?:\w+, )?(?:the (?:solo |indie |lead |only |sole )?|a (?:solo|indie) |an indie )(?:dev|developer|creator|maker|founder)\b|\b(?:dev|developer|creator|maker) here\b|\b(?:my|our) (?:own |new |free |little |first |latest )?(?:app|tool|website|extension|game)\b`)),
    // r/iosapps' launch format: problem, comparison, pricing as headings
    (text) => new Set([...text.matchAll(/^[^\w\n]*(problem|comparison|pricing)[^\w\n]*$/gim)].map((m) => m[1]!.toLowerCase())).size >= 2,
    // a deal on it: "promotion available for the first 20 people", "use code KANA"
    matchesAny(r(String.raw`\bpromo(?:tion)? (?:code|available|for)\b|\b(?:discount|coupon|redeem) codes?\b|\buse (?:the )?code\b|\bfirst \d+ (?:people|users|downloads|signups)\b`)),
    // wanting feedback on it
    matchesAny(r(String.raw`\b(?:(?:would|'d) love (?:your |some |any |to hear (?:your )?)?(?:thoughts|feedback|input)|appreciate (?:your |any |all |some )?(?:feedback|thoughts)|feedback (?:is |would be )?(?:welcome|appreciated)|let me know what you think|hope (?:it|this) helps|hope you (?:like|enjoy|find it))\b`))
]

function matchesAny(...patterns: RegExp[]): (text: string) => boolean {
    return (text) => patterns.some((pattern) => pattern.test(text))
}

function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// scripts that don't put spaces between words, so a term there has no word edges to find
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

/** a term or phrase as whole words, case aside: "uv index" also matches "UV-index", and "app" matches "Apps" */
export function termRegex(term: string): RegExp {
    // whole words, "uv index" also matches "uv-index", and the last word can be plural (people ask for "apps")
    const words = term.trim().split(/\s+/).map(escapeRegex).join("[\\s-]+")
    if (UNSPACED.test(term)) return new RegExp(words, "iu")
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${words}(?:e?s)?(?:$|[^\\p{L}\\p{N}])`, "iu")
}

/** how clearly a post asks for something, and whether it's about `terms` (any of them, unless termsOptional) */
export function requestIntent(title: string, text: string, terms: readonly string[] = [], options: IntentOptions = {}): RequestMatch {
    const phrases: string[] = []
    let score = 0
    const both = `${title}\n${text}`
    const tally = (patterns: Pattern[]) => {
        for (const [pattern, weight, label, needs] of patterns) {
            if (phrases.includes(label) || (needs && !needs.test(both))) continue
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

    const hints = MAKER_HINTS.filter((hint) => hint(both)).length
    const launch = LAUNCH_TITLE.some((pattern) => pattern.test(title)) || hints >= 2 || (hints === 1 && STORE_LINK.test(both))
    if (hints === 1) score -= 3

    const matched: string[] = []
    // "app" already finds "apps", so "apps" beside it would count the same word twice
    const lower = terms.map((term) => term.trim().toLowerCase())
    const plurals = new Set(lower.filter((term) => lower.some((other) => term === `${other}s` || term === `${other}es`)))
    for (const term of terms) {
        if (plurals.has(term.trim().toLowerCase())) continue
        const regex = termRegex(term)
        if (regex.test(title)) {
            score += 2
            matched.push(term)
        } else if (regex.test(text)) {
            score += 1
            matched.push(term)
        }
    }
    const maker = launch || hints > 0 ? {maker: true as const} : {}
    if (launch || (terms.length > 0 && matched.length === 0 && !options.termsOptional)) return {score: 0, phrases, terms: matched, ...maker}
    return {score: Math.max(score, 0), phrases, terms: matched, ...maker}
}

/** one place to get posts from: the archive or reddit's api, see tools.ts */
export interface PostSource {
    name: "reddit" | "archive"
    /** posts in `subreddit` matching `term` posted after `since`, newest first */
    searchPosts(subreddit: string, term: string, since: Date, limit: number, signal?: AbortSignal): Promise<Post[]>
    /**
     * every post in `subreddit` since `since` (up to `max`). when a source has this, the finder reads each
     * subreddit's window once and scores it locally instead of searching per term: fewer calls, and it
     * catches requests worded in ways a keyword search wouldn't. hand each page to `onPage` as it comes in:
     * if the scan fails halfway, the finder keeps the pages it got
     */
    scan?(subreddit: string, since: Date, max: number, signal?: AbortSignal, onPage?: (page: Post[]) => void): Promise<Post[]>
}

export interface FindOptions extends ViewOptions {
    subreddits: readonly string[]
    /** what they'd be asking about: "turbulence", "uv index", "injection site". searched one at a time */
    terms: readonly string[]
    /** count a clear request that mentions none of the terms too (they still add to its score). default false */
    termsOptional?: boolean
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
    /** called after each page of a scan (and each search), and when one fails. for showing progress */
    onProgress?: (progress: FindProgress) => void
    signal?: AbortSignal
}

export interface FindProgress {
    subreddit: string
    /** "*" for a scan of the whole window */
    term: string
    /** posts read so far */
    read: number
    /** the oldest of them, ISO */
    oldest?: string
    /** it stopped on this */
    error?: string
}

export interface Candidate extends PostView {
    /** how clearly it asks for something about your terms (4 is a clear request). `score` is reddit's, the upvotes */
    requestScore: number
    phrases: string[]
    terms: string[]
    /** reads like someone showing what they made */
    maker?: true
    ageDays: number
    /** not locked, removed or archived, and young enough that reddit still takes comments (under 180 days) */
    open: boolean
}

export interface FindResult {
    candidates: Candidate[]
    /**
     * what got read. capped: it stopped at maxScan or perSearch before the start of the window.
     * failed: the archive (or reddit) stopped answering partway, and what it read before that is still scored.
     * oldest: how far back it got in either case
     */
    searched: {subreddit: string, term: string, found: number, capped?: boolean, failed?: boolean, oldest?: string}[]
    errors: {subreddit: string, term: string, error: string}[]
    source: "reddit" | "archive"
}

function oldestOf(posts: Iterable<Post>): {oldest?: string} {
    let oldest = Infinity
    for (const post of posts) oldest = Math.min(oldest, post.data.created_utc)
    return oldest === Infinity ? {} : {oldest: new Date(oldest * 1000).toISOString()}
}

export async function findRequests(source: PostSource, options: FindOptions): Promise<FindResult> {
    const since = toDate(options.since ?? "30d")
    const perSearch = options.perSearch ?? 100
    const minScore = options.minScore ?? 4
    const exclude = new Set((options.excludeAuthors ?? []).map((name) => name.toLowerCase().replace(/^\/?u\//, "")))
    const terms = options.terms.map((term) => term.trim()).filter(Boolean)
    const seen = new Map<string, Post>()
    const searched: FindResult["searched"] = []
    const errors: FindResult["errors"] = []
    const keep = (posts: Iterable<Post>) => {
        for (const post of posts) if (!seen.has(post.data.id)) seen.set(post.data.id, post)
    }

    // a full page means there was probably more: say how far back it got, so the caller can raise the limit
    const tried = (subreddit: string, term: string, posts: Post[], limit: number) => {
        if (posts.length < limit || posts.length === 0) return {subreddit, term, found: posts.length}
        return {subreddit, term, found: posts.length, capped: true, ...oldestOf(posts)}
    }

    for (const subreddit of options.subreddits) {
        if (source.scan) {
            const maxScan = options.maxScan ?? 2000
            const read = new Map<string, Post>()
            try {
                const posts = await source.scan(subreddit, since, maxScan, options.signal, (page) => {
                    for (const post of page) read.set(post.data.id, post)
                    options.onProgress?.({subreddit, term: "*", read: read.size, ...oldestOf(read.values())})
                })
                searched.push(tried(subreddit, "*", posts, maxScan))
                keep(posts)
            } catch (err) {
                if (options.signal?.aborted) throw err
                // keep what came in before it stopped
                const posts = [...read.values()].slice(0, maxScan)
                const error = (err as Error).message
                keep(posts)
                errors.push({subreddit, term: "*", error})
                searched.push({subreddit, term: "*", found: posts.length, failed: true, ...oldestOf(posts)})
                options.onProgress?.({subreddit, term: "*", read: posts.length, ...oldestOf(posts), error})
            }
            continue
        }
        // no terms: one search for the plain word "app" so it still finds requests
        for (const term of terms.length > 0 ? terms : ["app"]) {
            try {
                const posts = await source.searchPosts(subreddit, term, since, perSearch, options.signal)
                searched.push(tried(subreddit, term, posts, perSearch))
                keep(posts)
                options.onProgress?.({subreddit, term, read: posts.length, ...oldestOf(posts)})
            } catch (err) {
                if (options.signal?.aborted) throw err
                const error = (err as Error).message
                errors.push({subreddit, term, error})
                searched.push({subreddit, term, found: 0, failed: true})
                options.onProgress?.({subreddit, term, read: 0, error})
            }
        }
    }

    const now = Date.now()
    const candidates: Candidate[] = []
    for (const post of seen.values()) {
        if (exclude.has(String(post.data.author).toLowerCase())) continue
        const match = requestIntent(post.data.title ?? "", typeof post.data.selftext === "string" ? post.data.selftext : "", terms, {termsOptional: options.termsOptional})
        if (match.score < minScore) continue
        const view = postView(post, {maxText: options.maxText ?? 600})
        const ageDays = Math.round((now - post.data.created_utc * 1000) / 86_400_000 * 10) / 10
        const open = !view.locked && !view.archived && !view.removed && ageDays < ARCHIVE_AFTER_DAYS
        if (!open && !options.includeClosed) continue
        candidates.push({...view, requestScore: match.score, phrases: match.phrases, terms: match.terms, ...(match.maker ? {maker: true as const} : {}), ageDays, open})
    }
    candidates.sort((a, b) => b.requestScore - a.requestScore || a.ageDays - b.ageDays)
    return {candidates, searched, errors, source: source.name}
}
