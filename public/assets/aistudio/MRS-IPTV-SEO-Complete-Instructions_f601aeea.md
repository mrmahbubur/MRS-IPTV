# M R S IPTV – Complete SEO Instructions

**Setup used (your existing system stays the same):**

| Part | Address | Job |
|---|---|---|
| **The app** (watch channels) | `https://shahin-iptv.ai.studio/` | **Canonical address of the app.** Built and edited in AI Studio. |
| **Content pages** (bring search visitors) | `https://mrmahbubur.github.io/MRS-IPTV/…` | Real text pages on GitHub Pages. Each links to the app. |
| **GitHub copy of the app** | `https://mrmahbubur.github.io/MRS-IPTV/` | Same app code. Its canonical points to ai.studio, so it adds no competition. |

How it works: people find your **content pages** on Google, then click **"Open the player"** to reach the app on ai.studio.

---

## PART 1 – One-time setup (about 45 minutes)

### 1.1 Replace the `<head>` of the app (`index.html`)

Paste this prompt in AI Studio:

> Edit index.html. Delete the old `<title>`, `meta description`, `canonical`, `og:*` and `twitter:*` tags, and any `<link rel="canonical">` already present. Put exactly the tags below in `<head>`. Keep the viewport, theme-color, apple/mobile meta and the monetag meta tag unchanged. Do not add any other canonical tag anywhere in the code.

```html
<title>Watch Live Sports & TV Channels Online Free | M R S IPTV</title>
<meta name="description" content="Watch live sports, World Cup matches and TV channels online with M R S IPTV. Fast HD streaming on mobile, PC and Smart TV, no signup.">
<meta name="robots" content="index, follow, max-image-preview:large">
<link rel="canonical" href="https://shahin-iptv.ai.studio/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="M R S IPTV">
<meta property="og:title" content="Watch Live Sports & TV Channels Online | M R S IPTV">
<meta property="og:description" content="Live sports, World Cup and TV channels in HD on any device.">
<meta property="og:url" content="https://shahin-iptv.ai.studio/">
<meta property="og:image" content="https://shahin-iptv.ai.studio/mrs-iptv-logo.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Watch Live Sports & TV Channels Online | M R S IPTV">
<meta name="twitter:description" content="Live sports, World Cup and TV channels in HD on any device.">
<meta name="twitter:image" content="https://shahin-iptv.ai.studio/mrs-iptv-logo.png">
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"WebSite","name":"M R S IPTV","url":"https://shahin-iptv.ai.studio/","description":"Watch live sports and TV channels online."}
</script>
```

Why: today both addresses show a canonical pointing to a `run.app` link, so Google ignores your real address.

### 1.2 Give crawlers readable text in the app

Your page is a JavaScript app, so crawlers can see an empty page ("JavaScript is Required"). Paste this prompt in AI Studio:

> In index.html, inside `<body>` before the app script, replace the "JavaScript is Required" message with the `<noscript>` block below. Also make the app's home screen show one visible `<h1>` and a 300+ word intro paragraph (what the site is, which sports and channels, which devices).

```html
<noscript>
  <h1>M R S IPTV – Live Sports & TV Channels Online</h1>
  <p>Watch live sports, World Cup matches and global TV channels in HD on mobile, PC and Smart TV.</p>
  <ul>
    <li><a href="https://mrmahbubur.github.io/MRS-IPTV/live-sports/">Live Sports</a></li>
    <li><a href="https://mrmahbubur.github.io/MRS-IPTV/world-cup/">World Cup</a></li>
    <li><a href="https://mrmahbubur.github.io/MRS-IPTV/how-to-watch/">How to Watch</a></li>
    <li><a href="https://mrmahbubur.github.io/MRS-IPTV/faq/">FAQ</a></li>
  </ul>
</noscript>
```

All links use the full `https://…` address because the app and the pages are on different domains.

### 1.3 Add the content pages (this is what brings visitors)

One app screen can rank for almost nothing. Add these folders to your GitHub repo `MRS-IPTV`, each with its own `index.html`:

| Folder | Search it targets |
|---|---|
| `live-sports/` | watch live sports online |
| `world-cup/` | world cup live streaming |
| `how-to-watch/` | how to watch live TV on phone / Smart TV |
| `faq/` | common questions about streaming |

**Page template.** Copy it for every page and change only the CAPITAL parts:

```html
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PAGE TITLE | M R S IPTV</title>
<meta name="description" content="ONE SENTENCE, 120-155 characters">
<link rel="canonical" href="https://mrmahbubur.github.io/MRS-IPTV/FOLDER/">
<meta property="og:title" content="PAGE TITLE | M R S IPTV">
<meta property="og:url" content="https://mrmahbubur.github.io/MRS-IPTV/FOLDER/">
<meta property="og:image" content="https://shahin-iptv.ai.studio/mrs-iptv-logo.png">
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;line-height:1.6;background:#070A11;color:#e8ecf4}a{color:#6cb6ff}nav a{margin-right:12px}.btn{display:inline-block;background:#1f6feb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;margin:16px 0}</style>
</head>
<body>
<nav>
  <a href="https://shahin-iptv.ai.studio/">Player</a>
  <a href="https://mrmahbubur.github.io/MRS-IPTV/live-sports/">Live Sports</a>
  <a href="https://mrmahbubur.github.io/MRS-IPTV/world-cup/">World Cup</a>
  <a href="https://mrmahbubur.github.io/MRS-IPTV/how-to-watch/">How to Watch</a>
  <a href="https://mrmahbubur.github.io/MRS-IPTV/faq/">FAQ</a>
</nav>
<h1>PAGE HEADING</h1>
<p>400+ words of original text here.</p>
<a class="btn" href="https://shahin-iptv.ai.studio/">▶ Open the player</a>
</body>
</html>
```

Rules for every page:
- One `<h1>`, 400+ words of original text, and the canonical pointing to **itself**.
- A visible link to the other pages.
- An "Open the player" button to `https://shahin-iptv.ai.studio/`.

**Fast way:** paste this prompt in AI Studio:

> Using the page template I give you, write the full text and complete HTML for these pages: live-sports, world-cup, how-to-watch, faq. Each needs 400+ words of original, useful text for people who want to watch live sports and TV online on phone, PC and Smart TV. Keep all URLs exactly as in the template. Give me one file per page, named `FOLDER/index.html`.

Then in GitHub: **Add file → Upload files**, drag the four folders in, and **Commit changes**.

*If your viewers search in Bangla or another language, write extra pages in that language and use `<html lang="bn">` (or the right code).*

### 1.4 Verify and register the two addresses

You will make **two** Search Console properties. You can use one `index.html` for both, with two verification tags.

**Google Search Console** (search.google.com/search-console)

*Property A – the app*
1. **Add property → URL prefix** → `https://shahin-iptv.ai.studio/`
2. Choose **HTML tag**, copy the `<meta name="google-site-verification" content="…">` line.
3. Ask AI Studio to add that line to `<head>` of `index.html`, deploy, click **Verify**.
4. **URL Inspection** → paste `https://shahin-iptv.ai.studio/` → **Request Indexing**.
   (You cannot upload a sitemap here, so this is how the app is submitted.)

*Property B – the content pages*
1. **Add property → URL prefix** → `https://mrmahbubur.github.io/MRS-IPTV/`
2. Choose **HTML tag**, copy its meta line (different content from property A).
3. Add it **next to** the first verification tag in the app's `index.html`, deploy to **both** ai.studio and GitHub, click **Verify**.
4. **Sitemaps** → enter `sitemap.xml` → **Submit** (made in Part 2).
5. **URL Inspection** → request indexing for each content page.

**Bing:** open bing.com/webmasters → **Import from Google Search Console**, then submit the same sitemap.

Expect first results in 1–4 weeks.

### 1.5 Check that your canonical really stays

AI Studio may rewrite head tags when you deploy. After each deploy:
1. Open `https://shahin-iptv.ai.studio/` and press **Ctrl+U** (view source). Search for `canonical`. There must be **one** tag, pointing to `https://shahin-iptv.ai.studio/`.
2. Or in Search Console use **URL Inspection → Test live URL** and look at "User-declared canonical".

If a `run.app` canonical comes back, tell AI Studio: "Remove every code that sets or injects a canonical link. The only canonical must be the one in index.html."

---

## PART 2 – Automation (little time needed)

### 2.1 Auto-updating sitemap (GitHub Actions)

In your GitHub repo create the file `.github/workflows/sitemap.yml`:

```yaml
name: Update sitemap
on:
  push:
    branches: [main]
jobs:
  sitemap:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
      - name: Build sitemap
        run: |
          BASE="https://mrmahbubur.github.io/MRS-IPTV"
          TODAY=$(date +%F)
          {
            echo '<?xml version="1.0" encoding="UTF-8"?>'
            echo '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
            for f in $(find . -mindepth 2 -name index.html -not -path "./.git/*" -not -path "./.github/*" -not -path "./node_modules/*" -not -path "./assets/*" | sort); do
              d=$(dirname "$f" | sed 's|^\./||')
              echo "  <url><loc>$BASE/$d/</loc><lastmod>$TODAY</lastmod></url>"
            done
            echo '</urlset>'
          } > sitemap.xml
      - name: Commit sitemap
        run: |
          git config user.name "github-actions"
          git config user.email "actions@github.com"
          git add sitemap.xml
          if ! git diff --cached --quiet; then
            git commit -m "Update sitemap"
            git push
          fi
```

- Every new folder with an `index.html` (a new match or channel page) is added to the sitemap automatically.
- If your default branch is `master`, change `main` to `master`.
- The root `index.html` (the app copy) is not listed on purpose, because its canonical is ai.studio.

### 2.2 SEO automation inside the app (paste this in AI Studio)

> Add SEO automation to the app:
> 1. When the user opens a channel or match, update `document.title` to "Watch {name} Live Online | M R S IPTV" and the meta description to one sentence about that channel or match. When the user goes back home, restore the original title and description.
> 2. Never change the canonical link. It must always be `https://shahin-iptv.ai.studio/`.
> 3. On the home screen add a visible "Live now / Upcoming matches" text section made from the match or channel list, using real text (not only images).
> 4. Give all images descriptive `alt` text and `loading="lazy"`.
> 5. Load ad and analytics scripts with `async` or `defer`.
> 6. Add a footer with links to the four content pages (full `https://mrmahbubur.github.io/MRS-IPTV/…` addresses).
> Do not change playback features.

### 2.3 New pages in bulk (once a month, 10 minutes)

Paste in AI Studio:

> Using my page template, write 5 new pages for these topics: [list big matches, leagues or channels for this month]. Each needs 400+ original words, its own title, description and canonical, and the "Open the player" button.

Upload the new folders to GitHub. The sitemap updates by itself; request indexing for each new page in Search Console.

### 2.4 Weekly check (5 minutes)

Open Search Console, property B:
- **Pages:** any "Not indexed" or "Duplicate" problem?
- **Performance:** which searches bring visitors? Write a new page for the best topic.

---

## PART 3 – Getting visitors besides Google

- Post match and channel updates on Facebook, Telegram, X, Reddit and YouTube. Link to the **content page** about that match or channel, which then sends people to the player.
- Create a Telegram channel that announces live matches.
- Make short YouTube videos "How to watch [match] live" with the page link in the description.
- Use only your two main addresses. Do not post the `run.app` link.

---

## PART 4 – Speed

- Test at https://pagespeed.web.dev and aim for 80+ on mobile.
- Convert large images (including the logo) to WebP and compress them.
- Keep ad scripts `async`/`defer`. Heavy ads slow the page and hurt ranking.

---

## Troubleshooting

| Problem | What to do |
|---|---|
| Canonical shows `run.app` again | Redo step 1.5 and use the prompt there. |
| Search Console: "Duplicate, Google chose different canonical" | Make sure the GitHub copy and the app both say canonical = ai.studio, and no other address is posted anywhere. |
| App page not indexed after 4 weeks | The app is JavaScript. Make sure the `<noscript>` text and the visible H1 and intro exist, and request indexing again. |
| Content pages not indexed | Check they are in the sitemap, have 400+ words and have links from the app footer. Request indexing. |

---

## Checklist

- [ ] Head tags replaced, canonical = ai.studio (1.1)
- [ ] `<noscript>` block, visible H1 and intro text (1.2)
- [ ] 4 content pages uploaded to GitHub (1.3)
- [ ] Property A verified, home page indexing requested (1.4)
- [ ] Property B verified, sitemap submitted, pages requested (1.4)
- [ ] Bing imported (1.4)
- [ ] Canonical checked after deploy (1.5)
- [ ] GitHub Actions sitemap workflow added (2.1)
- [ ] AI Studio SEO prompt applied (2.2)
- [ ] First social posts published (Part 3)

---

## Important warning about content

Search engines remove live-sports streaming pages when the streams are not licensed, and Google acts on copyright (DMCA) complaints. Ad networks such as Monetag can also ban accounts. For a site that lasts, show only streams you have the right to show (free-to-air channels, official embeds, your own content). If the site is removed from search, no SEO will bring visitors.
