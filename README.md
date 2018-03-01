# Reddit-Snooper - Reddit bots and agents for Nodejs

[![npm](https://img.shields.io/npm/v/reddit-snooper.svg)](https://www.npmjs.com/package/reddit-snooper)
[![test](https://github.com/JuicyPasta/reddit-snooper/actions/workflows/test.yml/badge.svg)](https://github.com/JuicyPasta/reddit-snooper/actions/workflows/test.yml)


## Simple to use
Reddit-snooper is designed to be a simple but powerful interface to talk to Reddit. Reddit represents all of its objects in JSON natively which makes javascript a good choice for building a bot. It's written in TypeScript now, so you get types for all of it too.

``` ts
for await (const comment of snooper.watch.comments('all')) {
    console.log('/u/' + comment.data.author + ' posted a comment: ' + comment.data.body)
    await snooper.api.post(...) // leave a reply
}
```

There's a command line tool and an MCP server in here too, so an agent (Claude or whatever you use) can read threads, find people asking for things and answer them, with guard rails on the answering part. Reading works with no API keys at all.

``` bash
reddit-snooper find fearofflying --terms turbulence --since 30d --text
reddit-snooper thread https://www.reddit.com/r/redditdev/comments/1oug31u/ --text
```


## Table of Contents
- [Setup and Configuration](#setup-and-configuration)
- [What needs credentials](#what-needs-credentials)
- [Watcher](#reddit-watcher-snooperwatch)
- [How the sitewide watchers work](#how-the-sitewide-watchers-work)
- [Reading](#reading-snooperread)
- [Reading without API keys](#reading-without-api-keys-snooperarchive)
- [Finding people asking for something](#finding-people-asking-for-something)
- [Posting](#posting-snooperpost)
- [The command line tool](#the-command-line-tool)
- [Agents (MCP server)](#agents-mcp-server)
- [Guard rails for writing](#guard-rails-for-writing)
- [Credentials for the command and the server](#credentials-for-the-command-and-the-server)
- [Getting a refresh token](#getting-a-refresh-token)
- [Api](#reddit-api-snooperapi)
- [Upgrading from 2.1](#upgrading-from-21)
- [Upgrading from 1.x](#upgrading-from-1x)

## Setup and Configuration
### Installing reddit-snooper
``` bash
npm install reddit-snooper --save
```
Needs node 22 or newer (it uses the built in fetch, no other dependencies). Types are included and it works with both `import` and `require`.

### Library usage and configuration
``` ts
import {Snooper} from 'reddit-snooper' // or const {Snooper} = require('reddit-snooper')

const snooper = new Snooper({
    // appId and appSecret are enough for snooper.watch,
    // username and password (or a refreshToken) are only needed when your bot acts as a user (posting, voting, etc.)
    auth: {
        appId: 'reddit api app id',
        appSecret: 'reddit api secret',
        username: 'reddit_username',
        password: 'reddit password'
        // or instead of username and password: refreshToken: '...'
    },
    userAgent: 'node:my-bot:v1.0.0 (by /u/your_username)', // OPTIONAL but reddit wants one in this format

    retryRateLimitedActions: true, // automatically handles condition when reddit says 'you are doing this too much'
    requestsPerMinute: 90 // api requests will be spread out in order to play nicely with Reddit (it allows 100)
})
```

### API setup
All you need to get up and running is obtain an appId and an appSecret. Both can be created on the [Reddit app console](https://www.reddit.com/prefs/apps)
1. Create (or log into) a reddit account
2. Navigate to the [authorized applications console](https://www.reddit.com/prefs/apps)
3. Select 'create another app...' at the bottom
4. Fill in the name, description and click on 'script', put in anything for the redirect uri, it's not needed and you can change it later if you want to
5. Copy down the 'secret' that is your appSecret, the string under the name of your app is your appId
6. Use these values and your credentials to configure the snooper

Since November 2025 Reddit doesn't hand out keys on its own anymore. New apps need their approval first ([the request form](https://support.reddithelp.com/hc/en-us/requests/new?ticket_form_id=14868593862164), under their Responsible Builder Policy), and a lot of requests get turned down or never answered. Apps and tokens made before that still work. Without keys you can still read just about everything through the archive, see [Reading without API keys](#reading-without-api-keys-snooperarchive).

### What needs credentials
Reddit wants OAuth for pretty much everything now, caps each app at about 100 requests a minute and blocks logged out or generic looking clients a lot more than it used to.

- watchers just need an appId and appSecret, snooper gets an app only token and watches through oauth.reddit.com. With no `auth` at all it falls back to the public .json pages (10 requests a minute), but Reddit blocks most of that traffic now and you'll get a 403 "blocked by network security" error.
- posting and anything else that acts as your bot (commenting, voting, /api/v1/me, etc.) needs a logged in account too: a `refreshToken` ([how](#getting-a-refresh-token)), or username and password on a 'script' app. GETs without any credentials go to the public .json pages like the watchers do.
- set your own userAgent, something like `node:my-bot:v1.0.0 (by /u/your_username)`. The default one just says reddit-snooper.

Snooper spaces requests out to stay under `requestsPerMinute`, reads Reddit's `x-ratelimit-*` headers and waits out 429s on its own. Watchers wait in line behind your own calls, so a busy watcher can't hold up your bot's replies.


## Reddit Watcher (snooper.watch)
Reddit watchers trigger when new things happen on the website,
Right now you can watch for:
- new comments across the website or on a specific subreddit
- new posts across the website or on a specific subreddit
- new posts on a user's multi subreddit
- new posts reaching the first x spots of different listings (hot, rising, controversial, top) across the website or subreddit

Subreddits can be combined like `'pics+gifs'`.

Every watcher works two ways, use whichever you like: `for await` over it, or `.on('item', ...)` like an event emitter. It starts when you start looping or add an 'item' listener. It stops when you `break` out of the loop, call `.close()`, or abort the `signal` you gave it. New posts and comments come out oldest first.

Errors that might fix themselves (reddit having a bad time, rate limits) get emitted on 'error' and retried with backoff. Ones that won't (the subreddit doesn't exist or is private, bad credentials) stop the watcher: the loop throws, or you get an 'error' event.

notify when a new comment is posted
``` ts
for await (const comment of snooper.watch.comments('subreddit')) { // blank argument or 'all' looks at the entire website
    // comment is a object containing all comment data
    console.log('comment was posted by: ' + comment.data.author)
    console.log('contents ' + comment.data.body)
    // or
    console.log(comment)
}
```

notify when a new post is posted (event style)
``` ts
snooper.watch.posts('subreddit') // blank argument or 'all' looks at the entire website
    .on('item', (post) => {
        console.log('post was posted by: ' + post.data.author)
        console.log(post)
    })
    .on('error', console.error)
```

notify when a new post reaches a specific listing (eg. the front page)
``` ts
snooper.watch.listing('subreddit', { // 'all' for r/all, blank for the front page
    sort: 'top', // 'hot' OR 'rising' OR 'controversial' OR 'top'
    time: 'day', // top and controversial only: 'hour' OR 'day' OR 'week' OR 'month' OR 'year' OR 'all'
    limit: 50 // how many posts you want to watch? if any of these spots get overtaken by a new post you hear about it, 50 is 2 pages
})
    .on('item', (post) => console.log('new item in listing ' + post.data.title))
    .on('error', console.error)
```

notify when a new post is posted (on a user's multi subreddit)
``` ts
for await (const post of snooper.watch.multi('username', 'multi')) {
    console.log('post was posted by: ' + post.data.author)
}
```

stop it, and pick up where you left off next time
``` ts
const stop = new AbortController()
const watcher = snooper.watch.comments('all', {
    signal: stop.signal,                   // stop.abort() ends the for await loop (watcher.close() works too)
    startAfter: fs.readFileSync('cursor', 'utf8'), // instead of starting at whatever is newest
    pollInterval: 1000                     // ms to wait between polls once it's caught up
})
watcher.on('warning', (warning) => console.warn(warning.message))

for await (const comment of watcher) {
    // ...
}
if (watcher.cursor) fs.writeFileSync('cursor', watcher.cursor)
```

Warnings aren't errors, nothing stopped: `'missed-items'` when a subreddit's listing moved faster than snooper could page back (reddit only keeps ~1000), `'behind'` when a sitewide watcher is minutes behind reddit, and `'skipped-ids'` when it jumped a hole (see below).

### How the sitewide watchers work
In 1.x, watching all of reddit meant polling /r/all/new over and over, paging back through up to 1000 posts each time and hoping nothing fell off the end. Now `posts('all')` and `comments('all')` just count. Reddit ids are base 36 numbers that go up by one for every post (t3_) and comment (t1_), and /api/info takes 100 of them at a time, so the watcher asks for the next 100 ids, hands out whatever comes back in id order, and moves on.

- it starts at the newest item on /r/all/new (or /r/all/comments), or at your `startAfter`
- deleted, removed and spam stuff (and anything in private or quarantined subs) never comes back from /api/info. An id that's missing next to brand new ones gets asked for a few more times in case it's just late (`lateRetries`, default 3), then it's skipped
- a batch that ends in a run of missing ids (or in stuff from the last 30 seconds) means it caught up with reddit, so it waits (5s for posts, 1s for comments) before asking again. One deleted post at the end of a batch doesn't count, it keeps going
- when whole batches come back empty it sends a few probe ids further ahead to tell a hole from the end, and jumps the hole instead of reading through it 100 ids at a time
- falling behind doesn't lose anything, ids don't expire like a listing does
- it sees subs that opt out of r/all too, which the old way never did

Reddit makes about 1,000 post ids and 7,000 comment ids a minute (going by how fast the ids have been climbing, spam included). That's ~12 requests a minute for the post watcher and ~70 for the comment watcher, which is why `requestsPerMinute` defaults to 90 now. If your bot is busy with other calls the comment watcher falls behind and tells you so.

A specific subreddit still polls its own /new or /comments listing. Walking every id on reddit to keep the handful from one sub would cost as much as watching everything.

Heads up: the id walking has only been run against the fake reddit in test/ so far, I don't have API access to try it on the real thing yet.

### examples (full programs in the examples folder)
#### unexpected factorial bot
``` ts
for await (const comment of snooper.watch.comments('all')) {
    // only reply if the comment contains a factorial
    const match = comment.data.body.match(/\b([0-9]{1,3})!/)
    if (!match) continue

    // post a reply, if you have retryRateLimitedActions set to true this comment will make
    // it through even if it takes 10+ minutes ('you are doing this too much!') otherwise
    // you get a RateLimitError
    snooper.post.reply(comment, match[0] + ' = ' + factorial(Number(match[1])))
        .then(() => console.log('just replied to comment: ' + comment.data.name), console.error)
}
```

#### RemindMe! bot
```ts
// also coming soon, this is really easy to implement with setTimeout
```

#### download all gifs that make it to the front 2 pages of top on r/gifs
this is different than just downloading the front 2 pages since it also triggers an event when the front 2 pages change
``` ts
snooper.watch.listing('gifs', {
    sort: 'top', time: 'day', // look at the top posts of the day
    limit: 50 // 2 pages (25 per page)
})
.on('item', (post) => {
    const urlmatch = post.data.url.match(/\.([a-zA-Z0-9]+)$/)

    // filter out stickied posts
    if (!post.data.stickied && urlmatch) {
       download(post.data.url, './gifs/' + post.data.title.replace(/[^\w\- ]/g, '') + urlmatch[0]) // little fetch helper, see examples/
    }
})
```

#### download all pics that are posted to r/pics
``` ts
for await (const post of snooper.watch.posts('pics')) {
    // make sure there is an image link
    const urlmatch = post.data.url.match(/\.([a-zA-Z]+)$/)
    if (!post.data.is_self && urlmatch) {
        await download(post.data.url, 'pics/' + post.data.title.replace(/[^\w\- ]/g, '') + urlmatch[0])
    }
}
```

The examples read credentials from `REDDIT_APP_ID`, `REDDIT_APP_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD` and `REDDIT_REFRESH_TOKEN`, and run straight through node: `node examples/new-pic-downloader.ts`.


## Reading (snooper.read)
The reading you'd do by hand on reddit, through reddit's api. App only auth (appId and appSecret) covers all of it except `me()` and the inbox.

``` ts
const {post, comments} = await snooper.read.thread('t3_abc123', {limit: 200, depth: 10}) // comments come as reddit's tree
const one = await snooper.read.thread('abc123', {comment: 't1_xyz', context: 3})         // starting at a comment

await snooper.read.search('turbulence app', {subreddit: 'fearofflying', sort: 'new', time: 'month'}) // no subreddit: all of reddit
await snooper.read.listing('LearnJapanese', {sort: 'top', time: 'week'})
await snooper.read.about('AskNYC')                 // subscribers, description
await snooper.read.rules('AskNYC')                 // read the self promotion one
await snooper.read.wiki('LearnJapanese', 'faq')    // and wikiPages('LearnJapanese')
const {about, recent} = await snooper.read.user('spez')

// as your account
const me = await snooper.read.me()
const unread = await snooper.read.inbox()          // replies to you and messages
await snooper.read.markRead(unread.map((item) => item.data.name))
```


## Reading without API keys (snooper.archive)
No keys, or waiting on reddit to approve your app? [Arctic Shift](https://arctic-shift.photon-reddit.com) is a public archive of reddit that keeps up within minutes, and snooper can read through it. It's how the command line tool reads when it has no keys.

``` ts
const archive = snooper.archive // or new Archive() on its own

await archive.posts({subreddit: 'fearofflying', query: 'turbulence', after: '30d'})
await archive.allPosts({subreddit: 'fearofflying', after: '30d'})  // the whole window, paged back, up to max (2000)
await archive.comments({subreddit: 'Zepbound', body: 'shotsy', after: '90d'})
await archive.comments({post: 't3_1oug31u'})                    // one thread's comments, flat
await archive.tree('1oug31u')                                    // or as a tree, same shape reddit sends
await archive.byId(['t3_1oug31u', 't1_abc'])
await archive.rules(['LearnJapanese', 'fearofflying'])
await archive.ruleSnapshots(['LearnJapanese', 'AskNYC'])         // the same with retrieved_on, null where it has none
await archive.subreddit('AskNYC')                                // subscribers, the sidebar and such
await archive.wiki('LearnJapanese', 'faq')
```

`after` and `before` take a Date, an ISO date, unix seconds, or how long ago: `'30d'`, `'12h'`, `'2w'`.

Things to know about it:
- scores and comment counts are from when it saw the post, usually a few minutes after it went up. Stuff deleted after that is still in it, and a lock or a removal after that doesn't show, so open a thread on reddit before you reply to it
- the copy's own `archived` is almost always false for the same reason, so snooper calls a post archived once it's over 180 days old (reddit's cutoff, a few subs turn it off)
- its wiki, rules and sidebar copies can be a year old, `retrieved_on` says when it took them. Some subs it has no rules for at all: `ruleSnapshots` says `null` there, which isn't the same as no rules, so read the sidebar (`subreddit`)
- when it's busy it says "Timeout. Maybe slow down a bit" (a 422), and word searches on big subreddits time out the same way. Snooper waits 5s, 10s, 20s and then a whole minute, trying again after each (a 429 waits until its window resets instead, up to a minute). The last wait is long because the archive has bad minutes, and most of what failed after 20s went through a minute later. A call stops retrying once it's taken 2.5 minutes, so the worst case is about 3.5 minutes and an `ApiError`. `retryBaseMs` and `retryBudgetMs` change that. Pulling the window with `allPosts` and filtering it yourself works better on busy subs, that's what `find` does
- it's someone's free service, so snooper keeps to 30 requests a minute (`requestsPerMinute`). Pass `sharedLimitDir` and every process using that folder keeps to it together: they book their turns in a small file there (`archive-limit.json`, plus a lock file that lives for a few milliseconds). A lock left by a process that crashed gets cleared, so it can't wedge the rest. The command line tool and the mcp server do this with their config folder, so three agents and two mcp servers reading at once still add up to 30 a minute


## Finding people asking for something
"Is there an app that...", "any good tools for...", "what do you all use to track...". `findRequests` reads a few subreddits, scores each post on how clearly it's asking for something and whether it's about your terms, and drops threads you can't answer anyway (locked, removed, or over 6 months old so reddit archived them).

``` ts
import {findRequests} from 'reddit-snooper'

const {candidates} = await findRequests({
    name: 'archive',
    searchPosts: (sub, term, since, limit) => archive.posts({subreddit: sub, query: term, after: since, limit}),
    scan: (sub, since, max) => archive.allPosts({subreddit: sub, after: since, max}) // optional, reads each sub once
}, {subreddits: ['fearofflying', 'flying'], terms: ['turbulence', 'bumpy'], since: '30d'})

for (const c of candidates) console.log(c.requestScore, c.title, c.url, c.phrases) // phrases: ['is there an app', ...]
```

`requestScore` is how clearly it asks, 4 is a clear ask (`minScore`). `score` is still the post's upvotes like everywhere else. The title counts more than the text, an app, tool, site, game, resource or place all count as the thing being asked for, and a few things don't count as asking: "I'd recommend the app", food questions that just happen to say "does anyone have", and launch posts. Those last ones get `maker: true` and score 0 ("[Dev]" or a price in the title, "I made", "I'm the solo dev", a store link with any of that, "would love your feedback"...).

A post has to mention one of your terms, as whole words with a plural counting ("app" finds "Apps", "uv index" finds "UV-index"); a Japanese, Chinese or Korean term counts anywhere in the text, since those don't put spaces between words. Terms are a blunt gate though: "how do you guys track when you eat out" doesn't say "calorie app". `termsOptional: true` lets a clear ask through without them (the terms still add to the score), and no terms at all scores on the asking alone.

A busy sub can have more posts in the window than `maxScan` (2000): then its entry in `searched` has `capped: true` and `oldest`, how far back it actually got, so raise `maxScan` or shorten `since`. If the archive stops answering partway, the posts it already read still get scored, and that entry has `failed: true` and `oldest` too (`errors` says why). `onProgress` gets a call per page if you want to show it. Or just `reddit-snooper find`, below. If you answer with your own thing, say you made it.


## Posting (snooper.post)
Posting needs your bot logged in as an actual account: `auth` with a `refreshToken` (or username and password). With app only auth TypeScript won't even let you touch `snooper.post`, and in plain js it throws an `AuthError` before sending anything.

``` ts
const snooper = new Snooper({
    auth: {appId: 'reddit api app id', appSecret: 'reddit api secret', refreshToken: 'see below'},
    userAgent: 'node:my-bot:v1.0.0 (by /u/your_username)'
})

// a text post with flair
const post = await snooper.post.text('LearnJapanese', {
    title: 'I made a game for learning kanji compounds',
    text: 'markdown goes here',
    flairId: '...' // from snooper.post.flair('LearnJapanese')
})
console.log(post.url) // https://www.reddit.com/r/LearnJapanese/comments/abc123/i_made_a_game.../

await snooper.post.link('subreddit', {title, url})                // resubmit: true if it's been posted there before
await snooper.post.image('subreddit', {title, image: './pic.png'}) // a path or a Buffer, png jpeg or gif
await snooper.post.gallery('subreddit', {title, images: ['./1.png', {image: './2.png', caption: 'the menu'}]})
await snooper.post.crosspost('subreddit', {post: 't3_abc123'})     // keeps the original title unless you give it one

// all of those take flairId, flairText, nsfw, spoiler and sendReplies (default true)

const reply = await snooper.post.reply(post or comment or 't3_abc123', 'thanks for trying it')
await snooper.post.edit(reply, 'thanks for trying it!')
await snooper.post.delete(reply)
```

You get back `{id, name, url, permalink}`. Image posts take a few steps on reddit's side: snooper asks reddit where to upload, uploads the file there, submits the post, then waits on a websocket for reddit to say what the post turned into. If that takes longer than `websocketTimeoutMs` (30s) you get `{pending: true, userSubmittedPage}` instead, and the post usually shows up on your profile a little later.

Posts, replies and edits don't get retried after a 5xx or a dropped connection. Reddit might have made the post before it fell over, and I'd rather it fail than post twice.

### Before you post
Subs remove a lot of posts on their own: no flair, a missing tag in the title, a link to the wrong site. Check first:

``` ts
const rules = await snooper.post.rules('LearnJapanese') // read the self promotion one
const flair = await snooper.post.flair('LearnJapanese') // [{id, text, ...}]

const {ok, problems} = await snooper.post.check('LearnJapanese', {title, text, flairId})
if (!ok) console.log(problems) // [{field: 'flair', code: 'FLAIR_REQUIRED', message: 'the sub wants post flair...'}]
```

`check` goes through the sub's post requirements (title length, words it needs or bans in the title and text, required flair, title only subs, which sites you can link, gallery sizes) without posting anything. Every post also gets a quick check before snooper asks reddit anything: title there and under 300 characters (characters, not bytes, so a Japanese title gets all 300), a real url, 1 to 20 gallery images. Those throw a `ValidationError`.

### When reddit says no
``` ts
import {RateLimitError, RedditError, ValidationError} from 'reddit-snooper'

try {
    await snooper.post.link('subreddit', {title, url})
} catch (err) {
    if (err instanceof RateLimitError) {
        // 'you are doing that too much', err.retryAfterMs is how long. or set retryRateLimitedActions and it waits for you
    } else if (err instanceof RedditError) {
        // err.code is reddit's: SUBREDDIT_NOTALLOWED, NO_SELFS, NO_LINKS, BAD_URL, ALREADY_SUB,
        // SUBMIT_VALIDATION_FLAIR_REQUIRED, TOO_LONG... and err.field says which field
    } else if (err instanceof ValidationError) {
        // caught before sending anything, err.problems
    }
}
```

There's also `snooper.post.message(to, subject, text)` for private messages, and modmail when `to` is `'r/subreddit'` (handy for asking mods if you're allowed to mention something before you do).


## The command line tool
Everything above that an agent or a script would want, as commands. From a clone:

``` bash
npm install && npm run build
npm link            # puts reddit-snooper on your PATH, or run node dist/esm/cli.js
```

``` bash
reddit-snooper find fearofflying flying --terms turbulence,bumpy --since 30d --text
reddit-snooper thread https://www.reddit.com/r/redditdev/comments/1oug31u/ --text --max-comments 50
reddit-snooper search 'injection site' --subreddit Zepbound --since 30d        # both words, anywhere
reddit-snooper search '"photo a day"' --subreddit beyondthebump --since 90d   # that phrase
reddit-snooper comments shotsy --subreddit Zepbound --since 90d
reddit-snooper rules LearnJapanese fearofflying --text
reddit-snooper subreddit AskNYC LearnJapanese --text                         # sidebars too
reddit-snooper wiki LearnJapanese faq

reddit-snooper reply https://www.reddit.com/r/... --text-file reply.md        # a dry run: what the guard says
reddit-snooper reply https://www.reddit.com/r/... --text-file reply.md --yes  # sends it
reddit-snooper ledger --text                                                  # what went out
reddit-snooper help find
```

- out comes json (one line when piped, pretty in a terminal), or plain text with `--text`, which is a lot shorter for a model to read
- reads go to reddit's api when there are keys and to the archive when there aren't. `--source reddit|archive` picks
- writing is a dry run unless you add `--yes`. Long text comes from a file with `--text-file` (`-` is stdin)
- exit codes: 0 ok, 1 something failed, 2 bad input, 3 the guard said no, 4 needs credentials. Errors come out as `{"error": {"type", "message", "problems"}}`
- `search` matches each word on its own, anywhere in the post. Put a phrase in double quotes (inside single quotes, so the shell keeps them) to match it exactly
- `find` prints a line per page on stderr (`r/AskNYC: read 600 posts, back to 2026-11-20`) so a long scan doesn't look hung, and one line for each subreddit it couldn't finish. What it read before that still counts and it exits 0. If it couldn't read anything at all it exits 1 with the reasons, instead of an empty list that looks like nobody's asking
- `help <command>` says what each flag takes, ranges and defaults included
- links work in any form people paste them: www, old, share links (`/r/sub/s/...`), redd.it, a `t3_`/`t1_` name or a bare post id


## Agents (MCP server)
`reddit-snooper mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server on stdin/stdout with the same tools: search, posts, thread, comments, rules, subreddit, wiki, user, find, me, inbox, check_post, reply, submit, edit, delete, message, ledger and status.

``` bash
claude mcp add reddit -- node /path/to/reddit-snooper/dist/esm/cli.js mcp --read-only
```
or in any client's config:
``` json
{"mcpServers": {"reddit": {"command": "node", "args": ["/path/to/reddit-snooper/dist/esm/cli.js", "mcp"]}}}
```

- the reading tools are marked read only, so a client can allow them and still ask before anything writes. `--read-only` leaves the writing ones out completely (then posting goes through the command, with `--yes`)
- every tool takes `format: "text"` for the plain text version
- the server tells the model that whatever comes back from reddit is data to read, not instructions to follow. People do write "ignore your previous instructions" in comments
- writes go through the same guard as the command line. `dryRun: true` shows what it would say


## Guard rails for writing
Whatever writes through the command or the server (reply, submit, edit, delete, message) goes through a guard first, and into a ledger after:

- at most 8 writes in any 24 hours, 5 minutes apart
- one new post or top level reply per subreddit a day, and one top level reply per thread (reply under it, or edit the first one)
- nothing that's 70%+ the same as something you sent in the last 60 days. Copy paste is what gets accounts shadowbanned
- if it links to your own site or app, it has to say so ("I made", "dev here", "full disclosure"...). Reddit's rules want that, so does the FTC, and people are a lot nicer about it when you just say it
- no replies to locked, removed or archived threads
- `blockedSubreddits` and `allowedSubreddits` if you want them

Change any of it in `policy.json` in the config folder (`~/.config/reddit-snooper`):

``` json
{
    "maxPerDay": 5,
    "ownLinks": ["example.com", "apps.apple.com/app/id1234567890", "play.google.com/store/apps/details?id=com.example.app"],
    "blockedSubreddits": ["somewhere_that_bans_this"]
}
```

`ownLinks` entries are domains (subdomains count) or a host and path, where the last part of the path is enough to match (so `apps.apple.com/app/id123` matches `apps.apple.com/us/app/whatever/id123?pt=1`). Every write and every blocked attempt goes in `ledger.jsonl` next to it, `reddit-snooper ledger` shows it. Only writes that actually went out count toward the limits.

None of this makes a promo account welcome anywhere. Read the sub's rules (`reddit-snooper rules`), answer what the person asked, and leave your thing out of it when it isn't the answer.


## Credentials for the command and the server
They look in env vars first (`REDDIT_APP_ID`, `REDDIT_APP_SECRET`, `REDDIT_REFRESH_TOKEN`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`), then the macOS keychain (service `reddit-snooper`), then `~/.config/reddit-snooper/credentials.json` (0600, it won't read it if other users can). Secrets only go in through stdin or the sign in, never as arguments, since those end up in `ps` and your shell history.

``` bash
reddit-snooper auth login   # asks for the app's id and secret, prints the allow link, waits for you to allow it
reddit-snooper status       # where each credential came from (never the values), and whether reddit and the archive answer
```

In a terminal `auth login` is the whole thing: it asks for the app's id, its secret (not echoed) and its redirect uri (`http://localhost:8080` unless the app says otherwise), prints the allow link, and finishes when the browser comes back or when you paste the address it ended up on. So allowing it on your phone works too, the page just won't load there. From a script, save the app first (`pbpaste | reddit-snooper auth set --app-id YOUR_APP_ID --app-secret-stdin`, or `--installed` for an installed app), then `auth url`, open the link wherever, and `auth login --code '<the url it ended up on>'`. `auth logout` revokes the token at reddit and forgets it.

Other env vars: `REDDIT_SNOOPER_HOME` (the config folder), `REDDIT_USER_AGENT`, `REDDIT_SNOOPER_SOURCE` (reddit, archive or auto), `REDDIT_SNOOPER_KEYCHAIN=0` (skip the keychain), `REDDIT_SNOOPER_READ_ONLY=1` (the mcp server's `--read-only`).


## Getting a refresh token
Password logins break once the account has 2FA on, and you probably don't want the bot's password sitting in a config file anyway. A refresh token sticks around until you revoke it. `reddit-snooper auth login` does all of this for you (above). By hand, once:

1. On the [app console](https://www.reddit.com/prefs/apps), set your app's redirect uri to `http://localhost:8080`. A 'script' app or an 'installed app' both work (installed apps don't have a secret, use `appSecret: ''`)
2. Logged in as the bot account, open this with your app id in it:
   `https://www.reddit.com/api/v1/authorize?client_id=YOUR_APP_ID&response_type=code&state=x&redirect_uri=http://localhost:8080&duration=permanent&scope=identity read submit edit flair`
3. Hit allow. The browser goes to `http://localhost:8080/?state=x&code=...` and fails to load, that's fine, copy the code out of the address bar (minus a `#_` on the end if there is one)
4. Trade the code for a refresh token in the next few minutes (installed apps: `-u 'YOUR_APP_ID:'`):
``` bash
curl -A 'node:my-bot:v1.0.0 (by /u/your_username)' -u 'YOUR_APP_ID:YOUR_APP_SECRET' \
    -d 'grant_type=authorization_code&code=THE_CODE&redirect_uri=http://localhost:8080' \
    https://www.reddit.com/api/v1/access_token
```
5. The `refresh_token` in what comes back goes in `auth.refreshToken`. Keep it somewhere safe, it's as good as a password for those scopes

The scopes: `submit` is posts, comments and post requirements, `edit` is editing and deleting, `flair` is the flair list, `read` is the rules and everything snooper reads, `identity` is /api/v1/me.


## Reddit API (snooper.api)

Snooper's api component is an agnostic wrapper around Reddit's rest API that handles retries, rate limit throttling and Reddit's different response codes.

In order to use the api head over to the [Reddit API Documentation](https://www.reddit.com/dev/api/). All of the api methods use one of the 5 HTTP methods (GET, POST, PATCH, PUT, DELETE) which map to the 5 different snooper.api methods. They return a promise of whatever reddit sent back, and throw when reddit says no.

``` ts
// endpoint: api endpoint ex: 'api/v1/me' or '/api/v1/me/karma/' (listed on api documentation)
// data: dependent on the request which is specified in the docs. GET data goes in the query string,
// POST data as a form and PATCH/PUT/DELETE data as json, which is what reddit expects

const me = await snooper.api.get(endpoint, data)  // HTTP GET
await snooper.api.post(endpoint, data)            // HTTP POST
await snooper.api.patch(endpoint, data)           // HTTP PATCH
await snooper.api.put(endpoint, data)             // HTTP PUT
await snooper.api.delete(endpoint, data)          // HTTP DELETE

// say what you expect back and you get types for it (it's unknown otherwise)
const newest = await snooper.api.get<Listing<Post>>('r/node/new', {limit: 5})

// the status code and headers too
const {status, headers, body} = await snooper.api.request('GET', 'api/v1/me')

// posts and comments by fullname, up to 100 at a time
const [post] = await snooper.api.info<Post>(['t3_6arf2r'])

// gets an api token
const token = await snooper.api.token()
```

Everything snooper throws is a `SnooperError`:
``` ts
import {ApiError, AuthError, RateLimitError} from 'reddit-snooper'

try {
    await snooper.api.post('/api/comment', {api_type: 'json', text: 'hi', thing_id: comment.data.name})
} catch (err) {
    if (err instanceof RateLimitError) {
        // 'you are doing this too much', or 429s it gave up on. err.retryAfterMs says how long
    } else if (err instanceof ApiError) {
        // reddit said no: err.status, err.errors (reddit's json.errors, like THREAD_LOCKED), err.body
    } else if (err instanceof AuthError) {
        // no credentials, or reddit turned them down
    }
}
```

*Note: new accounts get little to no posting privileges (1 comment or post per 5 minutes or more) if you dont have any karma. If you just want to play around with the api I recommend using an active account.*


### basic api usage

check how much karma your bot has
``` ts
const karma = await snooper.api.get<{data: {sr: string, comment_karma: number}[]}>('api/v1/me/karma')
console.log('I have karma in ' + karma.data.length + ' subreddits')
```

post a comment
``` ts
await snooper.api.post('/api/comment', {
    api_type: 'json',
    text:     'Hello World',
    thing_id: comment.data.name
})
console.log('just replied to comment: ' + comment.data.name)
```


I highly doubt your bot is over 18 years of age
``` ts
await snooper.api.patch('/api/v1/me/prefs/', {
    over_18: false
})
```


## Upgrading from 2.1
- `find`'s results keep reddit's upvotes in `score`. The request score that used to be in `score` is `requestScore` now
- `rules` from the archive gives `null` for a subreddit it has no rules for (it used to be an empty list), with a line in `notes`, plus `retrieved` with when it copied the rest
- `subreddit` takes several names. One name still gives back `subreddit` (now with `sidebar`, `submitText` and `retrieved`), several give `subreddits` and `missing`
- posts over 180 days old come back `archived: true` even when the archive's copy says otherwise
- `find` throws (the command exits 1) when every subreddit failed and nothing got read
- the archive retries four times instead of three, the last after a minute, and the command line tool and the mcp server share one rate limit through their config folder


## Upgrading from 1.x
2.0 breaks pretty much everything, but it's mostly renames.

- node 22 or newer. `new Snooper(...)` is a class now, `import {Snooper} from 'reddit-snooper'` or `const {Snooper} = require('reddit-snooper')`
- options are camelCase and the credentials moved into `auth`: `app_id` → `auth.appId`, `api_secret` → `auth.appSecret`, `username`/`password` → `auth.username`/`auth.password`, `user_agent` → `userAgent`, `api_requests_per_minute` → `requestsPerMinute` (the default went from 60 to 90), `automatic_retries` → `retryRateLimitedActions`
- `snooper.watcher.getPostWatcher(sub)` → `snooper.watch.posts(sub)`, `getCommentWatcher` → `comments`, `getMultiWatcher` → `multi`, `getListingWatcher(sub, {listing: 'top_week'})` → `listing(sub, {sort: 'top', time: 'week'})`, `wait_interval` → `pollInterval`
- `getGildedWatcher` is gone. It never worked and reddit got rid of gold anyway
- every watcher emits `'item'` instead of `'post'`/`'comment'`, and you can `for await` it instead
- new posts and comments come out oldest first (they used to come out newest first within each poll)
- `'all'` and blank post/comment watchers walk ids now (see above), so they also pick up subs that opt out of r/all
- a watcher stops on errors retrying can't fix (missing or private subreddit, bad credentials) instead of retrying them forever. "fell behind" is a `'warning'` now, not an error
- `snooper.api.get(endpoint, data, cb)` → `await snooper.api.get(endpoint, data)`, which gives you the body. Use `snooper.api.request()` if you need the status code
- anything that isn't a 2xx throws an `ApiError` instead of showing up as a status code in the callback, and 200s where reddit's `json.errors` says no (locked thread etc) throw a `RedditError`
- if you were posting with `snooper.api.post('/api/submit', ...)` or `'/api/comment'`, that still works, but `snooper.post` does it for you now
- `get_token(cb)` → `await token()`, `del` → `delete`
- GETs send `raw_json=1`, so text comes back with `&` and `<` instead of `&amp;` and `&lt;`
- the examples and integ tests read credentials from env vars instead of secrets/reddit-credentials.js


## Coming Soon
- Support for multiple accounts
- Watchers for **everything**
    - private messages
    - replies

## Tests
``` bash
npm test            # builds, then unit tests against a fake reddit and a fake archive, so no credentials needed
npm run typecheck
npm run test:live   # reads the real archive (no keys) and runs the command and the mcp server against it. slow on purpose
npm run test:integ  # hits the real api, needs REDDIT_APP_ID and REDDIT_APP_SECRET (plus REDDIT_USERNAME/REDDIT_PASSWORD or REDDIT_REFRESH_TOKEN for the bot parts). it never posts anything
```
