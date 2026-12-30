using Npgsql;

namespace Task7;

public sealed class Db
{
    private readonly NpgsqlDataSource _source;

    public Db(IConfiguration config)
    {
        var raw = config["DATABASE_URL"] ?? config.GetConnectionString("DefaultConnection") ?? "";
        var builder = Parse(raw);
        Schema = string.IsNullOrWhiteSpace(config["DB_SCHEMA"]) ? "task7" : config["DB_SCHEMA"]!.Trim();
        if (!System.Text.RegularExpressions.Regex.IsMatch(Schema, "^[a-z_][a-z0-9_]*$"))
        {
            throw new InvalidOperationException("DB_SCHEMA must be a plain lower-case identifier.");
        }
        builder.MaxPoolSize = 20;
        builder.ApplicationName = "task7";
        // Npgsql normally sends RESET ALL when a connection goes back to the pool, which would
        // wipe the search_path set below. Nothing else here depends on session state.
        builder.NoResetOnClose = true;

        // Some hosted poolers drop startup parameters such as search_path, so set it
        // on every new physical connection instead of relying on the connection string.
        var dataSource = new NpgsqlDataSourceBuilder(builder.ConnectionString);
        var setPath = $"SET search_path TO {Schema}, public";
        dataSource.UsePhysicalConnectionInitializer(
            conn =>
            {
                using var cmd = new NpgsqlCommand(setPath, conn);
                cmd.ExecuteNonQuery();
            },
            async conn =>
            {
                await using var cmd = new NpgsqlCommand(setPath, conn);
                await cmd.ExecuteNonQueryAsync();
            });
        _source = dataSource.Build();
    }

    public string Schema { get; }

    public NpgsqlDataSource Source => _source;

    private static NpgsqlConnectionStringBuilder Parse(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            throw new InvalidOperationException("No database configured. Set ConnectionStrings__DefaultConnection or DATABASE_URL.");
        }

        raw = raw.Trim();
        if (raw.StartsWith("postgres://") || raw.StartsWith("postgresql://"))
        {
            var uri = new Uri(raw);
            var userInfo = uri.UserInfo.Split(':', 2);
            var builder = new NpgsqlConnectionStringBuilder
            {
                Host = uri.Host,
                Port = uri.Port > 0 ? uri.Port : 5432,
                Database = uri.AbsolutePath.Trim('/'),
                Username = Uri.UnescapeDataString(userInfo[0]),
                Password = userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : "",
                SslMode = SslMode.Prefer,
            };

            foreach (var pair in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var kv = pair.Split('=', 2);
                var key = Uri.UnescapeDataString(kv[0]).ToLowerInvariant();
                var value = kv.Length > 1 ? Uri.UnescapeDataString(kv[1]).ToLowerInvariant() : "";
                if (key == "sslmode")
                {
                    builder.SslMode = value switch
                    {
                        "disable" => SslMode.Disable,
                        "require" => SslMode.Require,
                        "verify-ca" => SslMode.VerifyCA,
                        "verify-full" => SslMode.VerifyFull,
                        _ => SslMode.Prefer,
                    };
                }
                else if (key == "channel_binding" && value == "require")
                {
                    builder.ChannelBinding = ChannelBinding.Require;
                }
            }

            return builder;
        }

        return new NpgsqlConnectionStringBuilder(raw);
    }

    public async Task InitAsync()
    {
        var s = Schema;
        var sql = $"""
            CREATE SCHEMA IF NOT EXISTS {s};

            CREATE TABLE IF NOT EXISTS {s}.boards (
                id uuid PRIMARY KEY,
                title text NOT NULL,
                default_role text NOT NULL DEFAULT 'edit',
                created_by uuid NOT NULL,
                created_by_name text NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now(),
                seq bigint NOT NULL DEFAULT 0,
                thumbnail text NULL
            );

            CREATE TABLE IF NOT EXISTS {s}.board_members (
                board_id uuid NOT NULL REFERENCES {s}.boards(id) ON DELETE CASCADE,
                user_id uuid NOT NULL,
                nickname text NOT NULL,
                color text NOT NULL,
                role text NOT NULL,
                joined_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (board_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS {s}.pages (
                id uuid PRIMARY KEY,
                board_id uuid NOT NULL REFERENCES {s}.boards(id) ON DELETE CASCADE,
                title text NOT NULL,
                position int NOT NULL,
                width int NOT NULL DEFAULT 1920,
                height int NOT NULL DEFAULT 1080,
                rev int NOT NULL DEFAULT 1,
                deleted boolean NOT NULL DEFAULT false,
                created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS ix_pages_board ON {s}.pages (board_id, position);

            CREATE TABLE IF NOT EXISTS {s}.elements (
                id uuid PRIMARY KEY,
                board_id uuid NOT NULL REFERENCES {s}.boards(id) ON DELETE CASCADE,
                page_id uuid NOT NULL,
                type text NOT NULL,
                data jsonb NOT NULL,
                z bigint NOT NULL,
                rev int NOT NULL DEFAULT 1,
                deleted boolean NOT NULL DEFAULT false,
                created_by uuid NOT NULL,
                updated_by uuid NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS ix_elements_board ON {s}.elements (board_id);

            CREATE TABLE IF NOT EXISTS {s}.ops (
                board_id uuid NOT NULL REFERENCES {s}.boards(id) ON DELETE CASCADE,
                seq bigint NOT NULL,
                id uuid NOT NULL,
                page_id uuid NULL,
                user_id uuid NOT NULL,
                user_name text NOT NULL,
                kind text NOT NULL,
                title text NOT NULL,
                payload jsonb NOT NULL,
                undo_of uuid NULL,
                created_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (board_id, seq)
            );
            CREATE INDEX IF NOT EXISTS ix_ops_board_id ON {s}.ops (board_id, id);
            """;

        await using var conn = await _source.OpenConnectionAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }
}
