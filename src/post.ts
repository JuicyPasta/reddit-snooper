import {readFile} from "node:fs/promises"
import {basename, extname} from "node:path"
import type {CallOptions, RedditApi} from "./api.ts"
import {ApiError, AuthError, SnooperError, ValidationError, type PostProblem} from "./errors.ts"
import {checkDraft, titleProblems, urlProblems, type CheckResult, type LinkFlair, type PostDraft, type PostRequirements, type SubredditRule} from "./checks.ts"
import {httpRequest, type Params} from "./http.ts"
import type {Comment, Fullname, Post} from "./types.ts"

// snooper.post: making posts, replying, editing, deleting, and checking a sub's requirements first.
// all of it needs a logged in account (auth with username + password or a refreshToken)

export const MAX_COMMENT = 10_000  // reddit's limit on a comment
export const MAX_GALLERY = 20

export interface PostOptions {
    /** a flair template id, from snooper.post.flair(subreddit) */
    flairId?: string
    /** flair text, for subs with text flair or an editable template */
    flairText?: string
    nsfw?: boolean
    spoiler?: boolean
    /** inbox replies, default true */
    sendReplies?: boolean
    signal?: AbortSignal
}

export interface TextPost extends PostOptions {
    title: string
    /** markdown, leave it out for a title only post */
    text?: string
}

export interface LinkPost extends PostOptions {
    title: string
    url: string
    /** post it even if the link was already posted there, otherwise you get ALREADY_SUB */
    resubmit?: boolean
}

/** a file path, the bytes (png, jpeg or gif), or the bytes with a filename / mime type */
export type Media = string | Uint8Array | {data: Uint8Array, filename?: string, mimeType?: string}

export interface ImagePost extends PostOptions {
    title: string
    image: Media
    /** how long to wait on reddit's websocket for the post id. default 30s, after that you get a PendingPost */
    websocketTimeoutMs?: number
}

export interface GalleryItem {
    image: Media
    caption?: string
    outboundUrl?: string
}

export interface GalleryPost extends PostOptions {
    title: string
    /** 1 to 20 */
    images: (Media | GalleryItem)[]
}

export interface Crosspost extends PostOptions {
    /** the post to crosspost */
    post: Post | Fullname<"t3">
    /** defaults to the original post's title */
    title?: string
}

/** what reddit made */
export interface Submitted {
    pending: false
    id: string                // abc123
    name: Fullname<"t3">      // t3_abc123
    url: string               // https://www.reddit.com/r/sub/comments/abc123/title/
    permalink: string         // /r/sub/comments/abc123/title/
}

/** reddit took the image post but didn't say what it is before the timeout. it's probably on userSubmittedPage */
export interface PendingPost {
    pending: true
    reason: "timeout" | "websocket-error" | "no-websocket"
    userSubmittedPage: string | null
}

export type ThingRef<K extends "t1" | "t3"> = (K extends "t3" ? Post : Comment) | Fullname<K>

interface SubmitReply {
    id?: string
    name?: string
    url?: string
    user_submitted_page?: string
    websocket_url?: string
}

interface Lease {
    args?: {action?: string, fields?: {name: string, value: string}[]}
    asset?: {asset_id?: string, websocket_url?: string}
}

interface MediaFile {
    data: Uint8Array
    filename: string
    mimeType: string
}

const MIME_TYPES: Record<string, string> = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif"}
const EXTENSIONS: Record<string, string> = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif"}

// 'pics', 'r/pics', '/r/pics/' -> pics. no blanks, no 'pics+gifs'
function subredditName(subreddit: string): string {
    const name = subreddit.trim().replace(/^\/?r\//i, "").replace(/\/+$/, "")
    if (!/^[A-Za-z0-9_]{2,21}$/.test(name)) {
        throw new ValidationError([{field: "subreddit", code: "BAD_SUBREDDIT", message: `can't post to ${JSON.stringify(subreddit)}, it needs one subreddit name`}])
    }
    return name
}

function fullnameOf<K extends "t1" | "t3">(thing: ThingRef<K> | string, kinds: K[]): Fullname<K> {
    const name = typeof thing === "string" ? thing : thing?.data?.name
    if (typeof name !== "string" || !kinds.some((kind) => name.startsWith(kind + "_"))) {
        throw new TypeError(`expected a ${kinds.join(" or ")} fullname (or the thing itself), got ${JSON.stringify(name ?? thing)}`)
    }
    return name as Fullname<K>
}

function submitted(reply: SubmitReply | undefined, url = reply?.url): Submitted {
    const id = reply?.id?.replace(/^t3_/, "") ?? url?.match(/\/(?:comments|gallery)\/([a-z0-9]+)/i)?.[1]
    if (!id) throw new SnooperError("reddit said the post went through but not what it is")

    const full = url ?? `https://www.reddit.com/comments/${id}/`
    let permalink = `/comments/${id}/`
    try {
        const path = new URL(full).pathname
        if (path.includes("/comments/")) permalink = path
    } catch {
        // keep the short one
    }
    return {pending: false, id, name: `t3_${id}`, url: full, permalink}
}

function sniff(data: Uint8Array): string | undefined {
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png"
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg"
    if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return "image/gif"
    return undefined
}

async function readMedia(media: Media): Promise<MediaFile> {
    const given: {data: Uint8Array, filename?: string, mimeType?: string} =
        typeof media === "string" ? {data: await readFile(media), filename: basename(media)}
        : media instanceof Uint8Array ? {data: media}
        : media
    const mimeType = given.mimeType ?? (given.filename && MIME_TYPES[extname(given.filename).toLowerCase()]) ?? sniff(given.data)
    if (!mimeType) {
        throw new TypeError(`can't tell what kind of image ${given.filename ?? "this"} is, reddit takes png, jpeg and gif (pass mimeType if it's one of those)`)
    }
    return {data: given.data, filename: given.filename ?? "image" + (EXTENSIONS[mimeType] ?? ""), mimeType}
}

// one <Tag>value</Tag> out of s3's xml errors
function xmlTag(body: unknown, tag: string): string | undefined {
    return typeof body === "string" ? body.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] : undefined
}

type Update = {type?: string, payload?: {redirect?: string}}

// reddit says where an image post ended up over a websocket, wait for one message or give up
function waitForUpdate(url: string, timeoutMs: number, signal?: AbortSignal): Promise<{update: Update} | {reason: "timeout" | "websocket-error"}> {
    return new Promise((resolve, reject) => {
        let socket: WebSocket
        try {
            socket = new WebSocket(url)
        } catch {
            return resolve({reason: "websocket-error"})
        }

        let settled = false
        const finish = (result: {update: Update} | {reason: "timeout" | "websocket-error"} | null, err?: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            socket.close()
            if (result) resolve(result)
            else reject(err)
        }
        const onAbort = () => finish(null, signal?.reason)
        const timer = setTimeout(() => finish({reason: "timeout"}), timeoutMs)
        signal?.addEventListener("abort", onAbort, {once: true})

        socket.addEventListener("message", (event) => {
            try {
                finish({update: JSON.parse(String(event.data)) as Update})
            } catch {
                // not json, keep waiting
            }
        })
        socket.addEventListener("error", () => finish({reason: "websocket-error"}))
        socket.addEventListener("close", () => finish({reason: "websocket-error"}))
    })
}

export class Poster {
    readonly #api: RedditApi

    constructor(api: RedditApi) {
        this.#api = api
    }

    /** a text (self) post */
    async text(subreddit: string, post: TextPost): Promise<Submitted> {
        const sr = this.#start(subreddit, titleProblems(post.title))
        return submitted(await this.#submit(sr, "self", post, {text: post.text ?? ""}))
    }

    /** a link post */
    async link(subreddit: string, post: LinkPost): Promise<Submitted> {
        const sr = this.#start(subreddit, [...titleProblems(post.title), ...urlProblems(post.url)])
        return submitted(await this.#submit(sr, "link", post, {url: post.url, resubmit: post.resubmit ? true : undefined}))
    }

    /**
     * an image post: uploads the image to reddit, submits it, then waits on reddit's websocket for the post.
     * if that doesn't say in time you get a PendingPost, the post is most likely still coming
     */
    async image(subreddit: string, post: ImagePost): Promise<Submitted | PendingPost> {
        const sr = this.#start(subreddit, titleProblems(post.title))
        const file = await readMedia(post.image)
        const upload = await this.#upload(file, post.signal)
        const reply = await this.#submit(sr, "image", post, {url: upload.url})

        if (reply?.id || reply?.url?.includes("/comments/")) return submitted(reply)
        const page = reply?.user_submitted_page ?? null
        if (!reply?.websocket_url) return {pending: true, reason: "no-websocket", userSubmittedPage: page}

        const result = await waitForUpdate(reply.websocket_url, post.websocketTimeoutMs ?? 30_000, post.signal)
        if ("reason" in result) return {pending: true, reason: result.reason, userSubmittedPage: page}
        if (result.update.type === "failed") throw new SnooperError(`reddit couldn't make the image post from ${file.filename} (its websocket said failed)`)
        if (!result.update.payload?.redirect) return {pending: true, reason: "websocket-error", userSubmittedPage: page}
        return submitted(undefined, result.update.payload.redirect)
    }

    /** a gallery, 1 to 20 images each with an optional caption and link */
    async gallery(subreddit: string, post: GalleryPost): Promise<Submitted> {
        const count = post.images?.length ?? 0
        const problems = titleProblems(post.title)
        if (count === 0) problems.push({field: "images", code: "TOO_FEW_IMAGES", message: "a gallery needs at least one image"})
        if (count > MAX_GALLERY) problems.push({field: "images", code: "TOO_MANY_IMAGES", message: `a gallery takes up to ${MAX_GALLERY} images, got ${count}`})
        for (const item of post.images ?? []) {
            if (typeof item === "object" && "image" in item && item.outboundUrl) problems.push(...urlProblems(item.outboundUrl))
        }
        const sr = this.#start(subreddit, problems)

        const items: {media_id: string, caption: string, outbound_url: string}[] = []
        for (const item of post.images) {
            const {image, caption, outboundUrl} = typeof item === "object" && "image" in item ? item : {image: item, caption: undefined, outboundUrl: undefined}
            const upload = await this.#upload(await readMedia(image), post.signal)
            if (!upload.assetId) throw new SnooperError("reddit's upload lease didn't come with an asset id")
            items.push({media_id: upload.assetId, caption: caption ?? "", outbound_url: outboundUrl ?? ""})
        }

        const res = await this.#api.request<{json?: {data?: SubmitReply}}>("POST", "api/submit_gallery_post.json", {
            json: {
                ...this.#postFields(sr, post),
                title: post.title,
                items: items,
                kind: "self",
                text: "",
                show_error_list: true
            },
            signal:            post.signal,
            retryServerErrors: false
        })
        return submitted(res.body?.json?.data)
    }

    /** crosspost someone's (or your own) post into another subreddit */
    async crosspost(subreddit: string, post: Crosspost): Promise<Submitted> {
        this.#needsUser()
        const original = fullnameOf<"t3">(post.post, ["t3"])
        let title = post.title ?? (typeof post.post === "object" ? post.post.data.title : undefined)
        const sr = this.#start(subreddit, title === undefined ? [] : titleProblems(title))
        if (title === undefined) {
            // only the fullname, go get the original title
            const [found] = await this.#api.info<Post>([original], {signal: post.signal})
            if (!found) throw new SnooperError(`couldn't find ${original} to crosspost (deleted, removed or private?)`)
            title = found.data.title
            this.#start(subreddit, titleProblems(title))
        }
        return submitted(await this.#submit(sr, "crosspost", {...post, title}, {crosspost_fullname: original}))
    }

    /** reply to a post or a comment, gives back the new comment */
    async reply(to: ThingRef<"t1"> | ThingRef<"t3">, text: string, options: CallOptions = {}): Promise<Comment> {
        this.#needsUser()
        const thing = fullnameOf<"t1" | "t3">(to, ["t1", "t3"])
        this.#textCheck(text)
        return this.#thing<Comment>("api/comment", {api_type: "json", thing_id: thing, text}, options)
    }

    /** edit your own comment or text post, gives back the edited thing */
    edit(thing: ThingRef<"t3">, text: string, options?: CallOptions): Promise<Post>
    edit(thing: ThingRef<"t1">, text: string, options?: CallOptions): Promise<Comment>
    async edit(thing: ThingRef<"t1"> | ThingRef<"t3">, text: string, options: CallOptions = {}): Promise<Post | Comment> {
        this.#needsUser()
        const name = fullnameOf<"t1" | "t3">(thing, ["t1", "t3"])
        this.#textCheck(text)
        return this.#thing<Post | Comment>("api/editusertext", {api_type: "json", thing_id: name, text}, options)
    }

    /** delete your own post or comment */
    async delete(thing: ThingRef<"t1"> | ThingRef<"t3">, options: CallOptions = {}): Promise<void> {
        this.#needsUser()
        const name = fullnameOf<"t1" | "t3">(thing, ["t1", "t3"])
        await this.#api.request("POST", "api/del", {form: {id: name}, signal: options.signal, priority: options.priority})
    }

    /**
     * a private message to a user, or to a subreddit's moderators when `to` is "r/subreddit" (modmail).
     * reddit doesn't send the message back, so this resolves once it's sent
     */
    async message(to: string, subject: string, text: string, options: CallOptions = {}): Promise<void> {
        this.#needsUser()
        const raw = to.trim()
        const recipient = /^\/?r\//i.test(raw) ? "/r/" + subredditName(raw) : raw.replace(/^\/?u(ser)?\//i, "")
        if (!/^(\/r\/)?[A-Za-z0-9_-]{2,21}$/.test(recipient)) throw new TypeError(`${JSON.stringify(to)} isn't a username or r/subreddit`)
        const length = [...subject.trim()].length
        if (length === 0) throw new ValidationError([{field: "title", code: "TITLE_REQUIRED", message: "a message needs a subject"}])
        if (length > 100) throw new ValidationError([{field: "title", code: "TITLE_TOO_LONG", message: `the subject is ${length} characters, the max is 100`}])
        this.#textCheck(text)
        await this.#api.request("POST", "api/compose", {
            form: {api_type: "json", to: recipient, subject: subject.trim(), text},
            signal: options.signal, priority: options.priority, retryServerErrors: false
        })
    }

    /** a sub's post requirements: title length, required flair, banned words, allowed domains... */
    async requirements(subreddit: string, options: CallOptions = {}): Promise<PostRequirements> {
        this.#needsUser()
        return this.#api.get<PostRequirements>(`api/v1/${subredditName(subreddit)}/post_requirements`, {}, options)
    }

    /** a sub's post flair templates, pass one's id as flairId */
    async flair(subreddit: string, options: CallOptions = {}): Promise<LinkFlair[]> {
        this.#needsUser()
        const body = await this.#api.get<LinkFlair[]>(`r/${subredditName(subreddit)}/api/link_flair_v2`, {}, options)
        return Array.isArray(body) ? body : []
    }

    /** a sub's rules, read the self promotion ones before posting your own stuff */
    async rules(subreddit: string, options: CallOptions = {}): Promise<SubredditRule[]> {
        this.#needsUser()
        const body = await this.#api.get<{rules?: SubredditRule[]}>(`r/${subredditName(subreddit)}/about/rules`, {}, options)
        return body?.rules ?? []
    }

    /** checks a draft against the sub's post requirements without posting anything */
    async check(subreddit: string, draft: PostDraft, options: CallOptions = {}): Promise<CheckResult> {
        const requirements = await this.requirements(subreddit, options)
        const problems = checkDraft(draft, requirements)
        return {ok: problems.length === 0, problems, requirements}
    }

    #needsUser(): void {
        if (!this.#api.hasUser) {
            throw new AuthError("posting needs a logged in account: auth with a username + password or a refreshToken (see the README)")
        }
    }

    // everything that can be checked without asking reddit, before asking reddit anything
    #start(subreddit: string, problems: PostProblem[]): string {
        this.#needsUser()
        const sr = subredditName(subreddit)
        if (problems.length > 0) throw new ValidationError(problems)
        return sr
    }

    #textCheck(text: string): void {
        const length = [...(text ?? "")].length
        if (length === 0) throw new ValidationError([{field: "text", code: "BODY_REQUIRED", message: "the text can't be empty"}])
        if (length > MAX_COMMENT) throw new ValidationError([{field: "text", code: "BODY_TOO_LONG", message: `the text is ${length} characters, the max is ${MAX_COMMENT}`}])
    }

    #postFields(sr: string, post: PostOptions): Params {
        return {
            api_type:           "json",
            sr:                 sr,
            nsfw:               post.nsfw ?? false,
            spoiler:            post.spoiler ?? false,
            sendreplies:        post.sendReplies ?? true,
            flair_id:           post.flairId,
            flair_text:         post.flairText,
            // reddit checks the sub's post requirements and says why instead of letting it get removed later
            validate_on_submit: true
        }
    }

    async #submit(sr: string, kind: string, post: PostOptions & {title: string}, fields: Params): Promise<SubmitReply | undefined> {
        const res = await this.#api.request<{json?: {data?: SubmitReply}}>("POST", "api/submit", {
            form:              {...this.#postFields(sr, post), kind, title: post.title, ...fields},
            signal:            post.signal,
            // a 5xx might still have made the post, don't make it twice
            retryServerErrors: false
        })
        return res.body?.json?.data
    }

    async #thing<T>(path: string, form: Params, options: CallOptions): Promise<T> {
        const res = await this.#api.request<{json?: {data?: {things?: T[]}}}>("POST", path, {
            form, signal: options.signal, priority: options.priority, retryServerErrors: false
        })
        const thing = res.body?.json?.data?.things?.[0]
        if (!thing) throw new SnooperError(`unexpected response from reddit for POST /${path} (no thing in it)`)
        return thing
    }

    // reddit's media upload: ask for a lease, post the file to the s3 form it describes
    async #upload(file: MediaFile, signal?: AbortSignal): Promise<{url: string, assetId: string | undefined}> {
        const path = "api/media/asset.json"
        const lease = await this.#api.post<Lease>(path, {filepath: file.filename, mimetype: file.mimeType}, {signal})
        const fields = lease?.args?.fields
        if (!lease?.args?.action || !Array.isArray(fields)) throw new SnooperError(`unexpected response from reddit for POST /${path} (no upload lease)`)

        // the action is protocol relative (//reddit-uploaded-media.s3-accelerate.amazonaws.com)
        const action = new URL(lease.args.action, this.#api.url(path, "POST")).toString().replace(/\/+$/, "")
        const form = new FormData()
        for (const field of fields) form.append(field.name, field.value)
        form.append("file", new Blob([new Uint8Array(file.data)], {type: file.mimeType}), file.filename) // s3 wants the file last

        let res
        try {
            res = await httpRequest({url: action, method: "POST", headers: {}, multipart: form, signal})
        } catch (err) {
            if (signal?.aborted) throw signal.reason
            throw new SnooperError(`uploading ${file.filename} to reddit failed: ${(err as Error).message}`, {cause: err})
        }
        if (res.status < 200 || res.status >= 300) {
            const why = [xmlTag(res.body, "Code"), xmlTag(res.body, "Message")].filter(Boolean).join(": ")
            throw new ApiError(`uploading ${file.filename} to reddit failed (${res.status})${why ? ": " + why : ""}`, {status: res.status, method: "POST", path: action, body: res.body})
        }

        const key = fields.find((field) => field.name === "key")?.value
        if (!key) throw new SnooperError("reddit's upload lease didn't have a key in it")
        return {url: `${action}/${key}`, assetId: lease.asset?.asset_id}
    }
}
