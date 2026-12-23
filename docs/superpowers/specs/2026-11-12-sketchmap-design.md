# Sketchmap: design spec

Date: 2026-11-12 · Status: draft for review · "Sketchmap" is a working name.

## 1. What we are building

A web app for **XMind-style mindmaps that look hand-drawn like Excalidraw** and can be **embedded in Notion pages**.

- You build the map with the keyboard: Tab, Enter, Delete, arrow keys. Layout is automatic.
- It is drawn with the same pieces Excalidraw uses: rough.js strokes, the Excalifont handwriting font, the Xiaolai fallback for Chinese text, and Open Color colours.
- In Notion, a view-only embed shows the map. Editing happens in a normal browser tab.

Throwaway references (not part of the codebase):
- Demo: https://claude.ai/artifact/7jGf5CjzYtg3yTbTs6hF5G
- Pitch deck: https://claude.ai/artifact/FkCeEPoYDDRJzYYdzSgGzr

### Decisions already made

| Topic | Decision |
|---|---|
| Core model | A structured mindmap: the tree is the document and the layout is computed. Not a freeform whiteboard. |
| Notion use | View-only embed in Notion. Editing happens in a full tab. |
| Users | One editor (the owner). Anyone who has a map's view link can see that map. No accounts. |
| Extras in v1 | Markdown in/out, `.xmind` import, rich topics (notes, inline links, markers, images), importance levels and priority badges, three layouts. Shipped in four steps (§11). |
| Hosting | Cloudflare: one Worker serves the static assets and the API; R2 stores maps and images. |
| Rendering | Our own renderer built from rough.js and the Excalidraw fonts. We do not wrap the `@excalidraw/excalidraw` editor. |

### Not in scope

- Real-time co-editing
- Multiple users or accounts
- Freehand drawing on the canvas. Use "Export to .excalidraw" for that.
- A native Notion block or integration
- A mobile-optimised editor (touch works, but it isn't polished)

## 2. Architecture

```
src/
  model/     tree types, edits (immer), undo/redo, rich-text parsing     – no DOM, no network
  layout/    tree → positioned topics + branch paths; map | logic | org   – no DOM (text measuring is passed in)
  render/    positioned tree → SVG with rough.js; shared by editor + view
  editor/    React shell: selection, keys, inline text editing, drag, pan/zoom, panels, autosave
  view/      read-only page for the Notion embed (render/ + pan/zoom/fold only)
  io/        markdown in/out, .xmind import, .excalidraw / SVG / PNG export
  api/       typed client for the Worker API
worker/      Cloudflare Worker: API routes, auth, R2 access, security headers
```

- **Rule:** `model/` and `layout/` never touch the DOM or the network, so they can be unit-tested directly.
- **Code-splitting:** `/m/:id` loads only `render/` and `view/`, so the embed stays small.
- **Stack:**
  - React 19, TypeScript and Vite
  - immer for edits
  - rough.js 4.6
  - Vitest for unit tests and Playwright for end-to-end tests
  - wrangler for the Worker
  - `@cloudflare/vitest-plugin` for the Worker tests (the renamed `@cloudflare/vitest-pool-workers`)

### Pages

| Route | What it is |
|---|---|
| `/` | Your maps (title, last edited), plus "New map". Needs the owner key or a Google sign-in. |
| `/e/:id` | The editor. Needs the owner key or a Google sign-in. |
| `/m/:id` | The read-only view used as the Notion embed. Public to anyone with the link. |
| `/connect?…` | An AI app sends the browser here; the owner allows it or not. Needs the owner key or a Google sign-in. |

The owner key is a long random secret, stored as a Worker secret. Each browser asks for it once and then keeps it in `localStorage`. The one exception is the local dev server on the developer's own machine: it reads its local key from `.dev.vars` and hands it to the page, so the local site never asks. A build never carries a key, and neither does a dev server opened to other machines.

Map IDs are 21-character nanoids, so view links can't be guessed. Without the key, a visitor can only view maps whose link they have.

### Sign in with Google (added 2026-11-14)

Asked for so that a new machine needs no key. It is for the owner's own Google account(s), not for the public: the map list is still one list. The owner key stays as the fallback and for local development and tests.

- **Switched on by three Worker secrets:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `OWNER_EMAILS` (the allowed addresses). Until all are set, `/auth/google` answers 404 and the sign-in page shows only the owner key.
- **Flow:** the OpenID Connect authorization-code flow, run by the Worker, so no Google script loads in the page and the strict CSP is unchanged. `GET /auth/google?next=<path>` redirects to Google with a random `state`, a `nonce` and a PKCE challenge, kept meanwhile in a sealed ten-minute cookie. `GET /auth/google/callback` checks the cookie and the `state`, trades the code for an ID token at Google's token endpoint, and checks its `iss`, `aud`, `exp`, `nonce`, `email_verified` and that the email is on the list.
- **The ID token's signature is not checked.** The Worker receives it straight from Google's token endpoint over TLS, authenticated with the client secret. Google's OpenID Connect guide says of exactly this case that "you can be confident that the token you receive really comes from Google and is valid", and OpenID Connect Core 3.1.3.7 allows TLS server validation in place of the signature check. The token never passes through the browser.
- **Session:** a cookie `__Host-sm_session` (HttpOnly, Secure, SameSite=Lax, 30 days) holding the account id, the email and the end time, signed with HMAC-SHA-256. The signing key is derived (HKDF) from `OWNER_KEY`, so there is no further secret, and changing the owner key ends every session. Each request also re-checks that the email is still on the list.
- **Requests from other sites:** a browser attaches the cookie to requests other sites cause. So a cookie-authorised request that changes data must carry an `Origin` header equal to the site's own origin; otherwise it is refused like an unsigned one. Requests with the owner key in the `Authorization` header need no such check. The pages must therefore never be served with `Referrer-Policy: no-referrer`, under which browsers send `Origin: null` on same-site writes.
- **After sign-in** the browser returns to `next`, accepted only when it is a path on this site. A failed sign-in returns to `/?signin=<reason>` and the page says why in words.
- **`GET /api/session`** tells the page whether it is signed in, as whom, and whether Google is offered. **`POST /auth/logout`** clears the cookie.
- **Owner of a map:** R2 custom metadata `owner = google:<account id>`, set when a map is created in a Google session, or on its first save in one if it had none. It lives beside the map, not in its JSON, so no client can set it. Nothing reads it yet; it is recorded now so that per-account map lists later need no guessing.
- **Security review (2026-11-14), fixed:** the sign-in cookie is plain, not signed, so a visitor gets nothing made with a key derived from `OWNER_KEY` (a signed one would let anyone test guessed owner keys offline); cookie names are matched exactly, with only spaces and tabs as padding (a Unicode-space look-alike can't pass for the `__Host-` cookie); `next` is re-checked after URL parsing (`/.//x` becomes `//x`); allowed emails are compared after lower-casing A–Z only.
- **Security review, accepted and documented:** (1) the owner is matched by email, not by Google's account id, so a non-Gmail address that changes hands would get in; the README says to prefer a Gmail address. (2) Sign-out clears the cookie in the browser but cannot revoke a copy; sessions are stateless, ended only by expiry, removal from the list, or a new `OWNER_KEY`. (3) Each request to the callback with a fresh sign-in cookie costs one call to Google's token endpoint; anyone can cause such calls, as with any OAuth client. A per-session revocation list or a stored account id would need server state (a KV or R2 record); not built while one person uses the site.
- **Not built:** sign-up for other people, per-account map lists, and sign-in on the local dev server over plain http in Safari (which takes no Secure cookie there; local development uses the key).

### Connector for AI apps (added 2026-12-22, asked for by the user)

A Model Context Protocol server at `/mcp`, for Claude (Code and claude.ai), Codex and Gemini CLI. The user chose these apps, and that an AI may read, create and edit.

- **Access (changed 2026-12-23: the user found the key setup far too complicated and asked to sign in instead):** the site is its own small OAuth 2.1 service (`worker/connect.ts`; rules shared with the page in `src/shared/connect.ts`). An app refused at `/mcp` finds `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server`, registers at `POST /oauth/register`, sends the browser to `/connect`, and trades its code at `POST /oauth/token`. The owner, signed in as for editing, presses Allow there (`POST /api/connect`).
  - **Registering stores nothing:** the client id is the app's name and addresses in base64url, unsigned. Anyone may register anything anyway, and a signature would hand strangers something made with the owner key.
  - **Answers go only to** `http://127.0.0.1`, `localhost` or `[::1]` (any port), or exactly Claude's callback on claude.ai or claude.com. So a crafted link cannot carry a code to a stranger's site. Another hosted app needs its callback added in `src/shared/connect.ts`.
  - **What the page shows:** the app's name by itself, since the app chose it, with what it may do and where the answer goes. The address to carry over by hand comes with a warning to send it to nobody: whoever made a link can use the answer to it.
  - **PKCE (S256) is required;** a code works once, for ten minutes, for the app and address it was made for.
  - **One pass per connection, no refresh token.** Every request looks the connection up, so ending it works at once, which is what short-lived tokens are for; and several windows of one app that share a login cannot spoil it for each other by renewing it. It ends on Disconnect, after 90 days without use, when the owner key changes, or when the Google account that allowed it may no longer edit.
  - **Storage:** `connections/<id>.json` in R2, with HMAC fingerprints (key derived from the owner key) of the code and the pass, never the values. All later writes are conditional, so a code cannot be used twice and a use cannot bring back a deleted connection. R2 takes one write a second to a key and answers 429 beyond that; the app collects its pass moments after Allow has written the connection, so that write is tried again after a second, and so are an AI's changes to a map (`worker/again.ts`; found in review, the local R2 does not show it). A connection whose pass no longer works because the owner key changed stays in the list until it is disconnected or 90 days pass: a stored check of the key would let someone who can read the storage try out guesses.
  - **`MCP_KEY` is optional now,** for apps that cannot sign in: sent as `Authorization: Bearer` or `X-Api-Key`, at least 32 characters and not the owner key, else ignored. The owner key is refused at `/mcp`; keys and passes are refused at `/api/*`.
  - Tried with the real Codex 0.179.0, Claude Code 2.1.355 and the sign-in code of Gemini CLI 0.34.0 against the built Worker.
- **Any other `/.well-known/*` address answers 404.** Clients try several there, and an unknown address otherwise gets the app's page.
- **Library:** `@modelcontextprotocol/server`, one server object per request, no session, no storage. It speaks the 2025 protocol versions and 2026-07-28.
- **Tools:** `list_maps`, `search_maps`, `read_map`, `list_backups` (read-only); `create_map`, `add_topics` (additive); `update_topics`, `move_topics`, `remove_topics`, `restore_backup` (marked destructive, so that apps ask). No tool deletes a map.
- **Outline** (`src/io/aiOutline.ts`): the Outline panel's bullets, plus `[#id]` before each topic, its note as `> ` lines, tags for what has no sign (`{highlight}`, `{aside}`, `{folded}`), and `<br>` for a line break. What is read can be written back: a text that would be taken for a sign, a tag or a line break is written as `{text:"…"}`, a JSON string. An answer is kept well under the 25 000 tokens Claude Code takes, by an estimate that counts Chinese and ids as dearer: long notes are shortened first, then deep levels left out, and the answer says so; one topic alone always comes whole. Writing cuts nothing: a text over the limit, more than 64 levels, or a piece copied from a shortened reading is an error. `[#…]` before a topic is taken off when the map has that id; another one of an id's length (10) is an error, for it may be a topic of another map or a word of the text; anything else (`[#123]`) stays text.
- **A change** reads the map, edits it with the editor's own tree functions, checks it against the schema, keeps a backup, and writes with `onlyIf` on the version it read. When someone saved in between, it starts again from that save, up to 4 times. A change with one wrong part is refused whole.
- **Backups:** `backups/<map id>/v<version>`, the map exactly as stored, from before each AI change (the editor's saves make none). Kept: the newest 50, and of the versions the user saved last the newest 100 (a write by the connector is marked `by: ai` in the map's R2 metadata). Without the second rule a long AI session pushed out the only copy of what was made by hand between two AI changes (found in review). Restoring is a change like any other, with its own backup. Deleting the map deletes them, before and once more after the map itself, for an AI change can land in between.
- **An open editor** looks for a newer stored map when its page is shown or focused, and takes it over as one undo step, without moving the view. Not while anything is unsaved (the save then gets the 409 dialog), a topic or text field is being typed in, a dialog is open or a pointer is down.

## 3. Data model

```ts
type MindMap = {
  id: string;                 // nanoid(21)
  title: string;              // = plain text of the root topic, kept for listing
  layout: "map" | "logic" | "org";
  version: number;            // +1 on every save
  updatedAt: string;          // ISO 8601
  root: MapNode;
};

type MapNode = {
  id: string;                 // nanoid(10), unique within the map
  text: string;               // rich text, see below
  children: MapNode[];
  collapsed?: boolean;
  note?: string;              // plain text, multi-line
  emoji?: string;             // one marker from the marker set, e.g. "💡"
  emphasis?: "key" | "highlight" | "aside";   // importance; absent = normal
  priority?: 1 | 2 | 3;       // numbered priority badge
  image?: { key: string; w: number; h: number };  // R2 key + display size in px
  color?: string;             // optional branch colour override (Open Color hex)
  side?: "left" | "right";    // main branches only, map layout only: the side it was put on by hand (§5)
  wrap?: number;              // where the text wraps, in whole px (60–1600), when set by hand (see Text width)
};
```

### Rich text in `text`

`text` stores a small, fixed subset of Markdown, so links survive copy, paste and export unchanged.

- **Link:** `[label](https://…)`. Only `http` and `https` URLs count.
- **Bare URL:** `http(s)://…` becomes a link automatically. Its label is shortened to the host and path, at most 28 characters. A bare URL is always a link; there is no syntax to write one as plain text.
- **Escapes:** `\[`, `\]` and `\\` stand for a literal bracket or backslash.
- Everything else is plain text, and newlines are allowed. No bold or italics in v1.
- One pure function, `parseRich(text)`, returns `{ plain, links: { start, end, href, label }[] }`. Every consumer goes through it: renderer, details panel, search and export.

### Importance and priority

Topics can stand out from the map in two independent ways, both set from the sidebar or the keyboard.

- **Importance** (`emphasis`) changes how the topic itself is drawn. There are four levels, lowest to highest: Aside, Normal (the default), Highlight, Key. Each look is described in §6.
- **Priority** (`priority`) adds a numbered badge before the text: ① red, ② orange, ③ blue, the way XMind's priority markers work.

The two combine freely, and both work together with a marker emoji.

The **marker set** is 💡 ✅ ⚠️ ❓ ⭐ 📌 🔥 ❌ 📅 👤, one marker per topic.

### Text width (added 2026-11-26, asked for by the user)

A topic's text wraps at the width that goes with its level (`maxW` in the layout's styles: 300 px in the central topic, 230 px in a main branch, 250 px deeper, 200 px deeper in an org chart). A long text therefore became a tall, narrow column, and the user asked for the width to be adjustable.

- **What's stored:** `wrap`, the widest a line of this topic may get, in whole px from 60 to 1600. Without it the width of the level applies. It is a limit for the text, not the width of the box: the topic stays as narrow as its text (the same rule as before, with another limit), a word is never broken, and the room of a priority badge and of the note icon is not part of it. Every layout, the view-only page and the exports go through the same measuring, so they all wrap alike. An image-only topic has no text and ignores it.
- **The bar (editor only):** while a topic with text is the only selected topic and its text is not open, a small bar sits on the edge the text grows towards: the right edge, or the left edge on the left of the map layout. It is at the middle of the text (below the image, if there is one), in screen pixels, and belongs to the canvas like the image's handle.
  - Its press area is larger than the bar: it reaches up to 12 px into the topic and 4 px beyond its edge (28 px and 8 px for a finger). So it lies over part of the topic, and, where the topic is small on the screen, over the fold button, which is just beyond the same edge and has its size on the map. Three rules keep both usable. On a topic that is small on the screen the area takes at most a quarter of the topic's width and little more than its height. The bar itself shows up to 2 px beyond the edge and is always the bar's; a press further out that is inside the fold button's own area (22 map units across) is the button's: it folds and starts no drag. And a press that does not become a drag is a press on the topic: the second of two quick presses, wherever the first one was, opens the topic's text. The last one matters because the bar is under the pointer as soon as a first press has selected the topic. For the same reason a press becomes a drag only after 6 px, as a press on a topic does: the second click of a double click slips a few px. Shift with a press on the bar does nothing, as it does on the one selected topic.
  - A double click on the bar does not take the width away (it did, for a day): aimed at the end of a line it would have removed a width instead of opening the text. Automatic in the Details panel does that.
- **Dragging it** shows a dashed outline of the topic with its text wrapped at the width the pointer asks for, and that width in px under the topic. The outline grows from where the layout holds the topic: from the left edge on the right of the map, from the right edge on the left, from the middle for the central topic (so its edge follows the pointer at twice the speed of its half), and downwards in an org chart; elsewhere it stays centred top to bottom. The words are at the part of the outline that stays where it is. The bar follows the pointer, within the limits. The pointer is followed in map units, so the edge stays with it when the canvas moves or zooms. Nothing changes until the button is let go; then the topic gets the width as one undo step.
  - A drag that leaves every word on its line changes nothing, and the outline says "No change". Because the topic is as narrow as its text, the bar is at the end of the widest line, which can be well inside the limit: a width taken from a drag that showed no change would be an invisible setting that wraps a later, longer text somewhere unexpected.
  - A press without a drag (under 6 px), a cancelled drag and a lost release change nothing. A drag ends without a width once its topic is no longer the one with the bar. A press on the image's handle ends a drag of the bar and the other way round (two fingers), so only one drag is ever on.
  - The outline shows the topic's new shape, not its new place: the map is laid out again on release.
- **The Details panel** has Narrower, Wider and Automatic, and says where the text wraps now. A step is a quarter of the width, rounded to whole tens, from where the text wraps now (the width of the topic's level when automatic), so Narrower leads back to where Wider came from. For the same reason as a drag, a step is taken again until a word changes its line, and a topic where no width does that is left as it is: no width that does not show is kept. For one selected topic the panel does not offer a step that leads nowhere (one line cannot get wider, one word to a line cannot get narrower): its button is off (`aria-disabled`, not `disabled`, which would drop the focus of a button that goes off under the keyboard). With several topics selected a step goes to each from its own width, as one undo step. The buttons are also the way for the keyboard and for a screen reader; the bar is for the pointer only. A button pressed from the keyboard keeps the focus: the editor takes the focus only from a text field of the panel (to save a note that is being typed), where it used to take it from any control there, which sent the next Enter to the map. With the keyboard on a button or link, undo and redo are still the map's (as ⌘/Ctrl with an arrow is), and Escape on a control of the panel gives the keyboard back to the map.
- **Not kept** by the Markdown outline: replacing the map from the Outline panel rebuilds every topic from text, and the panel's notice lists text widths among what is lost. XMind's own topic width (`customWidth` in `content.json`) is not imported.
- **The box a text is typed into** was as wide as the topic was when it was opened, at least 140 px, so a long text in a new topic was typed into a 140 px column. It is now as wide as the topic will be with the text typed so far.
  - It is measured on what the topic will show, the way the layout measures: the marker, and a link as its label. The raw text would make the box as wide as an address. It stops at the width the topic's text wraps at: the box breaks a longer word, where the topic would get wider. It never gets narrower than the topic is, nor, while it is open, than it has been: a text that gets shorter, or is shown shorter once a link is recognised in it, would move the box under the caret.
  - Around the topic's width are the box's own border and 1 map unit of air on either side, so a line that fits the topic also fits the box at any zoom.
  - The least width (140 px; 280 px for a text with link syntax) leaves something to aim at. What it adds is room beside the text, not for it (padding), so the text wraps in the box where it wraps in the topic also when the topic is narrower than that on the screen (a low zoom). It goes where it does not move the text when the box opens on a short topic: around centred text, after text that starts on the left. Only link syntax, which the topic does not show, gets it as room for text.
  - Not the same as the topic: a text with link syntax (the box shows the raw text), and a topic with a word wider than its wrap width (a narrow width set by hand). The box is as wide as that word, so it wraps the other lines later than the topic does.
  - It grows the way the topic will: away from the parent, and to both sides for the central topic.
  - When typing moves one of its edges outwards beyond what shows, the canvas moves to keep it 24 px inside the canvas and clear of the Details panel (less on a canvas with next to no room). A box too large for that is followed on the side it grows towards only, and only outwards, and at its bottom; the canvas then moves one way only. With such a box the start of a new line can be out of view (text from the left, growing to the right). The canvas does not move when the box opens, nor when only the zoom changes (a height measured at the zoom before is not compared).

### Images

- **What's stored:** the topic holds only an R2 key and a display size. The file itself lives in R2 under `img/<random>/<nanoid>.<ext>`, where the random folder doesn't reveal the map; a private `imgindex/<mapId>/…` entry ties it to its map for deletion.
- **Before upload**, the browser re-encodes every image:
  - The longest side is scaled down to at most 2048 px.
  - Images with transparency become PNG; everything else becomes JPEG at quality 0.85.
  - SVG files are drawn into a PNG in the browser (an SVG drawn as an image can't run script), and only the PNG is stored.
- **Sizes:** the display width defaults to 200 px. S, M and L presets set 120, 200 and 300 px. For a long thin picture these are the nearest widths that keep both sides within range (see free resize).
- **Free resize (added 2026-11-25, asked for by the user; v1 had none):**
  - While a topic with an image is the only selected topic, a small square handle sits on the image's bottom-right corner (editor only). It is drawn in screen pixels, so it has the same size at every zoom, and it belongs to the canvas: the toolbar and the panels cover it.
  - Dragging the handle shows a dashed outline from the image's top-left corner and the new size in px. The corner goes to the point of the image's diagonal nearest to the pointer, so a drag in any direction resizes. The pointer is followed in map units, so the corner stays with it when the canvas moves or zooms during the drag. Nothing changes until the button is let go; then the image gets the size as one undo step. A press without a drag, a drag back to the same width, a cancelled drag and a lost release change nothing.
  - The outline shows the size, not the place: on release the map is laid out again, which can move the topic (and the view, to keep the topic visible).
  - A drag ends without a new size once its image is no longer the one with the handle: the selection moved on, or the image was replaced or removed. This also keeps a replacement that arrives during a drag from getting the old picture's shape.
  - While an image is uploading there is no handle, as S, M and L are locked then: a replacement that arrives late would undo the new size.
  - The right-click menu is off on the handle, as on the rest of the canvas.
  - **Proportions:** the map stores only the display size, in whole pixels. Going by that alone, each resize would bend the proportions a little more, until the frame (`preserveAspectRatio: slice`) cuts off the picture's edges. So the editor loads the stored picture once and uses its own pixel size for the proportions, for the handle and for S/M/L alike. Until the picture has loaded, the proportions of the current size are used.
  - Both sides stay within the schema's 16–2048 px: the width stops where the other side would leave that range. This one rule (`displaySize`) sizes an image when it is added, imported, set to S/M/L and dragged, so a long thin picture is shown whole, wider or narrower than asked: a 16:1 strip is 256 × 16 at the least, where 200 × 16 would show only its middle. The least width is 16 px times the proportions (800 px at 50:1, 1600 px at 100:1), and such a strip cannot be made narrower; whether to crop it instead is an open choice. The bound is rounded to the safe side (`ceil`, `floor`): half a pixel of height is 3% of a 16 px strip's length, so in a band one pixel wide a preset misses its width by a pixel (7.53:1 gives 121 for S). Only a picture longer than 128:1 has its other side cut off at the limit.
  - The handle is for a mouse, trackpad, pen or finger. The keyboard has S, M and L.
- **Limits:** the server rejects uploads over 5 MB. A map's JSON is capped at 2 MB, which is thousands of topics.

## 4. Editor behaviour

| Input | Action |
|---|---|
| Tab | New child topic, opened for typing |
| Enter | New sibling topic below (on the root it adds a child) |
| Space, F2, double-click, or typing a letter | Edit the text. The editor works with Chinese IME composition, but starting an edit by typing only works for non-IME keys. |
| Delete / Backspace | Remove the topic and its branch. Selection moves to the next sibling, else the previous one, else the parent. |
| Arrow keys | Move to the nearest topic in that direction, spatially, so it works the same in every layout |
| `/` or ⌘/Ctrl / | Fold or unfold the branch |
| ⌘/Ctrl Z, ⇧⌘Z / Ctrl Y | Undo / redo, up to 200 steps. The view stays where it is (see Undo, redo and the view below). |
| ⌘/Ctrl K | While editing: wrap the selected words as a link. Not editing: make the whole topic a link. |
| ⌘/Ctrl ↑ ↓ ← → | Move the current topic one place that way among its siblings, as they are drawn: ↑ ↓ where they are listed one below the other, ← → in the first row of an org chart. In the map layout ← → take a main branch to the other side of the central topic, at about the height it is at. Nothing happens where there is no place that way. The key is taken whether or not anything moves, also while a button or a link of the page has focus, so ⌘← does not send the browser back. It is left alone in a text field or a select, where it belongs to the field, and while a dialog, the link prompt or the Outline panel is open, where none of the editor's keys work. Added 2026-11-16. |
| Alt ↑ / Alt ↓ | Raise or lower importance (Aside ↔ Normal ↔ Highlight ↔ Key) |
| Alt 1 / 2 / 3, Alt 0 | Set priority ①②③, or clear it. Uses `KeyboardEvent.code`, so it also works on macOS, where Option+digit types a symbol. |
| Paste a URL over selected words | Those words become a link |
| Paste multi-line text | Parsed as an outline (headings or nested bullets) and added under the selected topic |
| Paste or drop an image | Attached to the selected topic, or to the topic you dropped it on |
| ⌘/Ctrl C, ⌘/Ctrl X | Copy, or cut, the selected topics with their branches (see Copy and cut below). ⌘/Ctrl V pastes them under the selected topic. |
| Drag a topic onto the middle of another | Moves the whole branch there, as its last child. The middle is what the two edges (next row) leave: half the topic, more of a tall or wide one. The counter badge of a folded topic counts as its topic. So does the toggle of an unfolded one, which shows only under the pointer, except where that spot is a place next to a topic. Dropping a topic into its own branch is refused. |
| Drag a topic to the edge of another | Puts it just before or after that topic, under the same parent. The edge is a quarter of the topic, at most 14 px (24 px in the first row of an org chart): the top and bottom where topics are listed one below the other, the left and right in the first row of an org chart. Just outside a topic (up to 14 px above or below it, within its width; 22 px beside one in an org chart's first row) counts for the nearer topic; further out there is no place. A line shows the place. In the list of an org chart the row under a topic that shows children is its first child, so the bottom edge of such a topic is the place before that child. Added 2026-11-16. |
| Drag a topic onto the central topic (map layout) | It becomes the last main branch, on the side of the half it was dropped on; a line along that side says which. |
| Left-button drag on the background | Draws a selection box: every topic it touches is selected. With Shift it adds to the selection. (XMind's mouse convention, asked for on 2026-11-14.) |
| Drag the square on the corner of the selected topic's image | Resizes the image, keeping its proportions (§3 Images) |
| Drag the bar on the side of the selected topic | Sets where the topic's text wraps (§3 Text width). A click there that does not drag is a click on the topic. |
| Click on the background, or a tap with a finger | Selects nothing (asked for on 2026-11-24). With Shift held it changes nothing. A click of the right or middle button, which move the canvas, does not count. |
| Shift-click a topic, ⌘/Ctrl A, Esc | Add the topic to the selection or take it out; select every topic on screen; back to one selected topic |
| Right- or middle-button drag, wheel, ⌘/Ctrl wheel | Pan, pan, zoom. The right-click menu is suppressed on the editor canvas (on macOS it would open on button-down). |

Several topics selected at once: one of them is the current topic. After a Shift-click that is the topic just added; after a box or select-all it is the topic that was current before, if it is among them, and otherwise the first one in drawing order. Delete removes them all, dragging one moves them all to the place it is dropped, keeping their order in the outline (only the top-most of nested selections move; the root never does; on the left side of the map layout, which runs from the bottom up, they are therefore drawn in the reverse of that order), and importance, priority, marker and a text width step of the Details panel go to all; each is one undo step. Every other action (Tab, Enter, editing, note, link, image, paste, fold, ⌘/Ctrl with an arrow) acts on the current topic and, where it creates a topic, leaves only that one selected. The Details panel then shows only importance, priority, marker and text width. A fold never leaves a hidden topic selected: topics a fold hides leave the selection, and if none is left the folded topic becomes the selected one. In the view-only page, and for a finger on a touch screen, a drag on the background still pans.

Undo, redo and the view (changed 2026-12-19, asked for by the user: every undo of an added topic took the view to the central topic):

- **The view stays.** The canvas follows the selected topic when the selection moves and when a change moves the topic. After an undo or a redo it does not: the user is looking at what the step changes, to see that it went back. The hold lasts until the next change the user makes (a save coming back is none), so a later re-measuring of the text, when a font arrives, does not move the canvas either. Undo of a layout switch still refits the map, as the switch does. A step that changes something out of the view therefore shows nothing; that is the price of not moving. An image that finishes uploading is no change of the user's either, and leaves the view held.
- **One case apart:** when the step takes away every topic that was selected (below), the topic selected instead is brought into view, once, by the least move, and not at all when it is in view already. Without that, undoing a paste higher than the window would leave an empty canvas, with the selected topic out of sight.
- **The selection goes back with the step.** The selected topics that are still there after the step stay selected, as before. When none is (the step took away an added or pasted topic), the selection is what it was when the map gone back to was last the current one: the topic Enter or Tab was pressed on, the topic pasted under. Before, it was the central topic, which is where the view then went, and where the next Enter added a main branch. The editor keeps this beside the history, per map in it (a `WeakMap`, written when a map is left by a change, an undo or a redo), and uses it only in this case: a selection that survives the step is never replaced. The central topic is the last resort.

Copy and cut (added 2026-12-19, asked for by the user; before, only a paste of text from elsewhere existed):

- **What goes:** of the selected topics the top-most, each with its whole branch (folded parts included), in the order of the map. A cut takes what Delete removes, so never the central topic (alone, it is left as it is); a copy with the central topic selected is the whole map as one branch.
- **On the system clipboard: text only.** One topic without subtopics is its line; anything else is nested `- ` bullets, 2 spaces per level, as the Markdown outline writes a line (priority, marker, bold for Key). A topic with nothing to write gets `(image)` or `(no text)`, so that no bullet is empty: an empty one would be skipped when read back, and its subtopics would hang from the wrong topic. Text is the one thing every browser and every other app hands back unchanged; in Notion or an editor it pastes as a nested list.
- **The topics themselves are held by the page** (`topicClipboard.ts`): in the tab, and in the browser's storage (`sketchmap:clipboard`) for the other tabs of the site, together with the text that went to the clipboard and the id of the map. A paste gets them back, with everything a text cannot carry, when the clipboard's text is that text (line ends and the space around it aside). Any other text means something else was copied since, and is read as an outline, as before. The storage is asked first, because it holds what was copied last in any tab. What it gives back is not trusted: a pasted topic is built from the fields a topic has, each checked as a saved map may hold it, with a new id at every paste and without the side of a main branch. With the storage full or blocked the tab alone holds them, and what an earlier copy left in the storage is removed. What was copied stays in the browser's storage until the next copy, as a draft of a map does until it is saved.
- **The same text from somewhere else** must not bring back an older copy (the word "Alpha" copied from the panel after the topic "Alpha", which has a note, was copied). Three things keep what is held true to the clipboard. The editor puts only text on the clipboard, so a clipboard that also holds HTML was written by something else, and is read as an outline. A copy or cut made any other way on the page (text in a field has no HTML) is seen as an event, and nothing is held after it, in any tab. And when another tab copies, a tab drops what it holds in its own memory: the storage has the newer copy, or nothing when that tab could not store it. Topics are held only once their text is on the clipboard, so a refused copy leaves the copy before it in place. What is left: the same text copied as plain text in another app.
- **Images** are kept when the paste is into the map they were copied in. Into another map they are left behind, and a notice counts them: an image is deleted with the map it was added to, so another map must not point at it. A topic that was only an image gets the text `(image)`. Carrying the picture over (a second upload) was left out; it is the natural next step.
- **Writing the clipboard** (`clipboardWrite.ts`) is done from the key press. First the browser's own copy command (`execCommand('copy')`) with a one-time handler of its copy event that sets the text, while the text is selected off screen: this needs no permission and answers at once, and a selection is what makes Safari run the command at all. Nothing gets the focus. Where that is refused, the page asks the browser to write the clipboard (`navigator.clipboard`), which can need a permission (a headless Chromium refuses it) and answers later. If both fail, a notice says so.
- **A cut** removes the topics only once their text is on the clipboard, and only if the map and the selection are still what they were (the asking way of writing answers later). It is one undo step. A key held down copies or cuts once: after a cut the next topic is the selected one, and the repeats would cut topic after topic, each over the one before on the clipboard.
- **The keys are left to the browser** in a text field (a topic's text box, the note, the link field), while a dialog is open, and while text is selected on the page (the map's title, a line of the Details panel): that text is then what copy is for. Nothing on the canvas can be selected as text, so a browser keeps such a selection when the canvas is pressed; the editor's canvas therefore ends it on a press, or a click on a topic and ⌘/Ctrl C would copy the text selected before. Not while a text field has the focus: its caret is a selection too, and Safari's engine takes it away with the rest, after which the field shows the focus and takes no typing (a press on a handle of the canvas leaves the focus in the note). On a focused button or link the keys still copy and cut topics, as undo does.
- **Paste** is unchanged otherwise: under the current topic, as its last children, the first pasted topic selected; with nothing selected, a notice.
- Not built: buttons for the three (a paste from a button must ask the browser to read the clipboard, which prompts), and so no way to do them without a keyboard.

Nothing selected (added 2026-11-24): a click or a tap on the background, or a box that ends up touching nothing (and keeps nothing with Shift), leaves no topic selected. The editor's state then holds no current topic. Every key that acts on a topic (Tab, Enter, Delete, Backspace, Space, F2, a typed character, `/`, Alt with ↑, ↓ or a digit, ⌘/Ctrl K, ⌘/Ctrl with an arrow) is still taken by the editor, so the browser does not act on it, and does nothing. An arrow key selects the topic that was selected last, or the central topic when that one is gone or hidden by a fold; it does not move on from it. Undo, redo and ⌘/Ctrl A work as always; undo and redo then still leave nothing selected. A pasted outline is not added and a notice says to select a topic first (the notice goes away with the next paste that works); a pasted image, or one dropped on the background, is not uploaded and a banner says why; an image dropped on a topic still goes to that topic. Actions that name their topic work as before: dragging a topic, its fold toggle, a double-click to edit, Shift-click (which then selects that topic alone). The toolbar's Child, Sibling and Delete are disabled, and the Details panel, if open, stays in place and says that no topic is selected. A click on the background while a topic is being typed first ends the typing (the text is kept; a new topic still empty is dropped), then selects nothing. The editor ends the typing itself before it changes the selection, because a tap with a finger reaches it before the text box loses focus, and on a phone may take no focus away at all. A click on the background also closes the ⌘/Ctrl K link prompt without applying it, as a click on another topic does. A map opens with its central topic selected, as before. Esc with one topic selected changes nothing.

How the remaining behaviours work:
- **Editing text:**
  - The text is edited in a `<textarea>` placed over the topic, showing the raw text with link syntax.
  - Enter commits, Shift+Enter adds a line break, Esc cancels.
  - A new topic left empty is removed.
- **Opening links:** in the editor, a plain click selects the topic and ⌘/Ctrl-click opens the link in a new tab. In the view page, a plain click opens the link. The details panel lists all links in the topic as normal links too.
- **Details panel**, from top to bottom:
  - the title
  - **Importance**: four buttons, each with a small rough.js preview of the look (Key, Highlight, Normal, Aside)
  - **Priority**: hand-drawn badges ①②③ and "none"
  - **Marker**: the emoji set
  - **Text width**: Narrower, Wider, Automatic, and where the text wraps now
  - the note
  - the list of links
  - the image (add, replace, remove, S/M/L, its size in px)
- **Autosave:** a save is sent 1 s after the last change. The status reads "Saved" or "Saving…", or "Not saved, retrying" while offline. See §8.

## 5. Layouts

All three layouts are pure functions: `layout(tree, measure) → { topics: {id, x, y, w, h, depth, side, color}[], branches: {from, to, path}[] }`.

- **Text measuring:** `measure` uses canvas `measureText` once the fonts have loaded. Tests pass in a fixed-width fake.
- **`map` (default):**
  - The root sits in the centre.
  - First-level branches go right until about half the total height is used, and the rest go left.
  - Reading order runs clockwise, as in XMind: the right side from the top down, the left side from the bottom up.
  - **Sides fixed by hand (2026-11-16).** While no main branch has a `side`, the two sides are balanced as above every time the map is drawn, so a branch that grows can push others across. The first time a main branch is placed by hand in this layout (dropped next to another main branch, dropped on the central topic, or moved with ⌘/Ctrl and an arrow), every main branch gets a `side`: the moved one the side it was put on, the others the side they are shown on. From then on nothing changes sides by itself. A main branch that arrives without a `side` (pasted, moved in while another layout is shown, a floating topic of an imported file) takes the side of the branch before it at that moment (right when there is none) and keeps it: every change to the map writes it down. A new main branch made with Enter gets the side of the branch it was made from; one made from the central topic gets the side with fewer branches (right when equal). A topic that stops being a main branch loses its `side`. The other layouts ignore `side`, and keep it. Replacing the map from the Outline panel, which rebuilds every topic from text, keeps the side of each main branch whose text is still there, as the outline shows it (repeated texts in order); the others are treated as arriving. When no main branch is still there, the sides are balanced automatically again. A map loaded with a `side` on only some main branches (none is saved that way any more) has the others written down in memory at once, by the same rule, and saved with the next change.
  - Branch colours go by position among the main branches, so reordering them changes their colours.
- **`logic`:** every branch goes to the right.
- **`org`:**
  - Top-down. First-level branches spread out horizontally.
  - **From depth 2, children stack vertically under their parent**, the way XMind's org chart does. This fixes the demo's very wide org chart, which was about 7:1 with six branches.
- **Spacing:** horizontal gaps are 70 px from the root and 36 px deeper; vertical gaps are 26 px and 10 px. The test in §10 checks that no two topics overlap.

## 6. Rendering

- **Output:** SVG, drawn with rough.js 4.6.
- **Stable wobble:** each shape's random seed comes from a hash of its topic ID, so the sketchy lines don't jitter on every redraw.

Styles by depth:

| Depth | Style | Text size |
|---|---|---|
| 0 | Rounded box with hachure fill; ink stroke, yellow fill | 28 px |
| 1 | Rounded box with hachure fill; colours from the branch | 20 px |
| 2+ | Underlined text, as in XMind's default | 17 px |

- In `org`, depth 2+ topics are small unfilled boxes instead of underlined text.
- **Branch colours:** six Open Color stroke and fill pairs, assigned to first-level branches in order and inherited below them.
- **Importance looks:**

| Level | Topic | Branch into it |
|---|---|---|
| Key | Strokes ×1.5; solid fill instead of hachure; text +2 px and heavier (drawn with a thin stroke of the same ink, since Excalifont has only one weight). An underlined topic is promoted to a box. | ×1.45 width |
| Highlight | A yellow `#ffe066` highlighter swipe (a rough, slightly skewed polygon) behind each line of text | unchanged |
| Normal | as in the depth table above | unchanged |
| Aside | Dashed grey `#868e96` outline or underline with no fill; grey text, −2 px | dashed, ×0.8 width |

- **Priority badge:** a solid rough circle (red `#e03131`, orange `#f08c00`, blue `#1971c2`) with a white number, sized to the text, placed before the first line.
- **Links:** blue `#1971c2` with a rough underline, as an SVG `<a target="_blank" rel="noopener noreferrer">`.
- **Images:** above the text, with a thin rough frame in the branch colour.
- **Note icon:** a small page drawn in rough strokes. Hovering it shows the note (a native tooltip, cut at 1000 characters). In the view-only page a click, a tap, or Enter/Space on the focused icon opens the whole note in a card hung on the icon and kept inside the page (as wide as the note needs, up to 320 px; under the icon, else above, else on the roomier side made shorter so the icon stays in sight). The card follows its icon when the map moves without a press (zoom, the refit when fonts arrive or the page is resized) and closes once the icon has left the page; a second tap, Esc, the ×, or a press anywhere but on the card or its own icon (which includes starting a drag, a fold, or a press on another note's icon, which then opens that note) closes it. Added 2026-11-14 because a hover tooltip can't be opened on a touch screen. In the editor the note is in the Details panel, and the icon is part of its topic.
- **Fold control:** a small circle at the branch end. When a branch is folded, the circle shows how many topics are hidden.
- **Dark mode:**
  - Like Excalidraw, the drawing gets `invert(93%) hue-rotate(180deg)`.
  - Images sit on a separate, unfiltered layer above the drawing, so photos keep their true colours. A counter-filter can't do this: `hue-rotate(180deg)` pushes saturated colours out of gamut before the drawing's filter, so they clip, measured at up to 110/255 off on yellow.
  - Each image's sketchy frame is drawn on a third layer above the photos, filtered like the drawing, so the frame stays on top of the (opaque) photo — as it does in the exports — and keeps the dark-mode look.
- **Fonts:**
  - Self-hosted. Excalifont's 7 woff2 subsets and Xiaolai's ~210 subsets come from `@excalidraw/excalidraw@0.18.1` and are declared with `unicode-range`, so the browser downloads only the pieces a map uses.
  - Both fonts are OFL-1.1: ship `fonts/OFL.txt` alongside them, and credit them in the app's About.
  - Layout waits up to 2.5 s for the fonts, then falls back to system fonts.

## 7. The Notion embed (`/m/:id`)

- **What you paste into Notion:** the `/m/:id` link, via an `/embed` block.
  - Observed on a public notion.site page: Notion frames an embed directly as an iframe, with scripts, same-origin and popups allowed.
  - You set the height in Notion by dragging.
- **On load:** the page fetches the latest map, fits it to the frame, and shows a "View only" pill and an "Edit in a tab ↗" button.
- **Interaction:**
  - Drag pans the map. ⌘/Ctrl + wheel zooms.
  - A plain mouse wheel scrolls the Notion page, not the map. The embed must not hijack scrolling.
  - Folding in the view changes only that viewer's screen and isn't saved.
  - Clicking a link opens it in a new tab via `window.open`. In the Notion embed this depends on Notion's `allow-popups` sandbox flag.
- **Headers:**
  - `/m/*` sends no `X-Frame-Options` and no `frame-ancestors`, so it can be framed anywhere.
  - `/e/*` and `/` send `frame-ancestors 'none'`. The editor is never framed, which also prevents clickjacking.
- **Updates:** a save is visible on the embed's next load, because R2 reads are strongly consistent (Cloudflare R2 consistency docs). This is why maps are not stored in KV: KV can take "up to 60 seconds or more" to show a change elsewhere (Cloudflare KV docs).
- **Theme** (changed 2026-11-15; the user asked for a place to pick it instead of following the system automatically):
  - One setting for the whole site: `light` (the default when none is saved), `dark` or `system` (follows `prefers-color-scheme`). Stored in R2 as `settings/site.json` (outside `maps/`); anyone may read it (`GET /api/settings`), only the owner may change it (`PUT /api/settings`, same checks as a map save).
  - Picked with three buttons (Light · Dark · System, like the layout switch) on the map list and in the editor's bottom toolbar (the top bar was full). The page changes at once; if the save fails it goes back to the last saved look and says why. One save at a time; a pick made meanwhile waits, and only the latest waiting pick is sent. Every other click is sent, even of the choice the page thinks is saved (another window may have changed it). The buttons are never disabled (a disabled focused control drops focus onto the page, where the editor's keys act on the map) and a mouse press doesn't take focus. A browser-only choice was rejected: the Notion embed runs on another site, so it could never see it.
  - The Worker writes the look into every served page: `data-site-theme` (the setting) and `data-theme` (`?theme=` first, else the setting; absent for `system`), so there is no flash of another theme. Pages are therefore sent `Cache-Control: no-store`, without `ETag`/`Last-Modified`, and the Worker drops `If-None-Match`/`If-Modified-Since` for page paths (no file extension): otherwise Back could show a kept page with an old setting. Other files keep their caching and revalidation, and don't read R2. If R2 can't be read, the page is still served, light.
  - A page the browser restores from memory (`pageshow` with `persisted`), a tab shown again or a window focused again reads `GET /api/settings` and shows it; an answer that a pick or save on that page overtook is dropped. A link's `?theme=` keeps winning unless a pick on that page succeeded.
  - With the Details panel open, the editor's bottom toolbar wraps before reaching it instead of running under it.
  - `?theme=light|dark` on a link still forces that page's look, e.g. for a Notion page whose theme differs from the site's, since an embedded page can't read Notion's theme.

## 8. Backend: Cloudflare Worker + R2

One Worker with static assets serves the built app and `/api/*` on the same origin, so CORS is not needed.

| Method & path | Auth | Does |
|---|---|---|
| `GET /api/maps` | owner | List maps: id, title, updatedAt |
| `POST /api/maps` | owner | Create a map, returns it |
| `GET /api/maps/:id` | none | Read a map (JSON) |
| `PUT /api/maps/:id` | owner | Save. Body: the map. Header `If-Match: <etag>` → `409` if someone else saved first. |
| `DELETE /api/maps/:id` | owner | Delete the map, its images and its backups |
| `POST /api/maps/:id/images` | owner | Upload one image (png/jpeg/webp/gif, ≤ 5 MB), returns `{ key }` |
| `POST /mcp` | an app's pass, or the connector key | The connector for AI apps (section 2) |
| `/.well-known/oauth-*`, `POST /oauth/register`, `POST /oauth/token` | none | How an AI app signs in (section 2) |
| `POST /api/connect` | owner | Allow an app |
| `GET /api/connections`, `DELETE /api/connections/:id` | owner | The connected apps; end one's access |
| `GET /img/:key` | none | Serve the image. Headers: `Cache-Control: public, max-age=31536000, immutable` and `X-Content-Type-Options: nosniff` |

- **Storage:**
  - Maps are stored at `maps/<id>.json` in R2, with title and updatedAt in custom metadata.
  - Saves use R2's conditional `put` (`onlyIf` with the etag) for the 409 check.
  - Listing uses R2 `list({ include: ['customMetadata'] })`, which returns each map's metadata (confirmed in Miniflare). Because `put` replaces custom metadata, every save resends title, updatedAt and version.
- **Auth:** `Authorization: Bearer <owner key>`, compared in constant time, or a Google session cookie (section 2, "Sign in with Google"). Wrong or missing key → 401, with no hint about whether the map exists.
- **Inputs are validated server-side:**
  - The schema is checked with a small zod schema.
  - Link targets are never stored separately: they are derived from topic text by `parseRich`, which yields only http(s) URLs.
  - Size limits are enforced.
  - Image type is checked from the file's magic bytes, not only from the `Content-Type` header.
- **Unused images:** deleting an image from a topic does not delete the file right away, because undo may need it. A clean-up task runs on map delete. A periodic sweep is v2.
- **Static-file caching:** Vite's hashed bundles (`/assets/*-<hash>.*`) and the font subsets (fixed names from the pinned Excalidraw version; `scripts/copy-fonts.mjs` fails if one changes content) are served with `Cache-Control: public, max-age=31536000, immutable`, and a 304 for those files carries the same header. HTML is revalidated on every load, and `/api/*` answers are never stored (`no-store`).

## 9. Import and export

- **Markdown out:** `# Root`, then nested `- ` bullets. Links stay in Markdown syntax, and images become `![](https://<host>/img/<key>)`. It pastes straight into Notion as a nested list.
  - A Key topic is written as `**…**` (bold in Notion).
  - Priority is written as a leading 🔴 / 🟠 / 🔵.
  - Highlight and Aside have no Markdown equivalent Notion understands, so they are dropped. The export says so.
- **Markdown in:**
  - Headings and nested bullets with any indent width are accepted; `[ ]` checkbox prefixes are dropped.
  - A single top-level item becomes the root. Otherwise the items go under a root called "Outline".
  - `![](url)` lines are kept as text in v1.
  - A leading 🔴 / 🟠 / 🔵 becomes priority 1/2/3, and an item wrapped entirely in `**…**` becomes Key, so a Markdown round-trip keeps both.
- **`.xmind` in:**
  - XMind 2020+ files (`content.json`): titles, attached children, plain-text notes, `href` (becomes a link on the whole text), folded state, priority markers (`priority-1` … `priority-9`, where 3 and above become ③), and images from `resources/` — SVG images come along too, drawn into a PNG the same as any other upload.
  - XMind 8 files (`content.xml`): titles, children and notes.
  - Sides: an XMind 2020+ map with the structure `org.xmind.ui.map.unbalanced` says how many main branches are on the right (`right-number`, in an extension of the central topic; seen in two real sample files). The first that many get `side: right` and the rest `left`. Files with other structures carry the same extension as a leftover (seen with clockwise maps, an org chart and a fishbone), so it is ignored there. Not checked: whether XMind lists the left side from the top down or the bottom up; here it is bottom up, as for every map.
  - Floating topics and callouts are attached to the map (floating topics under the root, callouts under their topic); their XMind position is not kept. Styles are not imported. Relationships, boundaries, labels, open task checkboxes and other sheets are dropped, and the import summary lists them.
- **`.excalidraw` out:**
  - Boxes, underlines and branches become rectangles, lines and curved lines; text becomes text elements in Excalifont (fontFamily 5); images become image elements plus `files`.
  - Elements are built through `convertToExcalidrawElements` from `@excalidraw/excalidraw@0.18.1`, loaded only when you export. The arrow-binding format changes after 0.18.1, so this version stays pinned.
  - Mirrors what the canvas shows: folded branches stay folded (with their counter). Notes are not carried; a text element keeps the topic's first link. The editor lists what was left out.
  - Each topic's parts share a group, so a topic moves as one in Excalidraw; branches are unbound lines.
- **SVG and PNG out:**
  - SVG: the rendered SVG, with only the font subsets it uses embedded as data URIs.
  - PNG: that SVG rasterised on a canvas at 2×.

## 10. Errors and testing

**Failure handling:**
- **Save fails or you're offline:**
  - The map is kept as a local draft in `localStorage`.
  - Retries back off over 2, 4, 8 … up to 60 s, and the status shows "Not saved, retrying".
  - On reload, the editor offers to restore a draft that's newer than the server copy.
  - When the browser reports that the connection is back, a retry that is waiting runs at once.
- **A read fails** (loading a map or the map list): after a network error or a 5xx answer the request is tried once more, 0.4 s later, before the error is shown. Writes are never repeated this way; saving has its own retries above.
- **Browser storage is blocked:** the list and the editor fall back to a store that lives as long as the page. The owner key is asked for on every page, and no draft of unsaved changes survives a reload. The embed uses no browser storage at all.
- **409 conflict** (for example, two tabs open): a dialog offers "Load the newer version" or "Keep mine and overwrite".
- **Image problems:** a non-image, an oversized file or a failed upload shows a toast that says why. The topic doesn't change.
- **Unknown map on the view page:** a plain "This map doesn't exist or was deleted" page.
- **Fonts fail to load:** after 2.5 s the map lays out with system fonts.
- **Browsers:** the editor and the embed need Chrome/Edge 123+, Firefox 120+ or Safari 17.5+ (iOS 17.5+ for the Notion iOS app) for `light-dark()`; older browsers still draw the map but lose the app's colours.

**Tests:**
- **Unit (Vitest):**
  - model edits and undo, including importance bumps and priority
  - `parseRich`, including escapes and edge cases
  - wrapping with offsets
  - each layout: snapshot of positions plus a no-overlap check across many random trees
  - Markdown round-trip
  - `.xmind` import from fixture files. XMind 2020+ and XMind 8 samples are needed, ideally real ones from you.
- **Worker:** routes, auth, the 409 conflict, size and type limits, and security headers, tested with `@cloudflare/vitest-plugin`.
- **End-to-end (Playwright):**
  - Create a map; Tab, Enter and typing.
  - Link selected words with ⌘K.
  - Attach an image.
  - Reload: everything persisted.
  - `/m/:id` renders inside an `<iframe>` on a local test page.
  - Paste an image, drop one on a topic, and import an `.xmind` file that carries one.
  - The suite runs in Chromium, WebKit and Firefox against the dev server, and once against the production build with its real headers. The test servers have their own ports and their own storage, emptied at each start.
- **Manual check** for each release: embed `/m/:id` in a real Notion page in the browser and in the desktop app; click a link in the embed (browser and desktop app).

## 11. Delivery in four steps

Each step ends with something usable in Notion.

1. **Usable in Notion:**
   - Worker, R2 and the owner key
   - the map list, the editor (keys, text editing, drag, undo, autosave) and the `map` layout
   - the `/m/:id` embed and SVG/PNG export
   - *Done when:* you can build a map, embed it in a real Notion page, edit it in a tab, and see the change after reloading Notion.
2. **Text in and out:** Markdown in/out, plus the `logic` and `org` layouts (with vertical stacking).
3. **Bring XMind over:**
   - `.xmind` import
   - notes, markers and inline links (`parseRich`, ⌘K, paste-over-selection)
   - importance levels and priority badges, with their sidebar pickers and Alt shortcuts
4. **Richer topics:**
   - images (upload, R2, S/M/L)
   - `.excalidraw` export
   - dark-mode polish

### After the four steps

A fifth, hardening step followed (`docs/superpowers/plans/2026-11-13-step5-hardening.md`): blocked browser storage, retrying when back online, one retry for reads, exports that include text still being typed, year-long caching of hashed files, isolated browser tests, and the browser tests in WebKit and Firefox. It added no features.

## 12. Open questions

1. Product name: "Sketchmap" is a placeholder.
2. Does a `*.workers.dev` embed load in the **Notion desktop app**? **Answered on 2026-11-12: yes.** It loads in both the Notion web app and the desktop app, so no custom domain is needed.
3. Should folding in the embed be remembered per viewer (in `localStorage`)? It's currently not.
4. Would it help to show the map's last-saved time on the embed?
