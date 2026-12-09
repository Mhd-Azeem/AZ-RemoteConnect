using System.IO;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text.Json;

namespace AZRemoteConnect;

internal sealed class InternetClient : IAsyncDisposable
{
    private readonly ClientWebSocket control = new();
    private readonly SemaphoreSlim writeLock = new(1);
    private readonly CancellationTokenSource stop = new();
    private readonly Func<string, Task<bool>> approve;
    private readonly Func<string, string, string, Task> accepted;
    private readonly Action<string> status;
    private Task? readTask;
    private string? session;
    public string DeviceId { get; private set; } = "";
    public bool IsOnline => control.State == WebSocketState.Open && DeviceId.Length == 8 && !stop.IsCancellationRequested;
    public event Action? SessionEnded;
    public Uri Endpoint { get; }
    private record Identity(string Id, string Secret);
    private readonly string identityPath;

    public InternetClient(Uri endpoint, Func<string, Task<bool>> approve,
        Func<string, string, string, Task> accepted, Action<string> status, string? identityDirectory = null)
    {
        // Plain WS is strictly limited to loopback development. Never disable
        // certificate validation on the public WSS connection.
        if (endpoint.Scheme != "wss" && !(endpoint.Scheme == "ws" && endpoint.IsLoopback))
            throw new ArgumentException("The server must use wss:// with a valid certificate");
        Endpoint = endpoint; this.approve = approve; this.accepted = accepted; this.status = status;
        identityPath = Path.Combine(identityDirectory ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AZRemoteConnect"), "internet-" + Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(endpoint.AbsoluteUri)))[..16] + ".bin");
    }
    public async Task StartAsync(string fingerprint, CancellationToken ct)
    {
        Identity identity;
        if (File.Exists(identityPath))
            identity = JsonSerializer.Deserialize<Identity>(ProtectedData.Unprotect(File.ReadAllBytes(identityPath), null, DataProtectionScope.CurrentUser))
                ?? throw new IOException("Invalid saved device identity");
        else identity = new Identity("", Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant());
        control.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        await control.ConnectAsync(new Uri(Endpoint, "/control"), ct);
        await SendAsync(new { type = "register", id = identity.Id, secret = identity.Secret, fingerprint });
        using var registered = await WebSocketStream.ReadControlAsync(control, ct);
        DeviceId = RemoteTransport.Field(registered, "id");
        if (RemoteTransport.Field(registered, "type") != "registered" || !System.Text.RegularExpressions.Regex.IsMatch(DeviceId, "^[0-9]{8}$"))
            throw new IOException("Server registration failed");
        Directory.CreateDirectory(Path.GetDirectoryName(identityPath)!);
        File.WriteAllBytes(identityPath, ProtectedData.Protect(JsonSerializer.SerializeToUtf8Bytes(identity with { Id = DeviceId }), null, DataProtectionScope.CurrentUser));
        readTask = ReadLoopAsync();
    }
    public Task ConnectAsync(string target) => SendAsync(new { type = "connect", target });
    public Task CancelAsync() => SendAsync(new { type = "cancel", session });
    private async Task SendAsync(object message)
    {
        await writeLock.WaitAsync(stop.Token);
        try { await control.SendAsync(JsonSerializer.SerializeToUtf8Bytes(message), WebSocketMessageType.Text, true, stop.Token); }
        finally { writeLock.Release(); }
    }
    private async Task ReadLoopAsync()
    {
        try
        {
            while (!stop.IsCancellationRequested)
            {
                using var m = await WebSocketStream.ReadControlAsync(control, stop.Token);
                var type = RemoteTransport.Field(m, "type");
                if (type is "waiting" or "incoming" or "accepted") session = RemoteTransport.Field(m, "session");
                if (type == "incoming")
                    _ = DecideAsync(session!, RemoteTransport.Field(m, "from"));
                else if (type == "accepted")
                    _ = RunSessionAsync(session!, RemoteTransport.Field(m, "role"), RemoteTransport.Field(m, "token"), RemoteTransport.Field(m, "fingerprint"));
                else if (type == "waiting") status("Waiting for the other PC to approve…");
                else if (type is "error" or "ended")
                {
                    session = null;
                    SessionEnded?.Invoke();
                    status(RemoteTransport.Field(m, "message"));
                }
            }
        }
        catch (Exception ex) when (!stop.IsCancellationRequested) { control.Abort(); SessionEnded?.Invoke(); status("Server disconnected: " + ex.Message + ". Click Go online to retry."); }
        catch (OperationCanceledException) { }
    }
    private async Task DecideAsync(string requestedSession, string from)
    {
        try { await SendAsync(new { type = "decision", session = requestedSession, accept = await approve(from) }); }
        catch (Exception ex) { if (!stop.IsCancellationRequested) status("Approval failed: " + ex.Message); }
    }
    private async Task RunSessionAsync(string current, string role, string ticket, string fingerprint)
    {
        try { await accepted(role, ticket, fingerprint); }
        catch (Exception ex) { if (!stop.IsCancellationRequested) status("Session failed: " + ex.Message); }
        finally
        {
            try { await SendAsync(new { type = "cancel", session = current }); } catch { }
            if (session == current) session = null;
        }
    }
    public async ValueTask DisposeAsync()
    {
        stop.Cancel(); control.Abort();
        if (readTask != null) { try { await readTask; } catch { } }
        control.Dispose();
        // Session callbacks can still unwind after cancellation; retain their
        // cancellation source and send lock until the process exits.
    }
}
