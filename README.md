# File Hub

A personal "drop box" website you can open from anywhere: upload files or whole folders from
any computer or phone, then pick them up at home. It is a static site hosted on **GitHub Pages**
and stores the files in a **separate private GitHub repository**. There is no server and nothing to pay for.

**Features:** upload files (up to 2 GB each) or folders (button or drag-and-drop) · folders · preview images, video, audio, PDF
and text · download single files or whole folders as `.zip` · rename/move · delete · search across
everything · multi-select · works on phones (and can be added to the home screen) · light/dark mode.

## How it works

```
 any browser ──► https://<you>.github.io/file_hub/   (this repo, public, just the app)
        │
        └──► api.github.com ──► <you>/my-files       (PRIVATE repo, your actual files)
```

* This repository holds only the app (HTML/CSS/JS). It contains none of your files, so it can be public.
* Your files go into a **private** repository under `files/`. Every upload, move or delete is a git commit,
  so you get version history and "undelete" for free.
* GitHub refuses single files over 100 MB, so File Hub splits anything over 24 MB into 24 MB pieces
  (stored in a hidden `chunks/` folder) and joins them back together when you download. You never see the pieces.
* The page asks for a **fine-grained access token** that can only read and write that one private repository.
  The token is kept in your browser (`localStorage`, or `sessionStorage` if you untick
  *Remember me*), and is sent only to `api.github.com`. A strict Content-Security-Policy stops the page
  from talking to anything else.

## Setup (once, ~5 minutes)

### 1. Publish the site with GitHub Pages
1. Get these files onto the `main` branch of this repository (merge the branch they were built on).
2. Repository **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
   branch `main`, folder `/ (root)`, **Save**.
3. After a minute the site is live at `https://<your-username>.github.io/file_hub/`.

### 2. Create the private storage repository
<https://github.com/new>: name it e.g. `my-files`, choose **Private**, tick **Add a README file**.

### 3. Create an access token
<https://github.com/settings/personal-access-tokens/new>
* **Repository access → Only select repositories →** `my-files`
* **Permissions → Repository permissions → Contents → Read and write**
* Choose an expiry and **Generate token**. Copy it.

### Signing in on other devices (no token needed)
`hub-config.json` in this repository holds your connection details **locked with your File Hub password**
(AES-256-GCM, key derived with PBKDF2-SHA256, 600,000 rounds). The token is never stored readable here.
* Open the site on a new device and type the password once. It then stays signed in on that device.
* Or open your private sign-in link (`…/file_hub/#unlock=<password>`): it signs the device in with no typing.
  Treat that link like the password itself.
* To change the password or switch to a new token, use **Settings** on a signed-in device and tick
  *Change the password other devices use*.

### 4. Connect
Open the site, enter `<your-username>/my-files` and the token, press **Connect**.
Do this once on each device you use. On a shared or public computer, untick *Remember me*
and press **Sign out** when you are done.

> Lost a device, or think the token leaked? Delete the token on GitHub
> (Settings → Developer settings → Personal access tokens) and make a new one. Your files are unaffected.

## Where should the files live? Free storage options

| Option | Free space | Max file | Works from a static GitHub Pages site? | Notes |
|---|---|---|---|---|
| **Private GitHub repo** (used here) | ~1–5 GB recommended per repo (soft limit), unlimited private repos | **2 GB** in File Hub (GitHub's own limit is 100 MB; File Hub splits bigger files) | ✅ Yes, directly | No extra account, version history included. Deleted files still count toward size (history). |
| Google Drive | 15 GB (shared with Gmail/Photos) | 5 TB | ✅ Yes, with Google sign-in (OAuth) | Best "next step" for big files. Needs a Google Cloud OAuth client ID set up once. |
| Cloudflare R2 | 10 GB, no download fees | 5 TB (multipart) | ⚠️ Needs a small Cloudflare Worker to sign uploads | Great for big media. Card required to sign up. |
| Supabase Storage | 1 GB | 50 MB | ✅ Yes, JS SDK + login | Also gives a database and auth. Free projects pause after a week of inactivity. |
| Backblaze B2 | 10 GB | 5 GB per upload | ⚠️ Needs signed URLs from a backend | S3-compatible. |
| Dropbox | 2 GB | Large | ✅ Yes, OAuth | Small free tier. |
| OneDrive | 5 GB | 250 GB | ✅ Yes, OAuth (Microsoft app registration) | |

**Local storage at home** (a NAS, an old PC, Nextcloud, Syncthing) gives you terabytes for free, but a
public website cannot reach your home machine without opening ports or running a tunnel
(e.g. Tailscale or Cloudflare Tunnel). That means more to set up and more to secure. If you want that later,
Nextcloud plus Tailscale is the usual combination, and this site isn't needed for it.

**Why GitHub first:** you already have the account, it costs nothing, it needs no backend, and it
keeps history. It suits documents, photos, code and small videos. If you start moving many large videos,
add Google Drive as a second backend: the app keeps all storage calls in one class
(`GitHubStorage` in `assets/app.js`) so another provider can sit alongside it.

## Limits to know
* Files can be up to **2 GB** each. Files over 24 MB are stored in pieces, so open them through File Hub
  rather than from the GitHub website.
* Keep the storage repo under a few GB. Because of history, deleting files does not shrink it.
  When it gets big, start a second storage repo (e.g. `my-files-2`) and switch in **Settings**.
* GitHub allows 5,000 API calls per hour. Each uploaded file is one call. Very large folder
  uploads may pause briefly when GitHub asks the app to slow down; it waits and carries on by itself.
* Folder downloads build the `.zip` in the browser's memory, so download less than ~1.5 GB at a time.

## Files
```
index.html             page layout
assets/app.js          app logic + GitHub storage backend (no dependencies, no build step)
assets/style.css       styles (responsive, dark mode)
assets/icon.svg        icon
manifest.webmanifest   lets phones "Add to Home Screen"
.nojekyll              tells GitHub Pages to serve files as-is
```
