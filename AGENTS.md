# Working in this repo

The Health Flare and Inner Flare websites: a static Eleventy site with
Cucumber and Playwright specs. For people and for coding agents.
[README.md](README.md) has setup and how to add a blog post.

## Checks

```bash
npm ci
npx playwright install chromium   # once
npm run validate                  # build, HTML lint and the full suite
```

`npm run validate` is also the pre-commit hook. It serves on port 3000. If
something is already there, it tests that site instead of yours, so check
`lsof -iTCP:3000` before believing a wall of failures.

## Rules

- **Specs first.** `features/*.feature` says what the site does. Change it in
  the same PR as the behaviour.
- **Every privacy claim has to be true of the shipped app.**
  `features/privacy_claims.feature` lists what no page may say. Health
  Flare's database isn't encrypted by the app
  ([app#97](https://github.com/Health-Flare/app/issues/97)); Inner Flare's
  is. Don't copy a claim from one to the other.
- **No medical claims.** A spec scans the homepage for words like "diagnos",
  "cure" and "medical advice". Reword the copy, don't loosen the check.
- **Never invent real people's stories.** The pages under `/for/` use made-up
  personas. The About section and personal posts are real, and only the
  maintainer supplies those details.
- **No em or en dashes** in site copy. Plain words, short sentences.
- **No trackers, analytics or third-party scripts.**

## Where things are

- `src/index.html`, `src/privacy.html`, `src/404.html` and the two under
  `src/inner-flare/` are hand-written and copied through as they are.
- Everything else is a template. **Make a new page as a `.njk` file** with
  `layout` and `permalink`, modelled on `src/thanks.njk`. It then appears in
  the sitemap on its own.
- **A change to the nav or footer touches four files:** `src/index.html`,
  `src/inner-flare/index.html`, and the layouts `base.njk` and
  `inner-flare-base.njk` in `src/_includes/layouts/`.
- Health Flare and Inner Flare pages share patterns by copy. Fix a bug in
  one, then check the other.
- Use the colour variables already in the file. If none fits, ask.
- `src/downloads.json` and `scripts/store-stats-history.json` are written by
  a nightly job. Don't edit them by hand.

## Pull requests

- Branch off fresh `main`. One change per PR.
- Say what changed for the reader, what you ran, and what you didn't check.
- Agents open draft PRs. A person merges, and merging publishes the site.
