// everything snooper throws is a SnooperError, so one instanceof check catches all of it

export class SnooperError extends Error {
    override name = "SnooperError"
}

// no credentials, or reddit turned them down. retrying won't help
export class AuthError extends SnooperError {
    override name = "AuthError"
}

// reddit's json.errors, ex: ["THREAD_LOCKED", "that thread is locked", "parent"]
export type RedditErrorTuple = [code: string, message: string, field?: string]

export interface ApiErrorDetails {
    status: number
    method: string
    path: string
    body?: unknown
    errors?: RedditErrorTuple[]
}

// reddit answered, but not with what we asked for
export class ApiError extends SnooperError {
    override name = "ApiError"
    readonly status: number
    readonly method: string
    readonly path: string
    readonly body: unknown
    readonly errors: RedditErrorTuple[]

    constructor(message: string, details: ApiErrorDetails, options?: ErrorOptions) {
        super(message, options)
        this.status = details.status
        this.method = details.method
        this.path = details.path
        this.body = details.body
        this.errors = details.errors ?? []
    }
}

// the codes reddit puts in json.errors, the ones that come up when posting. anything else still comes through as a string
export type RedditErrorCode =
    | "SUBREDDIT_NOEXIST"      // that subreddit doesn't exist
    | "SUBREDDIT_NOTALLOWED"   // you aren't allowed to post there
    | "SUBREDDIT_REQUIRED"
    | "BANNED_FROM_SUBREDDIT"
    | "NO_SELFS"               // that subreddit doesn't allow text posts
    | "NO_LINKS"               // that subreddit only allows text posts
    | "NO_URL"
    | "BAD_URL"                // you should check that url
    | "DOMAIN_BANNED"
    | "ALREADY_SUB"            // that link has already been submitted (pass resubmit: true)
    | "NO_TEXT"                // a title (or comment) is missing
    | "TOO_LONG"               // field says what, title or text
    | "THREAD_LOCKED"
    | "TOO_OLD"                // archived, too late to reply
    | "DELETED_COMMENT"
    | "DELETED_LINK"
    | "NOT_AUTHOR"             // editing or deleting something that isn't yours
    | "USER_REQUIRED"
    | "IN_TIMEOUT"             // the account is suspended
    | "INVALID_OPTION"
    | "SUBMIT_VALIDATION_FLAIR_REQUIRED" // newer post requirements come back as SUBMIT_VALIDATION_*
    | (string & {})

// reddit answered 200 but said no in json.errors (the first one is code/field, all of them are in errors)
export class RedditError extends ApiError {
    override name = "RedditError"
    readonly code: RedditErrorCode
    readonly field: string | null

    constructor(message: string, details: ApiErrorDetails & {errors: RedditErrorTuple[]}, options?: ErrorOptions) {
        super(message, details, options)
        this.code = details.errors[0]?.[0] ?? "UNKNOWN"
        this.field = details.errors[0]?.[2] ?? null
    }
}

// a draft that reddit would turn down (or a sub's post requirements would remove), caught before sending anything
export interface PostProblem {
    field: "title" | "text" | "url" | "flair" | "images" | "subreddit"
    code:
        | "TITLE_REQUIRED" | "TITLE_TOO_LONG" | "TITLE_TOO_SHORT" | "TITLE_MISSING_REQUIRED_STRING" | "TITLE_HAS_BANNED_STRING"
        | "BODY_REQUIRED" | "BODY_NOT_ALLOWED" | "BODY_TOO_LONG" | "BODY_TOO_SHORT" | "BODY_MISSING_REQUIRED_STRING" | "BODY_HAS_BANNED_STRING"
        | "FLAIR_REQUIRED" | "BAD_URL" | "DOMAIN_NOT_ALLOWED" | "TOO_FEW_IMAGES" | "TOO_MANY_IMAGES" | "BAD_SUBREDDIT"
    message: string
}

export class ValidationError extends SnooperError {
    override name = "ValidationError"
    readonly problems: PostProblem[]

    constructor(problems: PostProblem[]) {
        super(problems.map((problem) => problem.message).join(", "))
        this.problems = problems
    }
}

// a 429 we ran out of retries on, or "you are doing that too much" on a post/comment
export class RateLimitError extends ApiError {
    override name = "RateLimitError"
    readonly retryAfterMs: number

    constructor(message: string, details: ApiErrorDetails & {retryAfterMs: number}, options?: ErrorOptions) {
        super(message, details, options)
        this.retryAfterMs = details.retryAfterMs
    }
}

// worth trying again later: network trouble, reddit having a bad time, rate limits.
// auth problems and 4xx (missing or private subreddit...) won't fix themselves
export function isTransient(err: unknown): boolean {
    if (err instanceof RateLimitError) return true
    if (err instanceof ApiError) return err.status >= 500
    return !(err instanceof AuthError)
}
