import {RedditApi, type Auth, type SnooperOptions, type UserAuth} from "./api.ts"
import {Archive, type ArchiveOptions} from "./archive.ts"
import {Poster} from "./post.ts"
import {Reader} from "./read.ts"
import {Watch} from "./watch.ts"

/** what snooper.post is when auth can't post: typescript stops you here instead of reddit stopping you later */
export interface PostingNeedsAUser {
    readonly "snooper.post needs auth with a username + password or a refreshToken": never
}

// generic over the auth you pass, so snooper.post only typechecks when you're logged in as an account.
// annotate with Snooper<UserAuth> (or let it infer) to keep posting, a plain Snooper can't post
export class Snooper<A extends Auth | undefined = Auth | undefined> {
    readonly api: RedditApi
    readonly watch: Watch
    readonly read: Reader
    readonly post: A extends UserAuth ? Poster : PostingNeedsAUser
    readonly #archiveOptions: ArchiveOptions | undefined
    #archive: Archive | undefined

    constructor(options: SnooperOptions<A> & {archive?: ArchiveOptions} = {}) {
        this.api = new RedditApi(options)
        this.watch = new Watch(this.api) // watchers share the api's token and rate limit
        this.read = new Reader(this.api)
        // always there at runtime (it throws an AuthError before any request without a user), only the type hides it
        this.post = new Poster(this.api) as Snooper<A>["post"]
        this.#archiveOptions = options.archive
    }

    /** reading through the Arctic Shift archive, no keys needed (see archive.ts). made the first time you use it */
    get archive(): Archive {
        this.#archive ??= new Archive({userAgent: this.api.userAgent, ...this.#archiveOptions})
        return this.#archive
    }
}
