using System.Text.Json;
using Npgsql;
using Task7;
using Task7.Realtime;

var builder = WebApplication.CreateBuilder(args);

var port = Environment.GetEnvironmentVariable("PORT") ?? "8080";
builder.WebHost.UseUrls($"http://0.0.0.0:{port}");

builder.Services.AddSingleton<Db>();
builder.Services.AddSingleton<BoardStore>();
builder.Services.AddSingleton<PresenceTracker>();
builder.Services.AddSignalR().AddJsonProtocol(options =>
{
    options.PayloadSerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
    options.PayloadSerializerOptions.PropertyNameCaseInsensitive = true;
});
builder.Services.ConfigureHttpJsonOptions(options =>
{
    options.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
    options.SerializerOptions.PropertyNameCaseInsensitive = true;
});

var app = builder.Build();

var db = app.Services.GetRequiredService<Db>();
await db.InitAsync();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/health", async (Db database) =>
{
    try
    {
        await using var conn = await database.Source.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand("SELECT 1", conn);
        await cmd.ExecuteScalarAsync();
        return Results.Ok(new { status = "ok", db = "ok" });
    }
    catch
    {
        return Results.Json(new { status = "degraded", db = "down" }, statusCode: 503);
    }
});

app.MapGet("/api/boards", async (BoardStore store) =>
    Results.Ok(new { boards = await store.GetBoardsAsync() }));

app.MapPost("/api/boards", async (HttpRequest request, CreateBoardRequest? body, BoardStore store) =>
{
    if (!TryUser(request, out var userId, out var name)) return Results.BadRequest(new { error = "Enter a nickname first." });
    try
    {
        var id = await store.CreateBoardAsync(userId, name, body?.Title, body?.DefaultRole);
        return Results.Ok(new { id });
    }
    catch (OpError ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapGet("/api/boards/{id:guid}", async (Guid id, HttpRequest request, BoardStore store) =>
{
    if (!TryUser(request, out var userId, out var name)) return Results.BadRequest(new { error = "Enter a nickname first." });
    var state = await store.GetBoardStateAsync(id, userId, name);
    return state is null ? Results.NotFound(new { error = "This board doesn't exist." }) : Results.Ok(state);
});

app.MapGet("/api/boards/{id:guid}/ops", async (Guid id, long since, BoardStore store) =>
    Results.Ok(new { ops = await store.GetOpsSinceAsync(id, since) }));

app.MapGet("/api/boards/{id:guid}/history", async (Guid id, long? before, int? limit, BoardStore store) =>
    Results.Ok(new { ops = await store.GetHistoryAsync(id, before, limit) }));

app.MapPut("/api/boards/{id:guid}/thumbnail", async (Guid id, HttpRequest request, ThumbnailRequest? body, BoardStore store) =>
{
    if (!TryUser(request, out var userId, out _)) return Results.BadRequest(new { error = "Enter a nickname first." });
    try
    {
        var ok = await store.SetThumbnailAsync(id, userId, body?.Thumbnail);
        return ok ? Results.Ok(new { ok = true }) : Results.Json(new { error = "You don't have permission to change this board." }, statusCode: 403);
    }
    catch (OpError ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapDelete("/api/boards/{id:guid}", async (Guid id, HttpRequest request, BoardStore store) =>
{
    if (!TryUser(request, out var userId, out _)) return Results.BadRequest(new { error = "Enter a nickname first." });
    var ok = await store.DeleteBoardAsync(id, userId);
    return ok ? Results.Ok(new { ok = true }) : Results.Json(new { error = "Only board managers can delete a board." }, statusCode: 403);
});

app.MapHub<BoardHub>("/hub");
app.MapFallbackToFile("index.html");

app.Run();

static bool TryUser(HttpRequest request, out Guid userId, out string name)
{
    userId = Guid.Empty;
    name = "";
    if (!Guid.TryParse(request.Headers["X-User-Id"], out userId) || userId == Guid.Empty) return false;
    var raw = request.Headers["X-User-Name"].ToString();
    if (string.IsNullOrWhiteSpace(raw)) return false;
    try
    {
        name = Uri.UnescapeDataString(raw);
    }
    catch
    {
        name = raw;
    }
    name = name.Trim();
    return name.Length > 0;
}
