# Internet File Searcher

A Windows desktop app that hunts the internet for a file by name.

- Type file names (comma-separated packs) and optional file types.
- **Three modes:**
  - **Loose:** related results. Most of the words are enough, small spelling slips are allowed, and it runs extra searches with fewer words and on document sites.
  - **Standard:** all words, any order, in the file name, link text, page title or address, with at least one in the file name.
  - **Strict:** all words as whole words in the file name (or the file's own title). Each file is opened and checked before it is listed.
- **Sources:**
  - Web engines: DuckDuckGo, Bing, Brave, Startpage and Mojeek. The app opens each result page, collects file links and follows relevant links deeper (robots.txt respected). An optional Brave Search API key gives more reliable Brave results.
  - File sites: Internet Archive, Wikimedia Commons, Zenodo, OpenAlex and GitHub.
- **Results:**
  - Ranked by level, and each row says why it matched.
  - Copies of the same file are grouped ("found on N sites"), and dead links are hidden.
  - Sites that need a login or a button (Scribd, Issuu, MuseScore…) are listed under "Pages that offer it".
- **Torrent tick:**
  - Only .torrent files and magnet links are listed, sorted by seeders (most first). Seeder counts are asked live from the trackers.
  - **Download** gets the content inside the app with its built-in torrent engine, and sharing stops when the download is done.
  - **▾** next to Download = choose files: tick the files (or whole folders) you want and press **Download selected**; only those are downloaded.
- **Logins:** save your id + password (or key / token) for sites that need one. Every site with a saved login is searched too. Passwords stay in Windows Credential Manager.
  - Torrent sites: RuTracker, NNM-Club (works without a login), Kinozal, FileList (API passkey), TorrentLeech, IPTorrents.
  - File / data sites: GitHub (token), Hugging Face (token), Kaggle (API key), MuseScore.
  - Sites with a login CAPTCHA or a "checking your browser" page open in their own window. Your id and password are filled in, and you press the site's login button and pass the check yourself. The window stays logged in, and searches run in it.
- **Details (▾ on each result):** opens a panel under the row, read only when you open it.
  - Files: size, type, server date, the document's title / author / pages (PDF, Word, EPUB…), the files inside a .zip, and the description of the page where it was found.
  - Torrents: the list of files inside with their sizes, plus trackers, creation date and comment. A magnet's list is asked from peers (up to 45 s).
- Login-site results show the site's category / genre as a small grey tag next to the name (it is never used for matching).
- Russian and other non-UTF-8 pages (windows-1251…) are read in their own character set.
- **Download (normal files)** tries many ways:
  - the direct link;
  - host-specific direct links (GitHub raw, Google Drive/Docs, Dropbox, Zenodo, SourceForge, arXiv);
  - other copies found during the search;
  - links on the page the server returns, and on the page where the file was found;
  - Wayback Machine copies;
  - mirrors found by searching the exact file name.

  Every saved file is checked: not a web page, the right file type, the full size.

Build: `build.bat` (Tauri 2, needs the MSVC build tools).
