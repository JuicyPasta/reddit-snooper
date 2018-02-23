import type {PostProblem} from "./errors.ts"

export const MAX_TITLE = 300 // reddit's limit on a post title

// code points, not utf-16 units, so ばか counts as 2 like it does on reddit
export function titleProblems(title: string, max = MAX_TITLE): PostProblem[] {
    const length = [...title.trim()].length
    if (length === 0) return [{field: "title", code: "TITLE_REQUIRED", message: "posts need a title"}]
    if (length > max) return [{field: "title", code: "TITLE_TOO_LONG", message: `the title is ${length} characters, the max is ${max}`}]
    return []
}

export function urlProblems(url: string): PostProblem[] {
    try {
        const parsed = new URL(url)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") return []
    } catch {
        // not a url at all
    }
    return [{field: "url", code: "BAD_URL", message: `${JSON.stringify(url)} isn't an http(s) url`}]
}

// what a subreddit wants out of a post before automod gets to it: /api/v1/{subreddit}/post_requirements
export interface PostRequirements {
    title_text_min_length: number | null
    title_text_max_length: number | null
    title_required_strings: string[]    // the title needs at least one of these
    title_blacklisted_strings: string[] // and none of these
    title_regexes: string[]
    body_restriction_policy: "required" | "notAllowed" | "none"
    body_text_min_length: number | null
    body_text_max_length: number | null
    body_required_strings: string[]
    body_blacklisted_strings: string[]
    body_regexes: string[]
    link_restriction_policy: "whitelist" | "blacklist" | "none"
    domain_whitelist: string[]
    domain_blacklist: string[]
    is_flair_required: boolean
    gallery_min_items: number | null
    gallery_max_items: number | null
    guidelines_text: string | null
    link_repost_age: number | null
    [field: string]: unknown
}

// one of a sub's post flair templates: /r/{subreddit}/api/link_flair_v2
export interface LinkFlair {
    id: string
    text: string
    text_editable: boolean // you can pass your own flairText with this id
    mod_only: boolean
    type: "text" | "richtext"
    background_color: string
    text_color: "dark" | "light"
    css_class: string
    [field: string]: unknown
}

// /r/{subreddit}/about/rules, the self promotion ones are usually in here
export interface SubredditRule {
    short_name: string
    description: string
    kind: "link" | "comment" | "all"
    violation_reason: string
    priority: number
    created_utc: number
    [field: string]: unknown
}

export interface PostDraft {
    title: string
    /** a text post's body */
    text?: string
    /** a link post's url */
    url?: string
    flairId?: string
    flairText?: string
    /** how many images, for an image post (1) or a gallery (2+) */
    images?: number
}

export interface CheckResult {
    ok: boolean
    problems: PostProblem[]
    requirements: PostRequirements
}

function has(haystack: string, needle: string): boolean {
    return haystack.toLowerCase().includes(needle.toLowerCase())
}

function length(text: string): number {
    return [...text.trim()].length
}

function onDomain(host: string, domain: string): boolean {
    const want = domain.toLowerCase().replace(/^www\./, "")
    return host === want || host.endsWith("." + want)
}

// everything in the requirements we can check without posting. regexes are left alone: reddit
// doesn't say whether a post has to match one of them or all of them
export function checkDraft(draft: PostDraft, requirements: Partial<PostRequirements>): PostProblem[] {
    const req = requirements
    const title = draft.title ?? ""
    const problems = titleProblems(title, Math.min(req.title_text_max_length ?? MAX_TITLE, MAX_TITLE))

    if (req.title_text_min_length && length(title) > 0 && length(title) < req.title_text_min_length) {
        problems.push({field: "title", code: "TITLE_TOO_SHORT", message: `the title is ${length(title)} characters, the sub wants at least ${req.title_text_min_length}`})
    }
    const titleNeeds = req.title_required_strings ?? []
    if (titleNeeds.length > 0 && !titleNeeds.some((word) => has(title, word))) {
        problems.push({field: "title", code: "TITLE_MISSING_REQUIRED_STRING", message: `the title needs one of: ${titleNeeds.join(", ")}`})
    }
    for (const word of req.title_blacklisted_strings ?? []) {
        if (has(title, word)) problems.push({field: "title", code: "TITLE_HAS_BANNED_STRING", message: `the sub doesn't allow "${word}" in titles`})
    }

    if (draft.url !== undefined) {
        const bad = urlProblems(draft.url)
        problems.push(...bad)
        if (bad.length === 0) {
            const host = new URL(draft.url).hostname.toLowerCase().replace(/^www\./, "")
            if (req.link_restriction_policy === "whitelist" && !(req.domain_whitelist ?? []).some((domain) => onDomain(host, domain))) {
                problems.push({field: "url", code: "DOMAIN_NOT_ALLOWED", message: `the sub only takes links to ${(req.domain_whitelist ?? []).join(", ")}`})
            }
            if (req.link_restriction_policy === "blacklist" && (req.domain_blacklist ?? []).some((domain) => onDomain(host, domain))) {
                problems.push({field: "url", code: "DOMAIN_NOT_ALLOWED", message: `the sub doesn't take links to ${host}`})
            }
        }
    } else if (draft.images !== undefined) {
        if (draft.images > 1 && req.gallery_min_items && draft.images < req.gallery_min_items) {
            problems.push({field: "images", code: "TOO_FEW_IMAGES", message: `galleries there need at least ${req.gallery_min_items} images`})
        }
        if (draft.images > 1 && req.gallery_max_items && draft.images > req.gallery_max_items) {
            problems.push({field: "images", code: "TOO_MANY_IMAGES", message: `galleries there take up to ${req.gallery_max_items} images`})
        }
    } else {
        // a text post
        const text = draft.text ?? ""
        const size = length(text)
        if (req.body_restriction_policy === "required" && size === 0) {
            problems.push({field: "text", code: "BODY_REQUIRED", message: "the sub wants text in the post"})
        }
        if (req.body_restriction_policy === "notAllowed" && size > 0) {
            problems.push({field: "text", code: "BODY_NOT_ALLOWED", message: "the sub only takes title only text posts"})
        }
        if (size > 0) {
            if (req.body_text_min_length && size < req.body_text_min_length) {
                problems.push({field: "text", code: "BODY_TOO_SHORT", message: `the text is ${size} characters, the sub wants at least ${req.body_text_min_length}`})
            }
            if (req.body_text_max_length && size > req.body_text_max_length) {
                problems.push({field: "text", code: "BODY_TOO_LONG", message: `the text is ${size} characters, the sub takes up to ${req.body_text_max_length}`})
            }
            const bodyNeeds = req.body_required_strings ?? []
            if (bodyNeeds.length > 0 && !bodyNeeds.some((word) => has(text, word))) {
                problems.push({field: "text", code: "BODY_MISSING_REQUIRED_STRING", message: `the text needs one of: ${bodyNeeds.join(", ")}`})
            }
            for (const word of req.body_blacklisted_strings ?? []) {
                if (has(text, word)) problems.push({field: "text", code: "BODY_HAS_BANNED_STRING", message: `the sub doesn't allow "${word}" in posts`})
            }
        }
    }

    if (req.is_flair_required && !draft.flairId && !draft.flairText) {
        problems.push({field: "flair", code: "FLAIR_REQUIRED", message: "the sub wants post flair, pick one from snooper.post.flair()"})
    }
    return problems
}
