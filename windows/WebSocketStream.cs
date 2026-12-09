using System.IO;
using System.Net.WebSockets;
using System.Text.Json;

namespace AZRemoteConnect;

// One reader and one writer, as required by SslStream. TLS writes are divided
// into bounded WebSocket messages; message boundaries are hidden from TLS.
internal sealed class WebSocketStream(ClientWebSocket socket) : Stream
{
    public static async Task<WebSocketStream> OpenAsync(Uri endpoint, string ticket, CancellationToken ct)
    {
        var socket = new ClientWebSocket();
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        try
        {
            await socket.ConnectAsync(new Uri(endpoint, "/tunnel"), ct);
            await socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(new { type = "join", token = ticket }), WebSocketMessageType.Text, true, ct);
            using var reply = await ReadControlAsync(socket, ct);
            if (RemoteTransport.Field(reply, "type") != "ready") throw new IOException("Relay did not open session");
            return new WebSocketStream(socket);
        }
        catch { socket.Dispose(); throw; }
    }

    internal static async Task<JsonDocument> ReadControlAsync(ClientWebSocket ws, CancellationToken ct)
    {
        using var result = new MemoryStream();
        var buffer = new byte[4096];
        while (true)
        {
            var part = await ws.ReceiveAsync(buffer.AsMemory(), ct);
            if (part.MessageType == WebSocketMessageType.Close) throw new IOException("Relay disconnected");
            if (part.MessageType != WebSocketMessageType.Text || result.Length + part.Count > 8192) throw new IOException("Invalid relay response");
            result.Write(buffer, 0, part.Count);
            if (part.EndOfMessage) return JsonDocument.Parse(result.ToArray());
        }
    }
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
    {
        if (buffer.Length == 0) return 0;
        while (true)
        {
            var part = await socket.ReceiveAsync(buffer, ct);
            if (part.MessageType == WebSocketMessageType.Close) return 0;
            if (part.MessageType != WebSocketMessageType.Binary) throw new IOException("Invalid tunnel data");
            if (part.Count > 0) return part.Count;
        }
    }
    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
    {
        while (buffer.Length > 0)
        {
            int length = Math.Min(buffer.Length, 64 * 1024);
            await socket.SendAsync(buffer[..length], WebSocketMessageType.Binary, true, ct);
            buffer = buffer[length..];
        }
    }
    public override Task<int> ReadAsync(byte[] b, int o, int n, CancellationToken ct) => ReadAsync(b.AsMemory(o, n), ct).AsTask();
    public override Task WriteAsync(byte[] b, int o, int n, CancellationToken ct) => WriteAsync(b.AsMemory(o, n), ct).AsTask();
    public override int Read(byte[] b, int o, int n) => ReadAsync(b, o, n, CancellationToken.None).GetAwaiter().GetResult();
    public override void Write(byte[] b, int o, int n) => WriteAsync(b, o, n, CancellationToken.None).GetAwaiter().GetResult();
    public override void Flush() { }
    public override Task FlushAsync(CancellationToken ct) => Task.CompletedTask;
    protected override void Dispose(bool disposing) { if (disposing) socket.Dispose(); base.Dispose(disposing); }
    public override bool CanRead => true;
    public override bool CanWrite => true;
    public override bool CanSeek => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override long Seek(long o, SeekOrigin s) => throw new NotSupportedException();
    public override void SetLength(long n) => throw new NotSupportedException();
}
