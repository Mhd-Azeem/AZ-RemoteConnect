using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using AZRemoteConnect;

using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(35));
var endpoint = new Uri(args[0]);
var dir = Path.Combine(Path.GetTempPath(), "az-integration-" + Guid.NewGuid());
var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var hostFinished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
await using var host = new LanHost(() => Task.FromResult(false));
InternetClient? hostClient = null, viewerClient = null;
try
{
    int approvals = 0;
    hostClient = new InternetClient(endpoint, from => { approvals++; return Task.FromResult(true); }, async (role, ticket, fingerprint) =>
    {
        try
        {
            if (role != "host") throw new Exception("Wrong host role");
            using var tunnel = await WebSocketStream.OpenAsync(endpoint, ticket, timeout.Token);
            await host.HandleRelayAsync(tunnel);
        }
        finally { hostFinished.TrySetResult(); }
    }, Console.WriteLine, Path.Combine(dir, "host"));
    viewerClient = new InternetClient(endpoint, _ => Task.FromResult(false), async (role, ticket, fingerprint) =>
    {
        try
        {
            if (role != "viewer") throw new Exception("Wrong viewer role");
            using var tunnel = await WebSocketStream.OpenAsync(endpoint, ticket, timeout.Token);
            using var tls = new SslStream(tunnel, false, (_, cert, _, _) => cert != null && RemoteTransport.Fingerprint(cert) == fingerprint);
            await tls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions { TargetHost = "AZRemoteConnect-Host-v2", EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13 }, timeout.Token);
            await RemoteTransport.SendAsync(tls, new { type = "pair" }, timeout.Token);
            using var hello = await RemoteTransport.ReadAsync(tls, timeout.Token);
            if (RemoteTransport.Field(hello, "type") != "approved") throw new Exception("Missing host approval");
            using var frame = await RemoteTransport.ReadAsync(tls, timeout.Token);
            if (RemoteTransport.Field(frame, "type") != "frame") throw new Exception("Missing frame");
            var bytes = Convert.FromBase64String(RemoteTransport.Field(frame, "jpeg"));
            using var image = System.Drawing.Image.FromStream(new MemoryStream(bytes));
            if (image.Width < 1 || image.Height < 1) throw new Exception("Invalid JPEG");
            Console.WriteLine($"PASS: TLS tunnel delivered real desktop JPEG {image.Width}x{image.Height} ({bytes.Length} bytes), approvals={approvals}");
            received.TrySetResult();
        }
        catch (Exception ex) { received.TrySetException(ex); }
    }, Console.WriteLine, Path.Combine(dir, "viewer"));
    await hostClient.StartAsync(host.Fingerprint, timeout.Token);
    using var viewerCert = RemoteTransport.MakeCertificate();
    await viewerClient.StartAsync(RemoteTransport.Fingerprint(viewerCert), timeout.Token);
    if (hostClient.DeviceId == viewerClient.DeviceId) throw new Exception("Duplicate ID");
    await viewerClient.ConnectAsync(hostClient.DeviceId);
    await received.Task.WaitAsync(timeout.Token);
    await hostFinished.Task.WaitAsync(timeout.Token);
    if (approvals != 1) throw new Exception("Approval count mismatch");
    var savedId = viewerClient.DeviceId;
    await viewerClient.DisposeAsync(); viewerClient = null;
    await Task.Delay(250, timeout.Token);
    viewerClient = new InternetClient(endpoint, _ => Task.FromResult(false), (_, _, _) => Task.CompletedTask, Console.WriteLine, Path.Combine(dir, "viewer"));
    await viewerClient.StartAsync(RemoteTransport.Fingerprint(viewerCert), timeout.Token);
    if (viewerClient.DeviceId != savedId) throw new Exception("Device ID changed");
    Console.WriteLine("PASS: Windows DPAPI identity survives reconnect; session closed cleanly");
}
finally
{
    if (viewerClient != null) await viewerClient.DisposeAsync();
    if (hostClient != null) await hostClient.DisposeAsync();
    if (Directory.Exists(dir)) Directory.Delete(dir, true);
}
