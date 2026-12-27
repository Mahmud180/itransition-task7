namespace Task7.Realtime;

public sealed class PresenceTracker
{
    private sealed record Entry(Guid UserId, string Nickname, string Color, Guid? PageId);

    private readonly object _gate = new();
    private readonly Dictionary<Guid, Dictionary<string, Entry>> _boards = new();
    private readonly Dictionary<string, HashSet<Guid>> _connections = new();

    public void Join(Guid boardId, string connectionId, Guid userId, string nickname, string color)
    {
        lock (_gate)
        {
            if (!_boards.TryGetValue(boardId, out var conns))
            {
                conns = new Dictionary<string, Entry>();
                _boards[boardId] = conns;
            }
            conns[connectionId] = new Entry(userId, nickname, color, null);

            if (!_connections.TryGetValue(connectionId, out var boards))
            {
                boards = new HashSet<Guid>();
                _connections[connectionId] = boards;
            }
            boards.Add(boardId);
        }
    }

    public bool Leave(Guid boardId, string connectionId)
    {
        lock (_gate)
        {
            var changed = false;
            if (_boards.TryGetValue(boardId, out var conns))
            {
                changed = conns.Remove(connectionId);
            }
            if (_connections.TryGetValue(connectionId, out var boards))
            {
                boards.Remove(boardId);
                if (boards.Count == 0) _connections.Remove(connectionId);
            }
            return changed;
        }
    }

    public List<Guid> RemoveConnection(string connectionId)
    {
        lock (_gate)
        {
            var affected = new List<Guid>();
            if (!_connections.Remove(connectionId, out var boards)) return affected;
            foreach (var boardId in boards)
            {
                if (_boards.TryGetValue(boardId, out var conns) && conns.Remove(connectionId))
                {
                    affected.Add(boardId);
                }
            }
            return affected;
        }
    }

    public bool SetPage(Guid boardId, string connectionId, Guid pageId)
    {
        lock (_gate)
        {
            if (!_boards.TryGetValue(boardId, out var conns) || !conns.TryGetValue(connectionId, out var entry)) return false;
            if (entry.PageId == pageId) return false;
            conns[connectionId] = entry with { PageId = pageId };
            return true;
        }
    }

    public (Guid UserId, string Nickname, string Color)? Who(Guid boardId, string connectionId)
    {
        lock (_gate)
        {
            if (_boards.TryGetValue(boardId, out var conns) && conns.TryGetValue(connectionId, out var entry))
            {
                return (entry.UserId, entry.Nickname, entry.Color);
            }
            return null;
        }
    }

    public PresenceUser[] Users(Guid boardId)
    {
        lock (_gate)
        {
            if (!_boards.TryGetValue(boardId, out var conns)) return [];
            var byUser = new Dictionary<Guid, PresenceUser>();
            foreach (var entry in conns.Values)
            {
                if (!byUser.TryGetValue(entry.UserId, out var current) || (current.PageId is null && entry.PageId is not null))
                {
                    byUser[entry.UserId] = new PresenceUser(entry.UserId, entry.Nickname, entry.Color, entry.PageId);
                }
            }
            return [.. byUser.Values];
        }
    }
}
