using System.Text.Json;
using Npgsql;
using NpgsqlTypes;

namespace Task7;

public static class Roles
{
    public static readonly string[] All = ["view", "edit", "pages", "manage"];
    public static readonly string[] Defaults = ["view", "edit", "pages"];

    public static bool Valid(string? role) => role is "view" or "edit" or "pages" or "manage";

    public static bool ValidDefault(string? role) => role is "view" or "edit" or "pages";

    public static int Rank(string? role) => role switch
    {
        "view" => 1,
        "edit" => 2,
        "pages" => 3,
        "manage" => 4,
        _ => 0,
    };
}

public sealed class OpError(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

public sealed class BoardStore
{
    private static readonly string[] ElementTypes = ["stroke", "line", "rect", "ellipse", "text"];
    private static readonly string[] Palette =
    [
        "#d6492f", "#1f7a7a", "#3a5ba0", "#7b4b8a", "#b5761a",
        "#5b7f4b", "#a23b5e", "#2f6f9f", "#8a5a2b", "#4d6b5c",
    ];
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private readonly NpgsqlDataSource _db;

    public BoardStore(Db db)
    {
        _db = db.Source;
    }

    public static string ColorFor(Guid userId)
    {
        uint hash = 2166136261;
        foreach (var b in userId.ToByteArray())
        {
            hash ^= b;
            hash *= 16777619;
        }
        return Palette[hash % Palette.Length];
    }

    private static string CleanName(string? name)
    {
        var n = (name ?? "").Trim();
        if (n.Length == 0) n = "Guest";
        return n.Length > 24 ? n[..24] : n;
    }

    private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, JsonOpts);

    private static JsonElement ParseJson(string text) => JsonDocument.Parse(text).RootElement.Clone();

    private static OpResult Fail(string code, string message) => new(false, null, code, message);

    private static string? RequiredRole(string kind) => kind switch
    {
        "element.add" or "element.update" or "element.remove" or "element.restore" => "edit",
        "page.add" or "page.rename" or "page.remove" or "page.restore" => "pages",
        "board.rename" or "board.settings" or "member.role" => "manage",
        _ => null,
    };

    private static string ForbiddenMessage(string kind, string need) => kind switch
    {
        "element.add" or "element.update" or "element.remove" or "element.restore" =>
            "You don't have permission to draw on this board. Ask a manager to change your role.",
        "page.add" or "page.rename" or "page.remove" or "page.restore" =>
            "You don't have permission to change pages on this board.",
        _ => "Only board managers can do that.",
    };

    private static string CleanTitle(string? title, string kind)
    {
        var t = (title ?? "").Trim();
        if (t.Length == 0)
        {
            t = kind switch
            {
                "element.add" => "Add element",
                "element.update" => "Change element",
                "element.remove" => "Erase",
                "element.restore" => "Restore",
                "page.add" => "Add page",
                "page.rename" => "Rename page",
                "page.remove" => "Remove page",
                "page.restore" => "Restore page",
                "board.rename" => "Rename board",
                "board.settings" => "Change board access",
                "member.role" => "Change member role",
                _ => "Action",
            };
        }
        return t.Length > 140 ? t[..140] : t;
    }

    private static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static Guid? GuidOf(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && Guid.TryParse(v.GetString(), out var g) ? g : null;

    private static JsonElement? Obj(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object ? v : null;

    private static int? IntOf(JsonElement e, string name)
    {
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n)) return n;
        return null;
    }

    private static List<Guid> Guids(JsonElement e, string name)
    {
        var list = new List<Guid>();
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in v.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && Guid.TryParse(item.GetString(), out var g)) list.Add(g);
            }
        }
        return list;
    }

    private static Dictionary<Guid, int> RevMap(JsonElement e, string name)
    {
        var map = new Dictionary<Guid, int>();
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in v.EnumerateObject())
            {
                if (Guid.TryParse(prop.Name, out var g) && prop.Value.ValueKind == JsonValueKind.Number && prop.Value.TryGetInt32(out var rev))
                {
                    map[g] = rev;
                }
            }
        }
        return map;
    }

    public async Task<List<BoardDto>> GetBoardsAsync()
    {
        var list = new List<BoardDto>();
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            SELECT b.id, b.title, b.default_role, b.created_by, b.created_by_name, b.created_at, b.updated_at, b.thumbnail,
                   (SELECT count(*) FROM pages p WHERE p.board_id = b.id AND NOT p.deleted)::int,
                   (SELECT count(*) FROM elements e WHERE e.board_id = b.id AND NOT e.deleted)::int
            FROM boards b
            ORDER BY b.updated_at DESC
            LIMIT 200
            """, conn);
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync())
        {
            list.Add(new BoardDto(
                r.GetGuid(0),
                r.GetString(1),
                r.GetString(2),
                r.GetGuid(3),
                r.GetString(4),
                new DateTimeOffset(r.GetDateTime(5)),
                new DateTimeOffset(r.GetDateTime(6)),
                r.GetInt32(8),
                r.GetInt32(9),
                r.IsDBNull(7) ? null : r.GetString(7)));
        }
        return list;
    }

    public async Task<Guid> CreateBoardAsync(Guid userId, string userName, string? title, string? defaultRole)
    {
        var cleanTitle = (title ?? "").Trim();
        if (cleanTitle.Length == 0) cleanTitle = "Untitled board";
        if (cleanTitle.Length > 60) throw new OpError("bad_request", "Board title must be 60 characters or fewer.");

        var role = string.IsNullOrEmpty(defaultRole) ? "edit" : defaultRole;
        if (!Roles.ValidDefault(role)) throw new OpError("bad_request", "Invalid default role.");

        var boardId = Guid.NewGuid();
        var pageId = Guid.NewGuid();
        var opId = Guid.NewGuid();

        await using var conn = await _db.OpenConnectionAsync();
        await using var tx = await conn.BeginTransactionAsync();
        await using (var cmd = new NpgsqlCommand("""
            INSERT INTO boards (id, title, default_role, created_by, created_by_name, seq)
            VALUES (@id, @t, @r, @u, @n, 1);
            INSERT INTO board_members (board_id, user_id, nickname, color, role)
            VALUES (@id, @u, @n, @c, 'manage');
            INSERT INTO pages (id, board_id, title, position, width, height, rev)
            VALUES (@p, @id, 'Page 1', 1, 1920, 1080, 1);
            INSERT INTO ops (board_id, seq, id, user_id, user_name, kind, title, payload)
            VALUES (@id, 1, @op, @u, @n, 'board.create', 'Created the board', '{}'::jsonb);
            """, conn, tx))
        {
            cmd.Parameters.AddWithValue("id", boardId);
            cmd.Parameters.AddWithValue("t", cleanTitle);
            cmd.Parameters.AddWithValue("r", role);
            cmd.Parameters.AddWithValue("u", userId);
            cmd.Parameters.AddWithValue("n", CleanName(userName));
            cmd.Parameters.AddWithValue("c", ColorFor(userId));
            cmd.Parameters.AddWithValue("p", pageId);
            cmd.Parameters.AddWithValue("op", opId);
            await cmd.ExecuteNonQueryAsync();
        }
        await tx.CommitAsync();
        return boardId;
    }

    public async Task<BoardStateDto?> GetBoardStateAsync(Guid boardId, Guid userId, string nickname)
    {
        await using var conn = await _db.OpenConnectionAsync();

        BoardDto? board = null;
        long seq = 0;
        await using (var cmd = new NpgsqlCommand("""
            SELECT id, title, default_role, created_by, created_by_name, created_at, updated_at, seq, thumbnail
            FROM boards WHERE id = @id
            """, conn))
        {
            cmd.Parameters.AddWithValue("id", boardId);
            await using var r = await cmd.ExecuteReaderAsync();
            if (await r.ReadAsync())
            {
                seq = r.GetInt64(7);
                board = new BoardDto(
                    r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetGuid(3), r.GetString(4),
                    new DateTimeOffset(r.GetDateTime(5)), new DateTimeOffset(r.GetDateTime(6)), 0, 0,
                    r.IsDBNull(8) ? null : r.GetString(8));
            }
        }
        if (board is null) return null;

        string myRole;
        string myColor;
        await using (var cmd = new NpgsqlCommand("""
            INSERT INTO board_members (board_id, user_id, nickname, color, role)
            VALUES (@b, @u, @n, @c, (SELECT default_role FROM boards WHERE id = @b))
            ON CONFLICT (board_id, user_id) DO UPDATE SET nickname = EXCLUDED.nickname
            RETURNING role, color
            """, conn))
        {
            cmd.Parameters.AddWithValue("b", boardId);
            cmd.Parameters.AddWithValue("u", userId);
            cmd.Parameters.AddWithValue("n", CleanName(nickname));
            cmd.Parameters.AddWithValue("c", ColorFor(userId));
            await using var r = await cmd.ExecuteReaderAsync();
            await r.ReadAsync();
            myRole = r.GetString(0);
            myColor = r.GetString(1);
        }

        var members = new List<MemberDto>();
        await using (var cmd = new NpgsqlCommand("""
            SELECT user_id, nickname, color, role, joined_at
            FROM board_members WHERE board_id = @b ORDER BY joined_at
            """, conn))
        {
            cmd.Parameters.AddWithValue("b", boardId);
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync())
            {
                members.Add(new MemberDto(r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetString(3), new DateTimeOffset(r.GetDateTime(4))));
            }
        }

        var pages = new List<PageDto>();
        await using (var cmd = new NpgsqlCommand("""
            SELECT id, title, position, width, height, rev
            FROM pages WHERE board_id = @b AND NOT deleted ORDER BY position
            """, conn))
        {
            cmd.Parameters.AddWithValue("b", boardId);
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync())
            {
                pages.Add(new PageDto(r.GetGuid(0), r.GetString(1), r.GetInt32(2), r.GetInt32(3), r.GetInt32(4), r.GetInt32(5)));
            }
        }

        var elements = new List<ElementDto>();
        await using (var cmd = new NpgsqlCommand("""
            SELECT id, page_id, type, data::text, z, rev, created_by, updated_by
            FROM elements WHERE board_id = @b AND NOT deleted ORDER BY z
            """, conn))
        {
            cmd.Parameters.AddWithValue("b", boardId);
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync())
            {
                elements.Add(new ElementDto(
                    r.GetGuid(0), r.GetGuid(1), r.GetString(2), ParseJson(r.GetString(3)),
                    r.GetInt64(4), r.GetInt32(5), r.GetGuid(6), r.GetGuid(7)));
            }
        }

        var ops = new List<OpDto>();
        await using (var cmd = new NpgsqlCommand("""
            SELECT seq, id, board_id, page_id, user_id, user_name, kind, title, payload::text, undo_of, created_at
            FROM ops WHERE board_id = @b ORDER BY seq DESC LIMIT 80
            """, conn))
        {
            cmd.Parameters.AddWithValue("b", boardId);
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync()) ops.Add(ReadOp(r));
        }

        return new BoardStateDto(board, myRole, myColor, [.. members], [.. pages], [.. elements], seq, [.. ops]);
    }

    public async Task<(string Role, string Color, string Nickname)?> EnsureMemberAsync(Guid boardId, Guid userId, string nickname)
    {
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            INSERT INTO board_members (board_id, user_id, nickname, color, role)
            SELECT @b, @u, @n, @c, b.default_role FROM boards b WHERE b.id = @b
            ON CONFLICT (board_id, user_id) DO UPDATE SET nickname = EXCLUDED.nickname
            RETURNING role, color, nickname
            """, conn);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("u", userId);
        cmd.Parameters.AddWithValue("n", CleanName(nickname));
        cmd.Parameters.AddWithValue("c", ColorFor(userId));
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return (r.GetString(0), r.GetString(1), r.GetString(2));
    }

    public async Task<MemberDto?> GetMemberAsync(Guid boardId, Guid userId)
    {
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            SELECT user_id, nickname, color, role, joined_at
            FROM board_members WHERE board_id = @b AND user_id = @u
            """, conn);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("u", userId);
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return new MemberDto(r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetString(3), new DateTimeOffset(r.GetDateTime(4)));
    }

    public async Task<OpDto[]> GetOpsSinceAsync(Guid boardId, long since)
    {
        var list = new List<OpDto>();
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            SELECT seq, id, board_id, page_id, user_id, user_name, kind, title, payload::text, undo_of, created_at
            FROM ops WHERE board_id = @b AND seq > @s ORDER BY seq LIMIT 2000
            """, conn);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("s", since);
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync()) list.Add(ReadOp(r));
        return [.. list];
    }

    public async Task<OpDto[]> GetHistoryAsync(Guid boardId, long? beforeSeq, int? limit)
    {
        var take = Math.Clamp(limit ?? 80, 1, 300);
        var list = new List<OpDto>();
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            SELECT seq, id, board_id, page_id, user_id, user_name, kind, title, payload::text, undo_of, created_at
            FROM ops WHERE board_id = @b AND (@before = 0 OR seq < @before) ORDER BY seq DESC LIMIT @take
            """, conn);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("before", beforeSeq ?? 0);
        cmd.Parameters.AddWithValue("take", take);
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync()) list.Add(ReadOp(r));
        return [.. list];
    }

    private static OpDto ReadOp(NpgsqlDataReader r) => new(
        r.GetInt64(0),
        r.GetGuid(1),
        r.GetGuid(2),
        r.IsDBNull(3) ? null : r.GetGuid(3),
        r.GetGuid(4),
        r.GetString(5),
        r.GetString(6),
        r.GetString(7),
        ParseJson(r.GetString(8)),
        r.IsDBNull(9) ? null : r.GetGuid(9),
        new DateTimeOffset(r.GetDateTime(10)));

    public async Task<bool> SetThumbnailAsync(Guid boardId, Guid userId, string? thumbnail)
    {
        if (string.IsNullOrEmpty(thumbnail)) return false;
        var okPrefix = thumbnail.StartsWith("data:image/jpeg;base64,") || thumbnail.StartsWith("data:image/png;base64,");
        if (!okPrefix || thumbnail.Length > 300_000) throw new OpError("bad_request", "Thumbnail must be a small JPEG or PNG image.");

        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            UPDATE boards SET thumbnail = @t
            WHERE id = @b AND EXISTS (
                SELECT 1 FROM board_members m
                WHERE m.board_id = @b AND m.user_id = @u AND m.role IN ('edit', 'pages', 'manage'))
            """, conn);
        cmd.Parameters.AddWithValue("t", thumbnail);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("u", userId);
        return await cmd.ExecuteNonQueryAsync() > 0;
    }

    public async Task<bool> DeleteBoardAsync(Guid boardId, Guid userId)
    {
        await using var conn = await _db.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("""
            DELETE FROM boards b
            WHERE b.id = @b AND EXISTS (
                SELECT 1 FROM board_members m
                WHERE m.board_id = @b AND m.user_id = @u AND m.role = 'manage')
            """, conn);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("u", userId);
        return await cmd.ExecuteNonQueryAsync() > 0;
    }

    public async Task<OpResult> ApplyOpAsync(Guid boardId, Guid userId, OpRequest req)
    {
        if (req is null || req.Id == Guid.Empty) return Fail("bad_request", "Missing operation id.");
        var kind = req.Kind ?? "";
        var need = RequiredRole(kind);
        if (need is null) return Fail("bad_request", "Unknown action.");

        await using var conn = await _db.OpenConnectionAsync();
        await using var tx = await conn.BeginTransactionAsync();
        try
        {
            var board = await LockBoardAsync(conn, tx, boardId)
                ?? throw new OpError("not_found", "This board no longer exists.");

            var member = await GetMemberAsync(conn, tx, boardId, userId)
                ?? throw new OpError("forbidden", "You are not a member of this board.");
            if (Roles.Rank(member.Role) < Roles.Rank(need))
            {
                throw new OpError("forbidden", ForbiddenMessage(kind, need));
            }

            var existing = await FindOpAsync(conn, tx, boardId, req.Id);
            if (existing is not null)
            {
                await tx.RollbackAsync();
                return new OpResult(true, existing, null, null);
            }

            var payload = req.Payload.ValueKind == JsonValueKind.Object
                ? req.Payload
                : JsonDocument.Parse("{}").RootElement;
            var title = CleanTitle(req.Title, kind);
            Guid? pageId = req.PageId;
            JsonElement applied;

            switch (kind)
            {
                case "board.rename":
                {
                    var newTitle = (Str(payload, "title") ?? "").Trim();
                    if (newTitle.Length is 0 or > 60) throw new OpError("bad_request", "Board title must be 1–60 characters.");
                    applied = Json(new { before = board.Title, after = newTitle });
                    await Exec(conn, tx, "UPDATE boards SET title = @v WHERE id = @b", ("v", newTitle), ("b", boardId));
                    pageId = null;
                    break;
                }

                case "board.settings":
                {
                    var role = Str(payload, "defaultRole");
                    if (!Roles.ValidDefault(role)) throw new OpError("bad_request", "Invalid default role.");
                    applied = Json(new { before = board.DefaultRole, after = role });
                    await Exec(conn, tx, "UPDATE boards SET default_role = @v WHERE id = @b", ("v", role!), ("b", boardId));
                    pageId = null;
                    break;
                }

                case "member.role":
                {
                    var target = GuidOf(payload, "userId") ?? throw new OpError("bad_request", "Missing member id.");
                    var role = Str(payload, "role");
                    if (!Roles.Valid(role)) throw new OpError("bad_request", "Invalid role.");
                    if (target == board.CreatedBy) throw new OpError("bad_request", "The board owner's role can't be changed.");
                    if (target == userId) throw new OpError("bad_request", "You can't change your own role.");

                    string? before;
                    await using (var cmd = new NpgsqlCommand("SELECT role FROM board_members WHERE board_id = @b AND user_id = @u FOR UPDATE", conn, tx))
                    {
                        cmd.Parameters.AddWithValue("b", boardId);
                        cmd.Parameters.AddWithValue("u", target);
                        before = await cmd.ExecuteScalarAsync() as string;
                    }
                    if (before is null) throw new OpError("not_found", "That member is no longer on the board.");
                    if (before == role) throw new OpError("bad_request", "That member already has this role.");

                    await Exec(conn, tx, "UPDATE board_members SET role = @r WHERE board_id = @b AND user_id = @u",
                        ("r", role!), ("b", boardId), ("u", target));
                    applied = Json(new { userId = target, before, after = role });
                    pageId = null;
                    break;
                }

                case "page.add":
                {
                    var id = GuidOf(payload, "id") ?? throw new OpError("bad_request", "Missing page id.");
                    var newTitle = (Str(payload, "title") ?? "").Trim();
                    if (newTitle.Length == 0) newTitle = "Untitled page";
                    if (newTitle.Length > 40) throw new OpError("bad_request", "Page title must be 40 characters or fewer.");

                    int position;
                    await using (var cmd = new NpgsqlCommand("SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE board_id = @b", conn, tx))
                    {
                        cmd.Parameters.AddWithValue("b", boardId);
                        position = Convert.ToInt32(await cmd.ExecuteScalarAsync());
                    }
                    await Exec(conn, tx, """
                        INSERT INTO pages (id, board_id, title, position, width, height, rev)
                        VALUES (@p, @b, @t, @pos, 1920, 1080, 1)
                        """, ("p", id), ("b", boardId), ("t", newTitle), ("pos", position));
                    applied = Json(new { page = new { id, title = newTitle, position, width = 1920, height = 1080, rev = 1 } });
                    pageId = id;
                    break;
                }

                case "page.rename":
                {
                    var id = GuidOf(payload, "id") ?? throw new OpError("bad_request", "Missing page id.");
                    var newTitle = (Str(payload, "title") ?? "").Trim();
                    if (newTitle.Length is 0 or > 40) throw new OpError("bad_request", "Page title must be 1–40 characters.");
                    var expect = IntOf(payload, "expectRev");

                    var row = await LockPageAsync(conn, tx, boardId, id) ?? throw new OpError("stale", "That page was changed by someone else.");
                    if (row.Deleted || (expect is not null && expect != row.Rev)) throw new OpError("stale", "That page was changed by someone else.");
                    if (row.Title == newTitle) throw new OpError("bad_request", "That is already the page title.");

                    await Exec(conn, tx, "UPDATE pages SET title = @t, rev = rev + 1, updated_at = now() WHERE id = @p",
                        ("t", newTitle), ("p", id));
                    applied = Json(new { id, before = row.Title, after = newTitle, rev = row.Rev + 1 });
                    pageId = id;
                    break;
                }

                case "page.remove":
                {
                    var id = GuidOf(payload, "id") ?? throw new OpError("bad_request", "Missing page id.");
                    var expect = IntOf(payload, "expectRev");
                    var row = await LockPageAsync(conn, tx, boardId, id) ?? throw new OpError("stale", "That page was changed by someone else.");
                    if (row.Deleted || (expect is not null && expect != row.Rev)) throw new OpError("stale", "That page was changed by someone else.");

                    int count;
                    await using (var cmd = new NpgsqlCommand("SELECT count(*)::int FROM pages WHERE board_id = @b AND NOT deleted", conn, tx))
                    {
                        cmd.Parameters.AddWithValue("b", boardId);
                        count = (int)(await cmd.ExecuteScalarAsync())!;
                    }
                    if (count <= 1) throw new OpError("bad_request", "A board needs at least one page.");

                    await Exec(conn, tx, "UPDATE pages SET deleted = true, rev = rev + 1, updated_at = now() WHERE id = @p", ("p", id));
                    applied = Json(new { page = new { id, title = row.Title, position = row.Position, rev = row.Rev + 1 } });
                    pageId = id;
                    break;
                }

                case "page.restore":
                {
                    var page = Obj(payload, "page") ?? throw new OpError("bad_request", "Missing page.");
                    var id = GuidOf(page, "id") ?? throw new OpError("bad_request", "Missing page id.");
                    var expect = IntOf(payload, "expectRev");
                    var row = await LockPageAsync(conn, tx, boardId, id) ?? throw new OpError("stale", "That page was changed by someone else.");
                    if (!row.Deleted || expect is null || expect != row.Rev) throw new OpError("stale", "That page was changed by someone else.");

                    await Exec(conn, tx, "UPDATE pages SET deleted = false, rev = rev + 1, updated_at = now() WHERE id = @p", ("p", id));
                    applied = Json(new { page = new { id, title = row.Title, position = row.Position, rev = row.Rev + 1 } });
                    pageId = id;
                    break;
                }

                case "element.add":
                {
                    var id = GuidOf(payload, "id") ?? throw new OpError("bad_request", "Missing element id.");
                    var pid = GuidOf(payload, "pageId") ?? throw new OpError("bad_request", "Missing page id.");
                    var type = Str(payload, "type") ?? "";
                    if (!ElementTypes.Contains(type)) throw new OpError("bad_request", "Unknown element type.");
                    var data = Obj(payload, "data") ?? throw new OpError("bad_request", "Missing element data.");

                    if (!await PageIsOpenAsync(conn, tx, boardId, pid)) throw new OpError("page_missing", "That page was removed.");

                    long z;
                    await using (var cmd = new NpgsqlCommand("SELECT COALESCE(MAX(z), 0) + 1 FROM elements WHERE board_id = @b", conn, tx))
                    {
                        cmd.Parameters.AddWithValue("b", boardId);
                        z = Convert.ToInt64(await cmd.ExecuteScalarAsync());
                    }

                    await using (var cmd = new NpgsqlCommand("""
                        INSERT INTO elements (id, board_id, page_id, type, data, z, rev, created_by, updated_by)
                        VALUES (@id, @b, @p, @type, @data, @z, 1, @u, @u)
                        """, conn, tx))
                    {
                        cmd.Parameters.AddWithValue("id", id);
                        cmd.Parameters.AddWithValue("b", boardId);
                        cmd.Parameters.AddWithValue("p", pid);
                        cmd.Parameters.AddWithValue("type", type);
                        cmd.Parameters.Add("data", NpgsqlDbType.Jsonb).Value = data.GetRawText();
                        cmd.Parameters.AddWithValue("z", z);
                        cmd.Parameters.AddWithValue("u", userId);
                        await cmd.ExecuteNonQueryAsync();
                    }

                    applied = Json(new { id, pageId = pid, type, data = data.Clone(), z, rev = 1, createdBy = userId });
                    pageId = pid;
                    break;
                }

                case "element.update":
                {
                    var id = GuidOf(payload, "id") ?? throw new OpError("bad_request", "Missing element id.");
                    var set = Obj(payload, "set") ?? throw new OpError("bad_request", "Missing update values.");
                    var expect = IntOf(payload, "expectRev");

                    Guid elPage;
                    JsonElement beforeData;
                    long beforeZ;
                    int rev;
                    await using (var cmd = new NpgsqlCommand("""
                        SELECT e.page_id, e.data::text, e.z, e.rev, e.deleted, p.deleted
                        FROM elements e JOIN pages p ON p.id = e.page_id
                        WHERE e.board_id = @b AND e.id = @id
                        FOR UPDATE OF e
                        """, conn, tx))
                    {
                        cmd.Parameters.AddWithValue("b", boardId);
                        cmd.Parameters.AddWithValue("id", id);
                        await using var r = await cmd.ExecuteReaderAsync();
                        if (!await r.ReadAsync()) throw new OpError("stale", "That element was changed by someone else.");
                        if (r.GetBoolean(4) || r.GetBoolean(5) || (expect is not null && expect != r.GetInt32(3)))
                        {
                            throw new OpError("stale", "That element was changed by someone else.");
                        }
                        elPage = r.GetGuid(0);
                        beforeData = ParseJson(r.GetString(1));
                        beforeZ = r.GetInt64(2);
                        rev = r.GetInt32(3);
                    }

                    var afterData = set.TryGetProperty("data", out var dv) ? dv.Clone() : beforeData;
                    var afterZ = set.TryGetProperty("z", out var zv) && zv.ValueKind == JsonValueKind.Number && zv.TryGetInt64(out var zz) ? zz : beforeZ;

                    await using (var cmd = new NpgsqlCommand("""
                        UPDATE elements SET data = @d, z = @z, rev = rev + 1, updated_by = @u, updated_at = now()
                        WHERE id = @id
                        """, conn, tx))
                    {
                        cmd.Parameters.AddWithValue("id", id);
                        cmd.Parameters.Add("d", NpgsqlDbType.Jsonb).Value = afterData.GetRawText();
                        cmd.Parameters.AddWithValue("z", afterZ);
                        cmd.Parameters.AddWithValue("u", userId);
                        await cmd.ExecuteNonQueryAsync();
                    }

                    applied = Json(new
                    {
                        id,
                        pageId = elPage,
                        before = new { data = beforeData, z = beforeZ },
                        after = new { data = afterData, z = afterZ },
                        rev = rev + 1,
                    });
                    pageId = elPage;
                    break;
                }

                case "element.remove":
                {
                    var ids = Guids(payload, "ids");
                    if (ids.Count == 0) throw new OpError("bad_request", "Missing element ids.");
                    if (ids.Count > 500) throw new OpError("bad_request", "Too many elements in one action.");
                    var expectRevs = RevMap(payload, "expectRevs");
                    var removed = new List<object>();
                    Guid? firstPage = null;

                    foreach (var id in ids.Distinct())
                    {
                        Guid elPage;
                        string elType;
                        JsonElement data;
                        long z;
                        int rev;
                        Guid createdBy;
                        await using (var cmd = new NpgsqlCommand("""
                            SELECT e.page_id, e.type, e.data::text, e.z, e.rev, e.deleted, p.deleted, e.created_by
                            FROM elements e JOIN pages p ON p.id = e.page_id
                            WHERE e.board_id = @b AND e.id = @id
                            FOR UPDATE OF e
                            """, conn, tx))
                        {
                            cmd.Parameters.AddWithValue("b", boardId);
                            cmd.Parameters.AddWithValue("id", id);
                            await using var r = await cmd.ExecuteReaderAsync();
                            if (!await r.ReadAsync())
                            {
                                if (expectRevs.ContainsKey(id)) throw new OpError("stale", "That element was changed by someone else.");
                                continue;
                            }
                            var deleted = r.GetBoolean(5);
                            var pageDeleted = r.GetBoolean(6);
                            rev = r.GetInt32(4);
                            if (deleted)
                            {
                                if (expectRevs.ContainsKey(id)) throw new OpError("stale", "That element was changed by someone else.");
                                continue;
                            }
                            if (expectRevs.TryGetValue(id, out var expected) && expected != rev)
                            {
                                throw new OpError("stale", "That element was changed by someone else.");
                            }
                            if (pageDeleted)
                            {
                                if (expectRevs.ContainsKey(id)) throw new OpError("stale", "That element was changed by someone else.");
                                throw new OpError("page_missing", "That page was removed.");
                            }
                            elPage = r.GetGuid(0);
                            elType = r.GetString(1);
                            data = ParseJson(r.GetString(2));
                            z = r.GetInt64(3);
                            createdBy = r.GetGuid(7);
                        }

                        await Exec(conn, tx, "UPDATE elements SET deleted = true, rev = rev + 1, updated_by = @u, updated_at = now() WHERE id = @id",
                            ("u", userId), ("id", id));
                        removed.Add(new { id, pageId = elPage, type = elType, data, z, rev = rev + 1, createdBy });
                        firstPage ??= elPage;
                    }

                    if (removed.Count == 0) throw new OpError("stale", "Those elements were already removed.");
                    applied = Json(new { elements = removed });
                    pageId = firstPage;
                    break;
                }

                case "element.restore":
                {
                    if (!payload.TryGetProperty("elements", out var arr) || arr.ValueKind != JsonValueKind.Array)
                    {
                        throw new OpError("bad_request", "Missing elements.");
                    }
                    var expectRevs = RevMap(payload, "expectRevs");
                    var restored = new List<object>();
                    var items = arr.EnumerateArray().ToList();
                    if (items.Count == 0 || items.Count > 500) throw new OpError("bad_request", "Invalid element list.");

                    foreach (var el in items)
                    {
                        var id = GuidOf(el, "id") ?? throw new OpError("bad_request", "Missing element id.");
                        var pid = GuidOf(el, "pageId") ?? throw new OpError("bad_request", "Missing page id.");
                        var type = Str(el, "type") ?? "";
                        if (!ElementTypes.Contains(type)) throw new OpError("bad_request", "Unknown element type.");
                        var data = Obj(el, "data") ?? throw new OpError("bad_request", "Missing element data.");
                        if (!el.TryGetProperty("z", out var zv) || zv.ValueKind != JsonValueKind.Number || !zv.TryGetInt64(out var z))
                        {
                            throw new OpError("bad_request", "Missing element z.");
                        }
                        if (!expectRevs.TryGetValue(id, out var expected)) throw new OpError("stale", "That element was changed by someone else.");

                        int rev;
                        Guid createdBy;
                        await using (var cmd = new NpgsqlCommand("""
                            SELECT e.rev, e.deleted, e.page_id, p.deleted, e.created_by
                            FROM elements e JOIN pages p ON p.id = e.page_id
                            WHERE e.board_id = @b AND e.id = @id
                            FOR UPDATE OF e
                            """, conn, tx))
                        {
                            cmd.Parameters.AddWithValue("b", boardId);
                            cmd.Parameters.AddWithValue("id", id);
                            await using var r = await cmd.ExecuteReaderAsync();
                            if (!await r.ReadAsync()) throw new OpError("stale", "That element was changed by someone else.");
                            if (!r.GetBoolean(1) || r.GetInt32(0) != expected || r.GetBoolean(3) || r.GetGuid(2) != pid)
                            {
                                throw new OpError("stale", "That element was changed by someone else.");
                            }
                            rev = r.GetInt32(0);
                            createdBy = r.GetGuid(4);
                        }

                        await using (var cmd = new NpgsqlCommand("""
                            UPDATE elements SET deleted = false, type = @type, data = @d, z = @z, rev = rev + 1,
                                                updated_by = @u, updated_at = now()
                            WHERE id = @id
                            """, conn, tx))
                        {
                            cmd.Parameters.AddWithValue("id", id);
                            cmd.Parameters.AddWithValue("type", type);
                            cmd.Parameters.Add("d", NpgsqlDbType.Jsonb).Value = data.GetRawText();
                            cmd.Parameters.AddWithValue("z", z);
                            cmd.Parameters.AddWithValue("u", userId);
                            await cmd.ExecuteNonQueryAsync();
                        }

                        restored.Add(new { id, pageId = pid, type, data = data.Clone(), z, rev = rev + 1, createdBy });
                    }

                    applied = Json(new { elements = restored });
                    pageId = GuidOf(items[0], "pageId");
                    break;
                }

                default:
                    return Fail("bad_request", "Unknown action.");
            }

            var seq = board.Seq + 1;
            await Exec(conn, tx, "UPDATE boards SET seq = @s, updated_at = now() WHERE id = @b", ("s", seq), ("b", boardId));

            var op = new OpDto(seq, req.Id, boardId, pageId, userId, member.Nickname, kind, title, applied, req.UndoOf, DateTimeOffset.UtcNow);
            await using (var cmd = new NpgsqlCommand("""
                INSERT INTO ops (board_id, seq, id, page_id, user_id, user_name, kind, title, payload, undo_of, created_at)
                VALUES (@b, @seq, @id, @p, @u, @n, @k, @t, @payload, @undo, @at)
                """, conn, tx))
            {
                cmd.Parameters.AddWithValue("b", boardId);
                cmd.Parameters.AddWithValue("seq", seq);
                cmd.Parameters.AddWithValue("id", op.Id);
                cmd.Parameters.Add(new NpgsqlParameter("p", NpgsqlDbType.Uuid) { Value = (object?)pageId ?? DBNull.Value });
                cmd.Parameters.AddWithValue("u", userId);
                cmd.Parameters.AddWithValue("n", op.UserName);
                cmd.Parameters.AddWithValue("k", kind);
                cmd.Parameters.AddWithValue("t", title);
                cmd.Parameters.Add("payload", NpgsqlDbType.Jsonb).Value = applied.GetRawText();
                cmd.Parameters.Add(new NpgsqlParameter("undo", NpgsqlDbType.Uuid) { Value = (object?)req.UndoOf ?? DBNull.Value });
                cmd.Parameters.AddWithValue("at", op.CreatedAt);
                await cmd.ExecuteNonQueryAsync();
            }

            await tx.CommitAsync();
            return new OpResult(true, op, null, null);
        }
        catch (OpError ex)
        {
            await SafeRollbackAsync(tx);
            return Fail(ex.Code, ex.Message);
        }
        catch (PostgresException ex) when (ex.SqlState == "23505")
        {
            await SafeRollbackAsync(tx);
            return Fail("bad_request", "That item already exists.");
        }
    }

    private static async Task SafeRollbackAsync(NpgsqlTransaction tx)
    {
        try { await tx.RollbackAsync(); } catch { /* connection already gone */ }
    }

    private static async Task Exec(NpgsqlConnection conn, NpgsqlTransaction tx, string sql, params (string Name, object Value)[] args)
    {
        await using var cmd = new NpgsqlCommand(sql, conn, tx);
        foreach (var (name, value) in args) cmd.Parameters.AddWithValue(name, value);
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task<(Guid Id, string Title, string DefaultRole, Guid CreatedBy, long Seq)?> LockBoardAsync(NpgsqlConnection conn, NpgsqlTransaction tx, Guid boardId)
    {
        await using var cmd = new NpgsqlCommand("SELECT id, title, default_role, created_by, seq FROM boards WHERE id = @b FOR UPDATE", conn, tx);
        cmd.Parameters.AddWithValue("b", boardId);
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return (r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetGuid(3), r.GetInt64(4));
    }

    private static async Task<(string Role, string Nickname)?> GetMemberAsync(NpgsqlConnection conn, NpgsqlTransaction tx, Guid boardId, Guid userId)
    {
        await using var cmd = new NpgsqlCommand("SELECT role, nickname FROM board_members WHERE board_id = @b AND user_id = @u", conn, tx);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("u", userId);
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return (r.GetString(0), r.GetString(1));
    }

    private static async Task<(string Title, int Position, int Rev, bool Deleted)?> LockPageAsync(NpgsqlConnection conn, NpgsqlTransaction tx, Guid boardId, Guid pageId)
    {
        await using var cmd = new NpgsqlCommand("SELECT title, position, rev, deleted FROM pages WHERE board_id = @b AND id = @p FOR UPDATE", conn, tx);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("p", pageId);
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return (r.GetString(0), r.GetInt32(1), r.GetInt32(2), r.GetBoolean(3));
    }

    private static async Task<bool> PageIsOpenAsync(NpgsqlConnection conn, NpgsqlTransaction tx, Guid boardId, Guid pageId)
    {
        await using var cmd = new NpgsqlCommand("SELECT 1 FROM pages WHERE board_id = @b AND id = @p AND NOT deleted", conn, tx);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("p", pageId);
        return await cmd.ExecuteScalarAsync() is not null;
    }

    private static async Task<OpDto?> FindOpAsync(NpgsqlConnection conn, NpgsqlTransaction tx, Guid boardId, Guid opId)
    {
        await using var cmd = new NpgsqlCommand("""
            SELECT seq, id, board_id, page_id, user_id, user_name, kind, title, payload::text, undo_of, created_at
            FROM ops WHERE board_id = @b AND id = @id
            """, conn, tx);
        cmd.Parameters.AddWithValue("b", boardId);
        cmd.Parameters.AddWithValue("id", opId);
        await using var r = await cmd.ExecuteReaderAsync();
        if (!await r.ReadAsync()) return null;
        return ReadOp(r);
    }
}
