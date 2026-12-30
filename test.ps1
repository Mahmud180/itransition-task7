#requires -Version 7.0
param(
    [string]$Base = $(if ($env:BASE) { $env:BASE } else { 'http://127.0.0.1:6100' })
)

$ErrorActionPreference = 'Stop'
$Base = $Base.TrimEnd('/')
$RS = [string][char]0x1e
$script:passed = 0
$script:failed = 0

function Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
    if ($Ok) {
        $script:passed++
        Write-Host "  ok   $Name" -ForegroundColor DarkGreen
    } else {
        $script:failed++
        Write-Host "  FAIL $Name $Detail" -ForegroundColor Red
    }
}

function New-User([string]$Name) {
    @{ id = [guid]::NewGuid().ToString(); name = $Name }
}

function Invoke-Api([string]$Method, [string]$Path, $User = $null, $Body = $null) {
    $headers = @{}
    if ($User) {
        $headers['X-User-Id'] = $User.id
        $headers['X-User-Name'] = [uri]::EscapeDataString($User.name)
    }
    $params = @{
        Method = $Method
        Uri = "$Base$Path"
        Headers = $headers
        SkipHttpErrorCheck = $true
        TimeoutSec = 40
    }
    if ($null -ne $Body) {
        $params['ContentType'] = 'application/json'
        $params['Body'] = ($Body | ConvertTo-Json -Depth 20 -Compress)
    }
    $res = Invoke-WebRequest @params
    $json = $null
    if ($res.Content) {
        try { $json = $res.Content | ConvertFrom-Json -Depth 40 } catch { }
    }
    [pscustomobject]@{ Status = [int]$res.StatusCode; Json = $json; Text = $res.Content; Headers = $res.Headers }
}

# --- tiny SignalR JSON-protocol client over a raw WebSocket ---

Add-Type -TypeDefinition @'
using System;
using System.Net.WebSockets;
using System.Text;
using System.Threading;

public sealed class HubSocket
{
    private readonly object gate = new object();
    private Timer timer;

    public ClientWebSocket Ws { get; } = new ClientWebSocket();

    public void StartPing(int periodMs)
    {
        timer = new Timer(_ =>
        {
            lock (gate)
            {
                if (Ws.State != WebSocketState.Open) return;
                try
                {
                    var bytes = Encoding.UTF8.GetBytes("{\"type\":6}\u001e");
                    Ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).GetAwaiter().GetResult();
                }
                catch { }
            }
        }, null, periodMs, periodMs);
    }

    public void Send(string json)
    {
        lock (gate)
        {
            var bytes = Encoding.UTF8.GetBytes(json + "\u001e");
            using var cts = new CancellationTokenSource(20000);
            Ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token).GetAwaiter().GetResult();
        }
    }

    public void Stop()
    {
        timer?.Dispose();
    }
}
'@

function Send-HubRaw($c, [string]$Json) {
    $c.Sock.Send($Json)
}

function Read-Hub($c, [int]$TimeoutMs) {
    # Note: cancelling a pending ReceiveAsync aborts the socket, so the timeout is
    # only a safety net. The socket is kept alive by the pinger in HubSocket.
    $buf = [byte[]]::new(32768)
    $cts = [System.Threading.CancellationTokenSource]::new([Math]::Max(1, $TimeoutMs))
    $res = $null
    try {
        $res = $c.Sock.Ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $cts.Token).GetAwaiter().GetResult()
    } catch {
        $c.Closed = $true
        return $false
    }
    if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
        $c.Closed = $true
        return $false
    }
    for ($i = 0; $i -lt $res.Count; $i++) { $c.Bytes.Add($buf[$i]) }
    while ($true) {
        $idx = $c.Bytes.IndexOf([byte]0x1e)
        if ($idx -lt 0) { break }
        $arr = $c.Bytes.GetRange(0, $idx).ToArray()
        $c.Bytes.RemoveRange(0, $idx + 1)
        $text = [System.Text.Encoding]::UTF8.GetString($arr)
        if (-not $text.Trim()) { continue }
        $msg = $text | ConvertFrom-Json -Depth 50
        if ($msg.type -eq 3) {
            if ($msg.PSObject.Properties.Name -contains 'error' -and $msg.error) {
                $c.Pending[$msg.invocationId] = @{ error = [string]$msg.error }
            } else {
                $c.Pending[$msg.invocationId] = @{ result = $msg.result }
            }
        } elseif ($msg.type -eq 1) {
            $c.Events.Add([pscustomobject]@{ target = [string]$msg.target; args = @($msg.arguments) })
        }
    }
    return $true
}

function Connect-Hub($User, [string]$BaseUrl) {
    $who = "userId=$($User.id)&nickname=$([uri]::EscapeDataString($User.name))"
    $neg = Invoke-RestMethod -Method Post -Uri "$BaseUrl/hub/negotiate?$who&negotiateVersion=1" -TimeoutSec 40
    $wsBase = $BaseUrl -replace '^http', 'ws'
    $url = "$wsBase/hub?$who&id=$([uri]::EscapeDataString($neg.connectionToken))"
    $sock = [HubSocket]::new()
    $cts = [System.Threading.CancellationTokenSource]::new(30000)
    $null = $sock.Ws.ConnectAsync([Uri]$url, $cts.Token).GetAwaiter().GetResult()
    $sock.StartPing(8000)
    $c = @{
        User = $User
        Sock = $sock
        Bytes = [System.Collections.Generic.List[byte]]::new()
        Pending = @{}
        Events = [System.Collections.Generic.List[object]]::new()
        NextId = 0
        Closed = $false
    }
    Send-HubRaw $c '{"protocol":"json","version":1}'
    if (-not (Read-Hub $c 10000)) { throw 'Handshake failed' }
    $c
}

function Invoke-Hub($c, [string]$Target, [object[]]$Arguments, [int]$TimeoutMs = 20000) {
    $c.NextId++
    $id = [string]$c.NextId
    $json = @{ type = 1; invocationId = $id; target = $Target; arguments = @($Arguments) } | ConvertTo-Json -Depth 30 -Compress
    Send-HubRaw $c $json
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ($true) {
        if ($c.Pending.ContainsKey($id)) {
            $r = $c.Pending[$id]
            $c.Pending.Remove($id)
            if ($r.ContainsKey('error')) { throw "Hub error in $Target : $($r.error)" }
            return $r.result
        }
        $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
        if ($left -le 0) { throw "Timed out waiting for $Target" }
        if (-not (Read-Hub $c $left)) { throw "Connection closed while waiting for $Target" }
    }
}

function Wait-HubEvent($c, [string]$Target, [scriptblock]$Where = $null, [int]$TimeoutMs = 10000) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ($true) {
        for ($i = 0; $i -lt $c.Events.Count; $i++) {
            $ev = $c.Events[$i]
            if ($ev.target -eq $Target) {
                if ($null -eq $Where -or (& $Where $ev.args)) {
                    $c.Events.RemoveAt($i)
                    return $ev.args
                }
            }
        }
        $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
        if ($left -le 0) { return $null }
        if (-not (Read-Hub $c $left)) { return $null }
    }
}

function Close-Hub($c) {
    if (-not $c -or $c.Closed) { return }
    $c.Closed = $true
    try { $c.Sock.Stop() } catch { }
    try {
        $cts = [System.Threading.CancellationTokenSource]::new(3000)
        $null = $c.Sock.Ws.CloseOutputAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'bye', $cts.Token).GetAwaiter().GetResult()
        # Wait for the server's close frame so the connection is closed cleanly all the way through.
        $buf = [byte[]]::new(1024)
        $until = [DateTime]::UtcNow.AddSeconds(3)
        while ([DateTime]::UtcNow -lt $until) {
            $left = [int]($until - [DateTime]::UtcNow).TotalMilliseconds
            if ($left -le 0) { break }
            $wait = [System.Threading.CancellationTokenSource]::new($left)
            $res = $c.Sock.Ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $wait.Token).GetAwaiter().GetResult()
            if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
        }
    } catch { }
    try { $c.Sock.Ws.Dispose() } catch { }
}

function New-Op([string]$Kind, [string]$Title, $Payload, $PageId = $null, $UndoOf = $null) {
    if (-not $PageId) { $PageId = $null }
    if (-not $UndoOf) { $UndoOf = $null }
    @{
        id = [guid]::NewGuid().ToString()
        pageId = $PageId
        kind = $Kind
        title = $Title
        payload = $Payload
        undoOf = $UndoOf
    }
}

# --- run ---

$A = New-User 'Maya'
$B = New-User 'Leo'
$Noor = New-User 'Noor'
$boardId = $null
$secondId = $null
$hubA = $null
$hubB = $null
$hubC = $null

try {
    Write-Host "`nHTTP" -ForegroundColor Cyan

    $health = Invoke-Api GET '/health'
    Check 'health returns ok with database up' ($health.Status -eq 200 -and $health.Json.status -eq 'ok' -and $health.Json.db -eq 'ok')

    $landing = Invoke-Api GET '/'
    Check 'landing page is served' ($landing.Status -eq 200 -and $landing.Text -match 'Tafel' -and $landing.Text -match '/js/main.js')

    $noUser = Invoke-Api POST '/api/boards' $null @{ title = 'Nope' }
    Check 'creating a board needs a user' ($noUser.Status -eq 400)

    $badRole = Invoke-Api POST '/api/boards' $A @{ title = 'Bad role'; defaultRole = 'admin' }
    Check 'unknown default role is rejected' ($badRole.Status -eq 400)

    $longTitle = Invoke-Api POST '/api/boards' $A @{ title = ('x' * 61) }
    Check 'overlong title is rejected' ($longTitle.Status -eq 400)

    $created = Invoke-Api POST '/api/boards' $A @{ title = '  Studio wall  '; defaultRole = 'edit' }
    $boardId = $created.Json.id
    Check 'board is created' ($created.Status -eq 200 -and $boardId -match '^[0-9a-f-]{36}$')

    $second = Invoke-Api POST '/api/boards' $A @{ title = 'Link view only'; defaultRole = 'view' }
    $secondId = $second.Json.id
    Check 'second board is created' ($second.Status -eq 200 -and $secondId)

    $list = Invoke-Api GET '/api/boards'
    $listed = $list.Json.boards | Where-Object { $_.id -eq $boardId }
    Check 'board shows up in the list at once' ($list.Status -eq 200 -and $listed -and $listed.title -eq 'Studio wall' -and $listed.pageCount -eq 1 -and $listed.elementCount -eq 0 -and $null -eq $listed.thumbnail)

    $state = Invoke-Api GET "/api/boards/$boardId" $A
    $page1 = $state.Json.pages[0].id
    Check 'creator gets the manager role' ($state.Status -eq 200 -and $state.Json.myRole -eq 'manage')
    Check 'new board has one page and one history entry' ($state.Json.pages.Count -eq 1 -and $state.Json.pages[0].title -eq 'Page 1' -and $state.Json.seq -eq 1 -and $state.Json.ops.Count -eq 1 -and $state.Json.ops[0].kind -eq 'board.create')
    Check 'member list starts with the creator' ($state.Json.members.Count -eq 1 -and $state.Json.members[0].userId -eq $A.id -and $state.Json.members[0].role -eq 'manage')

    $missing = Invoke-Api GET "/api/boards/$([guid]::NewGuid())" $A
    Check 'unknown board returns 404' ($missing.Status -eq 404)

    $spa = Invoke-Api GET "/b/$boardId"
    Check 'board URL serves the single page app' ($spa.Status -eq 200 -and $spa.Text -match 'id="canvas"')

    $ops1 = Invoke-Api GET "/api/boards/$boardId/ops?since=1"
    Check 'ops since the first entry is empty' ($ops1.Status -eq 200 -and $ops1.Json.ops.Count -eq 0)

    $hist = Invoke-Api GET "/api/boards/$boardId/history?limit=10"
    Check 'history lists newest first' ($hist.Status -eq 200 -and $hist.Json.ops.Count -eq 1 -and $hist.Json.ops[0].seq -eq 1)

    Write-Host "`nRealtime" -ForegroundColor Cyan

    $hubA = Connect-Hub $A $Base
    $hubB = Connect-Hub $B $Base

    $joinA = Invoke-Hub $hubA 'JoinBoard' @($boardId)
    Check 'A joins as manager' ($joinA.role -eq 'manage' -and $joinA.users.Count -eq 1)

    $joinB = Invoke-Hub $hubB 'JoinBoard' @($boardId)
    Check 'B joins through the link as editor' ($joinB.role -eq 'edit' -and $joinB.users.Count -eq 2)

    $presence = Wait-HubEvent $hubA 'PresenceChanged' { param($a) @($a[0]).Count -eq 2 }
    Check 'A is told about the new presence' ($null -ne $presence)

    $joined = Wait-HubEvent $hubA 'MemberJoined' { param($a) $a[0].userId -eq $B.id }
    Check 'A gets the new member without reloading' ($null -ne $joined -and $joined[0].role -eq 'edit' -and $joined[0].nickname -eq 'Leo')

    $null = Wait-HubEvent $hubB 'PresenceChanged' { param($a) @($a[0]).Count -eq 2 }

    $null = Invoke-Hub $hubB 'Cursor' @($boardId, $page1, 100.5, 200.25)
    $cur = Wait-HubEvent $hubA 'Cursor' { param($a) $a[0].userId -eq $B.id }
    Check 'cursor positions reach the other user' ($null -ne $cur -and $cur[0].nickname -eq 'Leo' -and $cur[0].x -eq 100.5 -and $cur[0].pageId -eq $page1)

    $draft = @{ pageId = $page1; type = 'draft'; data = @{ type = 'stroke'; data = @{ points = @(@(10, 20), @(30, 40)); color = '#2b2a28'; width = 6 } } }
    $null = Invoke-Hub $hubB 'Preview' @($boardId, $draft)
    $prev = Wait-HubEvent $hubA 'Preview' { param($a) $a[0].userId -eq $B.id }
    Check 'live previews reach the other user' ($null -ne $prev -and $prev[0].type -eq 'draft' -and $prev[0].data.type -eq 'stroke')

    Write-Host "`nElements and revisions" -ForegroundColor Cyan

    $elId = [guid]::NewGuid().ToString()
    $stroke = @{ id = $elId; pageId = $page1; type = 'stroke'; data = @{ points = @(@(10, 20), @(30, 40), @(50, 60)); color = '#2b2a28'; width = 6 } }
    $addOp = New-Op 'element.add' 'Drew a stroke' $stroke $page1
    $addRes = Invoke-Hub $hubA 'SendOp' @($boardId, $addOp)
    Check 'A adds a stroke' ($addRes.ok -and $addRes.op.seq -eq 2 -and $addRes.op.payload.rev -eq 1 -and $addRes.op.payload.id -eq $elId)
    $seen = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $addOp.id }
    Check 'B receives the stroke right away' ($null -ne $seen -and $seen[0].payload.data.points.Count -eq 3)

    $again = Invoke-Hub $hubA 'SendOp' @($boardId, $addOp)
    Check 'sending the same op twice is harmless' ($again.ok -and $again.op.seq -eq 2)
    $state = Invoke-Api GET "/api/boards/$boardId" $A
    Check 'duplicate op was not stored twice' ($state.Json.seq -eq 2 -and $state.Json.elements.Count -eq 1)

    $moved = @{ points = @(@(110, 120), @(130, 140), @(150, 160)); color = '#2b2a28'; width = 6 }
    $badUpd = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'element.update' 'Moved stroke' @{ id = $elId; set = @{ data = $moved }; expectRev = 99 } $page1))
    Check 'update against a wrong revision is refused' (-not $badUpd.ok -and $badUpd.error -eq 'stale')

    $updB = New-Op 'element.update' 'Moved stroke' @{ id = $elId; set = @{ data = $moved }; expectRev = 1 } $page1
    $updBRes = Invoke-Hub $hubB 'SendOp' @($boardId, $updB)
    Check 'B moves the stroke' ($updBRes.ok -and $updBRes.op.payload.rev -eq 2 -and $updBRes.op.payload.before.data.points[0][0] -eq 10 -and $updBRes.op.payload.after.data.points[0][0] -eq 110)
    $null = Wait-HubEvent $hubA 'OpApplied' { param($a) $a[0].id -eq $updB.id }

    $late = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.update' 'Moved stroke' @{ id = $elId; set = @{ data = $moved }; expectRev = 1 } $page1))
    Check 'stale update from A is refused after B changed it' (-not $late.ok -and $late.error -eq 'stale')

    $updA = New-Op 'element.update' 'Moved stroke' @{ id = $elId; set = @{ data = $moved; z = 5 }; expectRev = 2 } $page1
    $updARes = Invoke-Hub $hubA 'SendOp' @($boardId, $updA)
    Check 'A moves it again on top of revision 2' ($updARes.ok -and $updARes.op.payload.rev -eq 3 -and $updARes.op.payload.after.z -eq 5)
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $updA.id }

    $staleRemove = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.remove' 'Undo: Drew a stroke' @{ ids = @($elId); expectRevs = @{ $elId = 2 } } $page1))
    Check 'undoing an element someone else changed is refused' (-not $staleRemove.ok -and $staleRemove.error -eq 'stale')

    $remOp = New-Op 'element.remove' 'Erased stroke' @{ ids = @($elId); expectRevs = @{ $elId = 3 } } $page1
    $remRes = Invoke-Hub $hubA 'SendOp' @($boardId, $remOp)
    Check 'A erases the stroke' ($remRes.ok -and $remRes.op.payload.elements.Count -eq 1 -and $remRes.op.payload.elements[0].rev -eq 4 -and $remRes.op.payload.elements[0].createdBy -eq $A.id)
    $gone = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $remOp.id }
    Check 'B sees the erase' ($null -ne $gone)
    $state = Invoke-Api GET "/api/boards/$boardId" $B
    Check 'erased element is gone from state' ($state.Json.elements.Count -eq 0)

    $removedEl = $remRes.op.payload.elements[0]
    $restoreBody = @{ elements = @(@{ id = $removedEl.id; pageId = $removedEl.pageId; type = $removedEl.type; data = $removedEl.data; z = $removedEl.z }); expectRevs = @{ $elId = 4 } }
    $restRes = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.restore' 'Undo: Erased stroke' $restoreBody $page1 $remOp.id))
    Check 'undo brings the stroke back' ($restRes.ok -and $restRes.op.payload.elements[0].rev -eq 5 -and $restRes.op.undoOf -eq $remOp.id)
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $restRes.op.id }
    $restStale = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.restore' 'Undo: Erased stroke' $restoreBody $page1 $remOp.id))
    Check 'restoring twice is refused' (-not $restStale.ok -and $restStale.error -eq 'stale')

    $badPage = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.add' 'Drew a line' @{ id = [guid]::NewGuid().ToString(); pageId = [guid]::NewGuid().ToString(); type = 'line'; data = @{ x1 = 0; y1 = 0; x2 = 10; y2 = 10; color = '#000'; width = 4 } } $page1))
    Check 'drawing on a missing page is refused' (-not $badPage.ok -and $badPage.error -eq 'page_missing')
    $badType = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'element.add' 'Drew a thing' @{ id = [guid]::NewGuid().ToString(); pageId = $page1; type = 'sparkle'; data = @{} } $page1))
    Check 'unknown element type is refused' (-not $badType.ok -and $badType.error -eq 'bad_request')
    $badKind = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'board.explode' 'Boom' @{}))
    Check 'unknown action is refused' (-not $badKind.ok -and $badKind.error -eq 'bad_request')

    Write-Host "`nPages" -ForegroundColor Cyan

    $page2 = [guid]::NewGuid().ToString()
    $pAddB = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'page.add' 'Added page' @{ id = [guid]::NewGuid().ToString(); title = 'Page 2' }))
    Check 'editor cannot add pages' (-not $pAddB.ok -and $pAddB.error -eq 'forbidden')

    $pAdd = New-Op 'page.add' 'Added “Page 2”' @{ id = $page2; title = 'Page 2' }
    $pAddRes = Invoke-Hub $hubA 'SendOp' @($boardId, $pAdd)
    Check 'manager adds a second page' ($pAddRes.ok -and $pAddRes.op.payload.page.id -eq $page2 -and $pAddRes.op.payload.page.rev -eq 1 -and $pAddRes.op.payload.page.width -eq 1920)
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $pAdd.id }

    $pRen = New-Op 'page.rename' 'Renamed the page to “Cover”' @{ id = $page2; title = 'Cover'; expectRev = 1 } $page2
    $pRenRes = Invoke-Hub $hubA 'SendOp' @($boardId, $pRen)
    Check 'page is renamed' ($pRenRes.ok -and $pRenRes.op.payload.before -eq 'Page 2' -and $pRenRes.op.payload.after -eq 'Cover' -and $pRenRes.op.payload.rev -eq 2)
    $pRenStale = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.rename' 'Renamed the page to “Draft”' @{ id = $page2; title = 'Draft'; expectRev = 1 } $page2))
    Check 'renaming against an old page revision is refused' (-not $pRenStale.ok -and $pRenStale.error -eq 'stale')

    $pRemStale = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.remove' 'Removed “Cover”' @{ id = $page2; expectRev = 1 } $page2))
    Check 'removing against an old page revision is refused' (-not $pRemStale.ok -and $pRemStale.error -eq 'stale')

    $pRem = New-Op 'page.remove' 'Removed “Cover”' @{ id = $page2; expectRev = 2 } $page2
    $pRemRes = Invoke-Hub $hubA 'SendOp' @($boardId, $pRem)
    Check 'page is removed' ($pRemRes.ok -and $pRemRes.op.payload.page.rev -eq 3 -and $pRemRes.op.payload.page.title -eq 'Cover')
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $pRem.id }

    $pRes = New-Op 'page.restore' 'Undo: Removed “Cover”' @{ page = @{ id = $page2; title = 'Cover'; position = 2 }; expectRev = 3 } $page2 $pRem.id
    $pResRes = Invoke-Hub $hubA 'SendOp' @($boardId, $pRes)
    Check 'undo restores the page' ($pResRes.ok -and $pResRes.op.payload.page.rev -eq 4)
    $pResAgain = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.restore' 'Undo: Removed “Cover”' @{ page = @{ id = $page2; title = 'Cover'; position = 2 }; expectRev = 3 } $page2))
    Check 'restoring an already restored page is refused' (-not $pResAgain.ok -and $pResAgain.error -eq 'stale')

    $pRem2 = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.remove' 'Removed “Cover”' @{ id = $page2; expectRev = 4 } $page2))
    Check 'page can be removed again' ($pRem2.ok -and $pRem2.op.payload.page.rev -eq 5)

    $pLast = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.remove' 'Removed “Page 1”' @{ id = $page1; expectRev = 1 } $page1))
    Check 'the last page cannot be removed' (-not $pLast.ok -and $pLast.error -eq 'bad_request')

    $pAddMissing = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'page.add' 'Added page' @{ title = 'No id' }))
    Check 'page add needs an id' (-not $pAddMissing.ok -and $pAddMissing.error -eq 'bad_request')

    $state = Invoke-Api GET "/api/boards/$boardId" $A
    Check 'only the first page is left' ($state.Json.pages.Count -eq 1 -and $state.Json.pages[0].id -eq $page1)

    Write-Host "`nPermissions and board settings" -ForegroundColor Cyan

    $roleByB = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'member.role' 'Changed role' @{ userId = $A.id; role = 'view' }))
    Check 'editor cannot change roles' (-not $roleByB.ok -and $roleByB.error -eq 'forbidden')

    $demote = New-Op 'member.role' "Changed Leo's role to Viewer" @{ userId = $B.id; role = 'view' }
    $demoteRes = Invoke-Hub $hubA 'SendOp' @($boardId, $demote)
    Check 'manager demotes B to viewer' ($demoteRes.ok -and $demoteRes.op.payload.before -eq 'edit' -and $demoteRes.op.payload.after -eq 'view')
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $demote.id }

    $rejoin = Invoke-Hub $hubB 'JoinBoard' @($boardId)
    Check 'B is now a viewer' ($rejoin.role -eq 'view')

    $drawAsViewer = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'element.add' 'Drew a line' @{ id = [guid]::NewGuid().ToString(); pageId = $page1; type = 'line'; data = @{ x1 = 0; y1 = 0; x2 = 50; y2 = 50; color = '#000'; width = 4 } } $page1))
    Check 'viewer cannot draw' (-not $drawAsViewer.ok -and $drawAsViewer.error -eq 'forbidden')
    $pageAsViewer = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'page.add' 'Added page' @{ id = [guid]::NewGuid().ToString(); title = 'Page 3' }))
    Check 'viewer cannot add pages' (-not $pageAsViewer.ok -and $pageAsViewer.error -eq 'forbidden')

    $sameRole = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'member.role' 'Changed role' @{ userId = $B.id; role = 'view' }))
    Check 'setting the same role again is refused' (-not $sameRole.ok -and $sameRole.error -eq 'bad_request')
    $selfRole = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'member.role' 'Changed role' @{ userId = $A.id; role = 'view' }))
    Check 'manager cannot change their own role' (-not $selfRole.ok -and $selfRole.error -eq 'bad_request')
    $ghostRole = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'member.role' 'Changed role' @{ userId = [guid]::NewGuid().ToString(); role = 'edit' }))
    Check 'changing a stranger is refused' (-not $ghostRole.ok -and $ghostRole.error -eq 'not_found')

    $promote = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'member.role' "Changed Leo's role to Editor + pages" @{ userId = $B.id; role = 'pages' }))
    Check 'manager gives B page rights' ($promote.ok -and $promote.op.payload.after -eq 'pages')
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $promote.op.id }
    $rejoin2 = Invoke-Hub $hubB 'JoinBoard' @($boardId)
    Check 'B is now editor with pages' ($rejoin2.role -eq 'pages')

    $page3 = [guid]::NewGuid().ToString()
    $bAdd = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'page.add' 'Added “Page 2”' @{ id = $page3; title = 'Page 2' }))
    Check 'B can add a page now' ($bAdd.ok -and $bAdd.op.payload.page.title -eq 'Page 2' -and $bAdd.op.payload.page.position -ge 2)
    $bRem = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'page.remove' 'Removed “Page 2”' @{ id = $page3; expectRev = 1 } $page3))
    Check 'B can remove it again' ($bRem.ok)

    $setRole = New-Op 'board.settings' 'Set link access to Viewer' @{ defaultRole = 'view' }
    $setRoleRes = Invoke-Hub $hubA 'SendOp' @($boardId, $setRole)
    Check 'link default is set to viewer' ($setRoleRes.ok -and $setRoleRes.op.payload.before -eq 'edit' -and $setRoleRes.op.payload.after -eq 'view')
    $badSetting = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'board.settings' 'Set link access' @{ defaultRole = 'owner' }))
    Check 'unknown link default is refused' (-not $badSetting.ok -and $badSetting.error -eq 'bad_request')

    $hubC = Connect-Hub $Noor $Base
    $joinC = Invoke-Hub $hubC 'JoinBoard' @($boardId)
    Check 'newcomer joins as viewer through the link' ($joinC.role -eq 'view')
    $joinedC = Wait-HubEvent $hubA 'MemberJoined' { param($a) $a[0].userId -eq $Noor.id }
    Check 'manager sees the newcomer arrive' ($null -ne $joinedC -and $joinedC[0].role -eq 'view')

    $renameByB = Invoke-Hub $hubB 'SendOp' @($boardId, (New-Op 'board.rename' 'Renamed the board' @{ title = 'Hijacked' }))
    Check 'non-manager cannot rename the board' (-not $renameByB.ok -and $renameByB.error -eq 'forbidden')

    $rename = New-Op 'board.rename' 'Renamed the board to “Friday sketch”' @{ title = 'Friday sketch' }
    $renameRes = Invoke-Hub $hubA 'SendOp' @($boardId, $rename)
    Check 'manager renames the board' ($renameRes.ok -and $renameRes.op.payload.before -eq 'Studio wall' -and $renameRes.op.payload.after -eq 'Friday sketch')
    $null = Wait-HubEvent $hubB 'OpApplied' { param($a) $a[0].id -eq $rename.id }
    $longRename = Invoke-Hub $hubA 'SendOp' @($boardId, (New-Op 'board.rename' 'Renamed the board' @{ title = ('y' * 61) }))
    Check 'overlong board title is refused' (-not $longRename.ok -and $longRename.error -eq 'bad_request')

    $state = Invoke-Api GET "/api/boards/$boardId" $B
    Check 'state reflects title and default role' ($state.Json.board.title -eq 'Friday sketch' -and $state.Json.board.defaultRole -eq 'view' -and $state.Json.myRole -eq 'pages')
    Check 'element came back with its moved data' ($state.Json.elements.Count -eq 1 -and $state.Json.elements[0].data.points[0][0] -eq 110 -and $state.Json.elements[0].rev -eq 5)

    Write-Host "`nThumbnail and history" -ForegroundColor Cyan

    $png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    $thumbB = Invoke-Api PUT "/api/boards/$boardId/thumbnail" $B @{ thumbnail = $png }
    Check 'editor can save a thumbnail' ($thumbB.Status -eq 200)
    $thumbC = Invoke-Api PUT "/api/boards/$boardId/thumbnail" $Noor @{ thumbnail = $png }
    Check 'viewer cannot save a thumbnail' ($thumbC.Status -eq 403)
    $thumbBad = Invoke-Api PUT "/api/boards/$boardId/thumbnail" $A @{ thumbnail = 'data:text/html;base64,AAAA' }
    Check 'thumbnail must be an image' ($thumbBad.Status -eq 400)
    $thumbHuge = Invoke-Api PUT "/api/boards/$boardId/thumbnail" $A @{ thumbnail = ('data:image/jpeg;base64,' + ('A' * 300001)) }
    Check 'oversized thumbnail is refused' ($thumbHuge.Status -eq 400)

    $list = Invoke-Api GET '/api/boards'
    $listed = $list.Json.boards | Where-Object { $_.id -eq $boardId }
    Check 'list carries the preview image' ($listed.thumbnail -like 'data:image/png;base64,*' -and $listed.title -eq 'Friday sketch')

    $state = Invoke-Api GET "/api/boards/$boardId" $A
    $allSeq = $state.Json.ops | ForEach-Object { $_.seq }
    $descending = $true
    for ($i = 1; $i -lt $allSeq.Count; $i++) { if ($allSeq[$i] -ge $allSeq[$i - 1]) { $descending = $false } }
    Check 'history is newest first' ($descending -and $allSeq.Count -eq 17)

    $hist2 = Invoke-Api GET "/api/boards/$boardId/history?before=10&limit=3"
    Check 'older history pages backwards' ($hist2.Status -eq 200 -and $hist2.Json.ops.Count -eq 3 -and $hist2.Json.ops[0].seq -eq 9 -and $hist2.Json.ops[2].seq -eq 7)

    $opsAll = Invoke-Api GET "/api/boards/$boardId/ops?since=0"
    Check 'ops since zero returns the full log in order' ($opsAll.Status -eq 200 -and $opsAll.Json.ops.Count -eq 17 -and $opsAll.Json.ops[0].seq -eq 1 -and $opsAll.Json.ops[-1].seq -eq 17)
    $since = $allSeq[4]
    $opsTail = Invoke-Api GET "/api/boards/$boardId/ops?since=$since"
    Check 'ops since a sequence number skips older entries' ($opsTail.Json.ops.Count -eq ($allSeq[0] - $since) -and $opsTail.Json.ops[0].seq -eq ($since + 1))

    Write-Host "`nLeaving, deleting and persistence" -ForegroundColor Cyan

    Start-Sleep -Seconds 35
    $idleOk = $true
    try { $null = Invoke-Hub $hubA 'SetActivePage' @($boardId, $page1) } catch { $idleOk = $false }
    Check 'connection survives 35 seconds without traffic' ($idleOk -and -not $hubA.Closed)

    Close-Hub $hubB
    $afterLeave = Wait-HubEvent $hubA 'PresenceChanged' { param($a) @($a[0]).Count -eq 2 -and -not (@($a[0]) | Where-Object { $_.userId -eq $B.id }) }
    Check 'others see B leave' ($null -ne $afterLeave)

    $delByB = Invoke-Api DELETE "/api/boards/$boardId" $B
    Check 'non-manager cannot delete the board' ($delByB.Status -eq 403)

    $deletedId = $boardId
    $del = Invoke-Api DELETE "/api/boards/$boardId" $A
    Check 'manager deletes the board' ($del.Status -eq 200 -and $del.Json.ok)
    $boardId = $null

    $gone = Invoke-Api GET "/api/boards/$deletedId" $A
    Check 'deleted board is gone' ($gone.Status -eq 404)

    $orphan = Invoke-Hub $hubA 'SendOp' @($deletedId, (New-Op 'board.rename' 'Renamed the board' @{ title = 'Ghost' }))
    Check 'ops on a deleted board are refused' (-not $orphan.ok -and $orphan.error -eq 'not_found')

    $delSecond = Invoke-Api DELETE "/api/boards/$secondId" $A
    Check 'second board can be deleted' ($delSecond.Status -eq 200)
    $secondId = $null
} catch {
    $script:failed++
    Write-Host "`nUNEXPECTED ERROR: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host ($_.ScriptStackTrace -split "`n" | Select-Object -First 4 | Out-String) -ForegroundColor DarkGray
} finally {
    Close-Hub $hubA
    Close-Hub $hubB
    Close-Hub $hubC
    foreach ($id in @($boardId, $secondId)) {
        if ($id) { try { $null = Invoke-Api DELETE "/api/boards/$id" $A } catch { } }
    }
}

Write-Host "`n$($script:passed) passed, $($script:failed) failed"
if ($script:failed -gt 0) { exit 1 }
