using System.IO;
using System.Net.Security;
using System.Reflection;
using System.Security.Authentication;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media.Imaging;
using MouseEventArgs = System.Windows.Input.MouseEventArgs;
using KeyEventArgs = System.Windows.Input.KeyEventArgs;
using TextBox = System.Windows.Controls.TextBox;
using Button = System.Windows.Controls.Button;
using Image = System.Windows.Controls.Image;
using Clipboard = System.Windows.Clipboard;

namespace AZRemoteConnect;

public partial class InternetWindow : Window
{
    private InternetClient? internet;
    private LanHost? host;
    private CancellationTokenSource? onlineStop, sessionStop;
    private SslStream? viewer;
    private readonly SemaphoreSlim inputLock = new(1);
    private Window? fullScreen;
    private bool busy, closing, onlineChanging;
    private string? target;
    private static string SettingsPath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AZRemoteConnect", "relay.txt");

    public InternetWindow() { InitializeComponent(); }
    private void SetStatus(string text) => Dispatcher.Invoke(() =>
    {
        SessionState.Text = text;
        if (text.StartsWith("Server disconnected", StringComparison.Ordinal))
        {
            OnlineState.Text = "Offline — click Go online to reconnect";
            ConnectButton.IsEnabled = false;
        }
        else if (text is "Host declined" or "Approval timed out" or "Device unavailable or busy" || text.StartsWith("Please wait", StringComparison.Ordinal))
        { busy = false; ConnectButton.IsEnabled = internet != null; }
    });
    private async void Window_Loaded(object sender, RoutedEventArgs e)
    {
        string endpoint = Assembly.GetExecutingAssembly().GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(a => a.Key == "RelayEndpoint")?.Value ?? "";
        if (string.IsNullOrWhiteSpace(endpoint))
        {
            SetupPanel.Visibility = Visibility.Visible;
            if (File.Exists(SettingsPath)) endpoint = File.ReadAllText(SettingsPath).Trim();
        }
        if (!string.IsNullOrWhiteSpace(endpoint)) { ServerAddress.Text = endpoint; await GoOnlineAsync(); }
        else SetStatus("Server hosting is required before internet connections are available.");
    }
    private async void Online_Click(object sender, RoutedEventArgs e) => await GoOnlineAsync();
    private async Task GoOnlineAsync()
    {
        if (onlineChanging) return;
        onlineChanging = true; OnlineButton.IsEnabled = false;
        try
        {
            await GoOfflineAsync();
            var endpoint = new Uri(ServerAddress.Text.Trim());
            onlineStop = new CancellationTokenSource();
            host = new LanHost(() => Task.FromResult(false)); // No inbound LAN listener is opened.
            var connection = new InternetClient(endpoint, ApproveAsync, AcceptSessionAsync, SetStatus);
            connection.SessionEnded += () =>
            {
                if (internet != connection) return;
                sessionStop?.Cancel(); viewer?.Dispose();
                busy = false; ConnectButton.IsEnabled = connection.IsOnline;
            };
            internet = connection;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(onlineStop.Token);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            OnlineState.Text = "Connecting…";
            await connection.StartAsync(host.Fingerprint, timeout.Token);
            Directory.CreateDirectory(Path.GetDirectoryName(SettingsPath)!);
            File.WriteAllText(SettingsPath, endpoint.AbsoluteUri);
            LocalId.Text = connection.DeviceId;
            OnlineState.Text = "Online · approval required for every session";
            ConnectButton.IsEnabled = true;
            SetStatus("Ready. Share your ID or enter the other PC's ID.");
        }
        catch (Exception ex) { await GoOfflineAsync(); SetStatus("Could not go online: " + ex.Message); }
        finally { onlineChanging = false; OnlineButton.IsEnabled = true; }
    }
    private async Task<bool> ApproveAsync(string from)
    {
        if (closing || busy) return false;
        busy = true;
        ConnectButton.IsEnabled = false;
        var answer = await Dispatcher.InvokeAsync(() => System.Windows.MessageBox.Show(this,
            "Device " + from + " requests to VIEW YOUR SCREEN AND CONTROL YOUR MOUSE AND KEYBOARD.\n\nOnly allow this if you are expecting this person. Do you want to allow this session?",
            "AZ RemoteConnect — Incoming request", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes);
        if (!answer) { busy = false; ConnectButton.IsEnabled = internet != null; }
        else SetStatus("You approved device " + from + ". Establishing encrypted session…");
        return answer;
    }
    private async Task AcceptSessionAsync(string role, string ticket, string expectedFingerprint)
    {
        var connection = internet ?? throw new IOException("Offline");
        var currentHost = host ?? throw new IOException("Offline");
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(onlineStop!.Token);
        sessionStop = stop;
        try
        {
            using var attach = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            attach.CancelAfter(TimeSpan.FromSeconds(25));
            using var tunnel = await WebSocketStream.OpenAsync(connection.Endpoint, ticket, attach.Token);
            if (role == "host")
            {
                SetStatus("SHARING THIS PC · End session to stop remote access");
                // Disposing the tunnel immediately unblocks host reads on local stop.
                using var cancellation = stop.Token.Register(tunnel.Dispose);
                await currentHost.HandleRelayAsync(tunnel);
            }
            else
            {
                using var tls = new SslStream(tunnel, false, (_, cert, _, _) => cert != null &&
                    string.Equals(RemoteTransport.Fingerprint(cert), expectedFingerprint, StringComparison.Ordinal));
                viewer = tls;
                await tls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
                { TargetHost = "AZRemoteConnect-Host-v2", EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13 }, attach.Token);
                await RemoteTransport.SendAsync(tls, new { type = "pair" }, attach.Token);
                using var reply = await RemoteTransport.ReadAsync(tls, attach.Token);
                if (RemoteTransport.Field(reply, "type") != "approved") throw new IOException("Host did not open session");
                EmptyHint.Visibility = Visibility.Collapsed;
                SetStatus("Connected to " + target + " · Click the remote screen to control it");
                await SendInputAsync(new { type = "quality", profile = SelectedQuality() });
                while (!stop.IsCancellationRequested)
                {
                    using var packet = await RemoteTransport.ReadAsync(tls, stop.Token);
                    if (RemoteTransport.Field(packet, "type") != "frame") continue;
                    using var imageBytes = new MemoryStream(Convert.FromBase64String(RemoteTransport.Field(packet, "jpeg")));
                    var image = new BitmapImage(); image.BeginInit(); image.CacheOption = BitmapCacheOption.OnLoad;
                    image.StreamSource = imageBytes; image.EndInit(); image.Freeze(); Desktop.Source = image;
                }
            }
        }
        finally
        {
            viewer = null;
            if (sessionStop == stop) sessionStop = null;
            Desktop.Source = null; EmptyHint.Visibility = Visibility.Visible;
            fullScreen?.Close(); busy = false; ConnectButton.IsEnabled = internet == connection && connection.IsOnline && !closing;
        }
    }
    private async void Connect_Click(object sender, RoutedEventArgs e)
    {
        if (internet == null || busy) return;
        target = TargetId.Text.Trim();
        if (!Regex.IsMatch(target, "^[0-9]{8}$")) { SetStatus("Enter the other PC's eight-digit ID."); return; }
        busy = true; ConnectButton.IsEnabled = false;
        try { await internet.ConnectAsync(target); SetStatus("Requesting permission from " + target + "…"); }
        catch (Exception ex) { busy = false; ConnectButton.IsEnabled = true; SetStatus(ex.Message); }
    }
    private async void Disconnect_Click(object sender, RoutedEventArgs e)
    {
        sessionStop?.Cancel(); viewer?.Dispose();
        if (internet != null) { try { await internet.CancelAsync(); } catch { } }
        busy = false; ConnectButton.IsEnabled = internet != null;
        SetStatus("Session ended. Your PC remains online for approved requests.");
    }
    private async Task GoOfflineAsync()
    {
        onlineStop?.Cancel(); sessionStop?.Cancel(); viewer?.Dispose();
        var previous = internet; internet = null;
        if (previous != null) await previous.DisposeAsync();
        if (host != null) { await host.DisposeAsync(); host = null; }
        busy = false; ConnectButton.IsEnabled = false;
        OnlineState.Text = "Offline"; LocalId.Text = "— — — — — — — —";
    }
    private async void Offline_Click(object sender, RoutedEventArgs e) { await GoOfflineAsync(); SetStatus("Offline. Remote access is stopped."); }
    private void CopyId_Click(object sender, RoutedEventArgs e) { if (internet != null && internet.DeviceId.Length == 8) Clipboard.SetText(internet.DeviceId); }
    private async Task SendInputAsync(object packet)
    {
        var stream = viewer; var stop = sessionStop;
        if (stream == null || stop == null) return;
        await inputLock.WaitAsync();
        try { if (viewer == stream && !stop.IsCancellationRequested) await RemoteTransport.SendAsync(stream, packet, stop.Token); }
        catch (Exception ex) { SetStatus("Input stopped: " + ex.Message); }
        finally { inputLock.Release(); }
    }
    private static bool Point(Image view, MouseEventArgs e, out double x, out double y)
    {
        x = y = 0;
        if (view.Source is not BitmapSource source || view.ActualWidth <= 0 || view.ActualHeight <= 0) return false;
        double scale = Math.Min(view.ActualWidth / source.PixelWidth, view.ActualHeight / source.PixelHeight);
        double width = source.PixelWidth * scale, height = source.PixelHeight * scale;
        var p = e.GetPosition(view); x = (p.X - (view.ActualWidth - width) / 2) / width; y = (p.Y - (view.ActualHeight - height) / 2) / height;
        return x is >= 0 and <= 1 && y is >= 0 and <= 1;
    }
    private async void Desktop_MouseDown(object sender, MouseButtonEventArgs e)
    {
        if (viewer == null || sender is not Image view || !Point(view, e, out var x, out var y)) return;
        view.Focus(); e.Handled = true;
        if (e.ChangedButton == MouseButton.Left) { view.CaptureMouse(); await SendInputAsync(new { type = "mouse", x, y, action = "down" }); }
        else if (e.ChangedButton == MouseButton.Right) await SendInputAsync(new { type = "mouse", x, y, action = "right" });
    }
    private async void Desktop_MouseMove(object sender, MouseEventArgs e)
    {
        if (viewer == null || sender is not Image view || !Point(view, e, out var x, out var y) || inputLock.CurrentCount == 0) return;
        await SendInputAsync(new { type = "mouse", x, y, action = "move" });
    }
    private async void Desktop_MouseUp(object sender, MouseButtonEventArgs e)
    {
        if (e.ChangedButton != MouseButton.Left || sender is not Image view) return;
        view.ReleaseMouseCapture(); e.Handled = true;
        // Always release even if the pointer left the displayed desktop.
        await SendInputAsync(new { type = "button", button = "left", action = "up" });
    }
    private async void Desktop_MouseWheel(object sender, MouseWheelEventArgs e) { e.Handled = true; await SendInputAsync(new { type = "scroll", delta = e.Delta }); }
    private async void Desktop_KeyDown(object sender, KeyEventArgs e)
    {
        if (viewer == null) return;
        var key = e.Key == Key.System ? e.SystemKey : e.Key;
        string? name = key switch { Key.Back => "BACKSPACE", Key.Enter => "ENTER", Key.Tab => "TAB", Key.Escape => "ESC", Key.Delete => "DELETE", Key.Left => "LEFT", Key.Right => "RIGHT", Key.Up => "UP", Key.Down => "DOWN", Key.Home => "HOME", Key.End => "END", Key.PageUp => "PAGEUP", Key.PageDown => "PAGEDOWN", _ => null };
        var modifiers = Keyboard.Modifiers;
        if (name == null && (modifiers & (ModifierKeys.Control | ModifierKeys.Alt)) != 0)
        {
            if (key >= Key.A && key <= Key.Z) name = key.ToString();
            else if (key >= Key.D0 && key <= Key.D9) name = ((int)key - (int)Key.D0).ToString();
        }
        if (name == null) return;
        e.Handled = true;
        await SendInputAsync(new { type = "key", key = name, modifiers = ((modifiers & ModifierKeys.Control) != 0 ? "CTRL " : "") + ((modifiers & ModifierKeys.Alt) != 0 ? "ALT " : "") + ((modifiers & ModifierKeys.Shift) != 0 ? "SHIFT" : "") });
    }
    private async void Desktop_TextInput(object sender, TextCompositionEventArgs e) { e.Handled = true; if (e.Text.Length is > 0 and <= 200) await SendInputAsync(new { type = "text", value = e.Text }); }
    private string SelectedQuality() => Quality.SelectedIndex switch { 0 => "data", 2 => "smooth", _ => "balanced" };
    private async void Quality_Changed(object sender, SelectionChangedEventArgs e) { if (IsLoaded) await SendInputAsync(new { type = "quality", profile = SelectedQuality() }); }
    private void FullScreen_Click(object sender, RoutedEventArgs e)
    {
        if (viewer == null || fullScreen != null) return;
        var view = new Image { Stretch = System.Windows.Media.Stretch.Uniform, Focusable = true };
        view.SetBinding(Image.SourceProperty, new System.Windows.Data.Binding("Source") { Source = Desktop });
        view.MouseDown += Desktop_MouseDown; view.MouseUp += Desktop_MouseUp; view.MouseMove += Desktop_MouseMove; view.MouseWheel += Desktop_MouseWheel;
        view.PreviewKeyDown += Desktop_KeyDown; view.PreviewTextInput += Desktop_TextInput;
        fullScreen = new Window { Title = "AZ RemoteConnect · remote desktop", Owner = this, WindowState = WindowState.Maximized, Background = System.Windows.Media.Brushes.Black, Content = view };
        fullScreen.Closed += (_, _) => { fullScreen = null; }; fullScreen.Show(); view.Focus();
    }
    private async void Text_Click(object sender, RoutedEventArgs e)
    {
        if (viewer == null) return;
        var text = new TextBox { Margin = new Thickness(14), MaxLength = 200, MinWidth = 300 };
        var send = new Button { Content = "Send text", Margin = new Thickness(14), IsDefault = true };
        var panel = new StackPanel(); panel.Children.Add(text); panel.Children.Add(send);
        var dialog = new Window { Owner = this, Title = "Type into the remote PC's focused field", SizeToContent = SizeToContent.WidthAndHeight, WindowStartupLocation = WindowStartupLocation.CenterOwner, Content = panel };
        send.Click += (_, _) => { dialog.DialogResult = true; };
        if (dialog.ShowDialog() == true) await SendInputAsync(new { type = "text", value = text.Text });
    }
    protected override async void OnClosed(EventArgs e)
    {
        closing = true; fullScreen?.Close(); await GoOfflineAsync(); base.OnClosed(e);
    }
}
