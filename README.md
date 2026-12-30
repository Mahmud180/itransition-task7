# Task 7 - Tafel

Collaborative drawing board for the iTransition C# track. You pick a nickname, open or create a board, and draw together with everyone else on it in real time. No registration and no accounts.

## Run

You need a PostgreSQL database. The connection string goes in `ConnectionStrings__DefaultConnection` (or `DATABASE_URL`):

    $env:ConnectionStrings__DefaultConnection = "Host=127.0.0.1;Port=5432;Database=tafel;Username=postgres;Password=..."
    dotnet run

Listens on http://localhost:8080 (or the `PORT` environment variable). The app creates its tables in the `task7` schema on startup (`DB_SCHEMA` overrides the name), so it can share a database with other projects.

Docker:

    docker build -t task7 .
    docker run -p 8080:8080 -e ConnectionStrings__DefaultConnection="..." task7

Checks, with the server running:

    pwsh -NoProfile -File .\test.ps1 -Base http://127.0.0.1:8080

`test.ps1` covers the REST endpoints and opens real SignalR connections (three users) to check drawing, revisions, undo/redo, pages, roles, thumbnails and history. It cleans up the boards it creates.

## What it does

- Landing page: enter a nickname, see all boards with a preview image, create a board or open one.
- Board page: the drawing area fills the window apart from the top bar and the tool column. The page is 1920x1080; it fits the window by default, zooms with the wheel or the buttons and pans with the hand tool, space+drag or the scrollbars.
- Tools: pen, line, rectangle, ellipse, text, eraser, and a selection tool to move and resize elements, marquee-select and delete. Eight ink colours plus a custom colour picker, four stroke widths, three fills (outline, soft, solid) and four text sizes. Hold shift to snap a line to 45 degrees or to draw a square or circle. Double-click an element to edit its text.
- Everything is live: strokes appear on other screens while you draw them, with each user's cursor and colour shown, and stay on the board forever.
- Undo / Redo: every action has a title ("Drew a rectangle", "Moved a stroke", "Added page 2"). Undo and Redo work per user and never touch another user's work. If someone else changes an element that is in your undo stack, that entry is dropped, so a later undo cannot overwrite their change. The instructor's example works as described: you draw a circle and a rectangle, someone moves the rectangle, your undo removes the circle and leaves the moved rectangle alone.
- Pages: add, rename, remove and restore pages from the pages drawer. Each page has a live preview. The last page cannot be removed.
- Permissions: every board has a link role (Viewer or Editor by default) and a member list. Roles are Viewer, Editor, Editor + pages and Manager. The creator is the manager and can change other members' roles, rename the board, change the link role and delete the board. Changes apply immediately, without a reload.
- Eraser removes whole elements (click or drag over them), so erasing is undoable like any other action.
- Board list previews are saved by the browser after each change (480x270 JPEG).
- Export: downloads the current page as a 1920x1080 JPEG, without the grid or cursors.
- History drawer: every action of every user on the board, newest first, with the author and time; older entries load on demand.

Keyboard: V select, H hand, P pen, L line, R rectangle, O ellipse, T text, E eraser, Ctrl+Z / Ctrl+Y (or Ctrl+Shift+Z) undo / redo, Delete removes the selection, 0 fits the page, + and - zoom, Esc deselects.

## How it works

The server is ASP.NET Core 9 (minimal API + SignalR) with Npgsql and plain SQL. The browser side is plain ES modules and a Canvas 2D renderer, no framework and no build step.

Every change is an operation with a client-generated id. `BoardStore.ApplyOpAsync` checks the user's role, locks the rows it touches, validates the payload against the current revisions, writes the change and appends the operation to the `ops` table in one transaction. The applied operation (with before/after values, new revisions, sequence number and author) is broadcast to the board's SignalR group, so all clients apply exactly the same data in the same order. Operation ids make retries safe: sending the same operation twice is ignored the second time.

- `element.add` / `element.update` / `element.remove` / `element.restore` carry `expectRev` / `expectRevs`. If someone else changed the element in the meantime the server answers `stale` and nothing is written. That is the second line of defence behind the undo-stack rule.
- `page.add` / `page.rename` / `page.remove` / `page.restore`, `board.rename`, `board.settings` and `member.role` work the same way with page revisions.
- Each user has their own `userId` (a GUID kept in localStorage), nickname and colour; the server derives the colour from the id and stores the member row on first join.
- On reconnect the client rejoins the board and pulls the operations it missed with `GET /api/boards/{id}/ops?since=<seq>`, so a short connection drop does not lose anything.

Endpoints:

- `GET /health`
- `GET /api/boards`
- `POST /api/boards` - `{ title, defaultRole }`
- `GET /api/boards/{id}` - board, role, members, pages, elements, recent ops and latest sequence number
- `GET /api/boards/{id}/ops?since=` - operations after a sequence number, ascending
- `GET /api/boards/{id}/history?before=&limit=` - operations newest first
- `PUT /api/boards/{id}/thumbnail` - `{ thumbnail }` data URL, editor and up
- `DELETE /api/boards/{id}` - manager only
- `/hub` - SignalR: `JoinBoard`, `LeaveBoard`, `SendOp`, `SetActivePage`, `Cursor`, `Preview`; events `OpApplied`, `PresenceChanged`, `MemberJoined`, `Cursor`, `Preview`

REST requests carry the user in `X-User-Id` and `X-User-Name` headers; the hub takes `userId` and `nickname` in the query string.

Files:

- `Program.cs` - endpoints, static files, SPA fallback
- `Db.cs` - connection setup and schema creation
- `BoardStore.cs` - boards, members, pages, elements, operations
- `Realtime/BoardHub.cs`, `Realtime/PresenceTracker.cs` - hub and who is on which board
- `wwwroot/index.html`, `wwwroot/css/app.css` - the single page shell and styles
- `wwwroot/js/canvas.js` - viewport, tools, selection, text editing, remote cursors and previews
- `wwwroot/js/board.js` - board screen: undo/redo, pages, history, access, export, thumbnails
- `wwwroot/js/store.js` - client state, inverse operations, conflict handling
- `wwwroot/js/realtime.js`, `api.js`, `landing.js`, `render.js`, `ui.js`, `main.js` - SignalR wrapper, REST calls, landing page, element rendering, small helpers, router
- `render.yaml`, `Dockerfile` - Render blueprint and container build

## Third-party stuff

- [Npgsql](https://www.npgsql.org/) 9.0.4 - PostgreSQL driver
- [ASP.NET Core SignalR](https://learn.microsoft.com/aspnet/core/signalr/introduction) server, and the official SignalR JavaScript client 11.0.0 bundled in `wwwroot/lib/signalr.min.js`
- Fonts: Inter and Lora (SIL Open Font License), bundled in `wwwroot/fonts`
- No JavaScript libraries besides SignalR.
