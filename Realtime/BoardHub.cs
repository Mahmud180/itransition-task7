using Microsoft.AspNetCore.SignalR;
using Task7;

namespace Task7.Realtime;

public sealed class BoardHub(BoardStore store, PresenceTracker presence) : Hub
{
    private static string Group(Guid boardId) => $"board:{boardId:N}";

    public override async Task OnConnectedAsync()
    {
        var http = Context.GetHttpContext();
        var userIdText = http?.Request.Query["userId"].ToString();
        var nickname = (http?.Request.Query["nickname"].ToString() ?? "").Trim();
        if (!Guid.TryParse(userIdText, out var userId) || userId == Guid.Empty || nickname.Length == 0)
        {
            Context.Abort();
            return;
        }

        Context.Items["userId"] = userId;
        Context.Items["nickname"] = nickname.Length > 24 ? nickname[..24] : nickname;
        await base.OnConnectedAsync();
    }

    private (Guid UserId, string Nickname) Me()
    {
        if (Context.Items["userId"] is Guid id && Context.Items["nickname"] is string name)
        {
            return (id, name);
        }
        throw new HubException("Not connected as a user.");
    }

    public async Task<JoinResult> JoinBoard(Guid boardId)
    {
        var (userId, nickname) = Me();
        var member = await store.EnsureMemberAsync(boardId, userId, nickname);
        if (member is null) throw new HubException("This board no longer exists.");

        await Groups.AddToGroupAsync(Context.ConnectionId, Group(boardId));
        presence.Join(boardId, Context.ConnectionId, userId, member.Value.Nickname, member.Value.Color);
        var users = presence.Users(boardId);
        await Clients.Group(Group(boardId)).SendAsync("PresenceChanged", users);
        var dto = await store.GetMemberAsync(boardId, userId);
        if (dto is not null) await Clients.OthersInGroup(Group(boardId)).SendAsync("MemberJoined", dto);
        return new JoinResult(member.Value.Role, member.Value.Color, users);
    }

    public async Task LeaveBoard(Guid boardId)
    {
        Me();
        if (presence.Leave(boardId, Context.ConnectionId))
        {
            await Groups.RemoveFromGroupAsync(Context.ConnectionId, Group(boardId));
            await Clients.Group(Group(boardId)).SendAsync("PresenceChanged", presence.Users(boardId));
        }
    }

    public async Task<OpResult> SendOp(Guid boardId, OpRequest req)
    {
        var (userId, _) = Me();
        var result = await store.ApplyOpAsync(boardId, userId, req);
        if (result.Ok && result.Op is not null)
        {
            await Clients.Group(Group(boardId)).SendAsync("OpApplied", result.Op);
        }
        return result;
    }

    public async Task SetActivePage(Guid boardId, Guid pageId)
    {
        Me();
        if (presence.SetPage(boardId, Context.ConnectionId, pageId))
        {
            await Clients.Group(Group(boardId)).SendAsync("PresenceChanged", presence.Users(boardId));
        }
    }

    public async Task Cursor(Guid boardId, Guid pageId, double x, double y)
    {
        var (userId, _) = Me();
        var who = presence.Who(boardId, Context.ConnectionId);
        if (who is null) return;
        await Clients.OthersInGroup(Group(boardId)).SendAsync("Cursor", new
        {
            userId,
            nickname = who.Value.Nickname,
            color = who.Value.Color,
            pageId,
            x,
            y,
        });
    }

    public async Task Preview(Guid boardId, PreviewDto preview)
    {
        var (userId, _) = Me();
        await Clients.OthersInGroup(Group(boardId)).SendAsync("Preview", new
        {
            userId,
            pageId = preview.PageId,
            type = preview.Type,
            data = preview.Data,
        });
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        foreach (var boardId in presence.RemoveConnection(Context.ConnectionId))
        {
            await Clients.Group(Group(boardId)).SendAsync("PresenceChanged", presence.Users(boardId));
        }
        await base.OnDisconnectedAsync(exception);
    }
}
