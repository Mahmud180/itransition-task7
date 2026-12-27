using System.Text.Json;

namespace Task7;

public record BoardDto(
    Guid Id,
    string Title,
    string DefaultRole,
    Guid CreatedBy,
    string CreatedByName,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    int PageCount,
    int ElementCount,
    string? Thumbnail);

public record MemberDto(Guid UserId, string Nickname, string Color, string Role, DateTimeOffset JoinedAt);

public record PageDto(Guid Id, string Title, int Position, int Width, int Height, int Rev);

public record ElementDto(
    Guid Id,
    Guid PageId,
    string Type,
    JsonElement Data,
    long Z,
    int Rev,
    Guid CreatedBy,
    Guid UpdatedBy);

public record OpDto(
    long Seq,
    Guid Id,
    Guid BoardId,
    Guid? PageId,
    Guid UserId,
    string UserName,
    string Kind,
    string Title,
    JsonElement Payload,
    Guid? UndoOf,
    DateTimeOffset CreatedAt);

public record BoardStateDto(
    BoardDto Board,
    string MyRole,
    string MyColor,
    MemberDto[] Members,
    PageDto[] Pages,
    ElementDto[] Elements,
    long Seq,
    OpDto[] Ops);

public record CreateBoardRequest(string? Title, string? DefaultRole);

public record OpRequest(Guid Id, Guid? PageId, string Kind, string Title, JsonElement Payload, Guid? UndoOf);

public record OpResult(bool Ok, OpDto? Op, string? Error, string? Message);

public record PresenceUser(Guid UserId, string Nickname, string Color, Guid? PageId);

public record JoinResult(string Role, string Color, PresenceUser[] Users);

public record PreviewDto(Guid PageId, string? Type, JsonElement? Data);

public record ThumbnailRequest(string? Thumbnail);

public record CreateBoardResponse(Guid Id);
