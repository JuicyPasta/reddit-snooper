// makes a text post with flair, after reading the sub's rules and checking its post requirements
// REDDIT_APP_ID=... REDDIT_APP_SECRET=... REDDIT_REFRESH_TOKEN=... node examples/text-post-with-flair.ts test "a title" "flair text"

import {RateLimitError, RedditError, Snooper, ValidationError} from "../src/index.ts" // in your project: from "reddit-snooper"

const [subreddit = "test", title = "testing reddit-snooper", flairText] = process.argv.slice(2)

const snooper = new Snooper({
    // a refresh token, see "Getting a refresh token" in the README. installed apps leave the secret blank
    auth: {
        appId:        process.env.REDDIT_APP_ID!,
        appSecret:    process.env.REDDIT_APP_SECRET ?? "",
        refreshToken: process.env.REDDIT_REFRESH_TOKEN!
    },
    userAgent: "node:text-post-example:v2.0.0 (by /u/your_username)"
})

const text = "posted with [reddit-snooper](https://github.com/JuicyPasta/reddit-snooper)"

// read these, the self promotion ones especially
for (const rule of await snooper.post.rules(subreddit)) console.log("rule: " + rule.short_name)

// flair templates have ids, pick one by its text
const flairs = await snooper.post.flair(subreddit)
const flair = flairText ? flairs.find((f) => f.text.toLowerCase() === flairText.toLowerCase()) : undefined
if (flairText && !flair) {
    console.error(`no flair called ${flairText}, there's: ${flairs.map((f) => f.text).join(", ")}`)
    process.exit(1)
}

// the sub's post requirements, so automod doesn't eat it
const {ok, problems} = await snooper.post.check(subreddit, {title, text, flairId: flair?.id})
if (!ok) {
    for (const problem of problems) console.error(problem.message)
    process.exit(1)
}

try {
    const post = await snooper.post.text(subreddit, {title, text, flairId: flair?.id})
    console.log("posted: " + post.url)
} catch (err) {
    if (err instanceof RateLimitError) {
        console.error(`reddit wants a break, try again in ${Math.ceil(err.retryAfterMs / 60_000)} minutes`)
    } else if (err instanceof RedditError) {
        console.error(`reddit said no (${err.code}): ${err.message}`)
    } else if (err instanceof ValidationError) {
        console.error(err.problems)
    } else {
        throw err
    }
}
