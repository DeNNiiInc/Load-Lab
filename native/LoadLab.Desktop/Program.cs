using System.Diagnostics;
using System.Text.Json;
using LoadLab.Core;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace LoadLab.Desktop;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        int port = int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var ep) ? ep : 0;
        string dataDir = Environment.GetEnvironmentVariable("LAB_DATA_DIR")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LoadLab");
        int? appPort = int.TryParse(Environment.GetEnvironmentVariable("LAB_APP_PORT"), out var ap) ? ap : null;
        bool headless = false;

        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--version":
                case "-v":
                    Console.WriteLine($"Load Lab Native Desktop v{LoadLabVersion.Current} (.NET {Environment.Version})");
                    return 0;
                case "--headless":
                    headless = true;
                    break;
                case "--port" when i + 1 < args.Length && int.TryParse(args[++i], out var p):
                    port = p;
                    break;
                case "--data-dir" when i + 1 < args.Length:
                    dataDir = args[++i];
                    break;
                case "--app-port" when i + 1 < args.Length && int.TryParse(args[++i], out var a):
                    appPort = a;
                    break;
            }
        }

        if (headless)
        {
            RunHeadlessAsync(port, dataDir, appPort).GetAwaiter().GetResult();
            return 0;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm(port, dataDir, appPort));
        return 0;
    }

    private static async Task RunHeadlessAsync(int port, string dataDir, int? appPort)
    {
        bool openAccess = Environment.GetEnvironmentVariable("LAB_REQUIRE_AUTH") != "1"
            && Environment.GetEnvironmentVariable("LAB_POLICY") is null
            && Environment.GetEnvironmentVariable("LAB_SEAL_KEY") is null;
        await using var server = await LoadLabServer.StartAsync(
            port: port,
            dataDir: dataDir,
            appPort: appPort,
            openAccess: openAccess,
            logStream: line => Console.WriteLine(line));
        Console.WriteLine($"Load Lab is ready at {server.Origin}");
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Console.CancelKeyPress += (_, e) => { e.Cancel = true; tcs.TrySetResult(); };
        AppDomain.CurrentDomain.ProcessExit += (_, _) => tcs.TrySetResult();
        await tcs.Task;
    }
}

internal sealed class MainForm : Form
{
    private readonly int _port;
    private readonly string _dataDir;
    private readonly int? _appPort;
    private readonly Label _statusLabel;
    private readonly WebView2 _webView;
    private readonly Button _copyKeyButton;
    private readonly bool _openAccess;
    private LoadLabServer? _server;
    private bool _shutdownComplete;

    public MainForm(int port, string dataDir, int? appPort)
    {
        _port = port;
        _dataDir = Path.GetFullPath(dataDir);
        _appPort = appPort;
        _openAccess = Environment.GetEnvironmentVariable("LAB_REQUIRE_AUTH") != "1"
            && Environment.GetEnvironmentVariable("LAB_POLICY") is null
            && Environment.GetEnvironmentVariable("LAB_SEAL_KEY") is null;

        Text = $"Load Lab v{LoadLabVersion.Current} — Beyond Cloud Technology";
        Width = 1380;
        Height = 900;
        MinimumSize = new Size(920, 620);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(17, 38, 41);

        var toolbar = new Panel
        {
            Dock = DockStyle.Top,
            Height = 44,
            BackColor = Color.FromArgb(17, 38, 41),
            Padding = new Padding(12, 6, 12, 6)
        };

        _statusLabel = new Label
        {
            Text = "● Starting local engine…",
            ForeColor = Color.FromArgb(104, 234, 190),
            AutoSize = true,
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            Location = new Point(12, 13)
        };

        var btnPanel = new FlowLayoutPanel
        {
            Dock = DockStyle.Right,
            AutoSize = true,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            BackColor = Color.Transparent
        };

        Button MakeBtn(string text, EventHandler onClick)
        {
            var b = new Button
            {
                Text = text,
                AutoSize = true,
                FlatStyle = FlatStyle.Flat,
                ForeColor = Color.FromArgb(236, 244, 244),
                BackColor = Color.FromArgb(28, 54, 57),
                Font = new Font("Segoe UI", 8.75f, FontStyle.Regular),
                Margin = new Padding(6, 0, 0, 0),
                Padding = new Padding(8, 2, 8, 2),
                Cursor = Cursors.Hand
            };
            b.FlatAppearance.BorderColor = Color.FromArgb(64, 86, 87);
            b.Click += onClick;
            return b;
        }

        _copyKeyButton = MakeBtn("Copy Operator Key", OnCopyKey);
        _copyKeyButton.Visible = !_openAccess;
        btnPanel.Controls.Add(_copyKeyButton);
        btnPanel.Controls.Add(MakeBtn("Open in Browser", (_, _) => OpenUrl(_server?.Origin)));
        btnPanel.Controls.Add(MakeBtn("Data Folder", (_, _) => OpenFolder(_dataDir)));
        btnPanel.Controls.Add(MakeBtn("Reload", (_, _) => _webView?.CoreWebView2?.Reload()));
        btnPanel.Controls.Add(MakeBtn("Exit", (_, _) => Close()));

        toolbar.Controls.Add(_statusLabel);
        toolbar.Controls.Add(btnPanel);

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(243, 246, 247)
        };

        Controls.Add(_webView);
        Controls.Add(toolbar);

        Load += async (_, _) => await InitializeAsync();
        FormClosing += async (_, e) =>
        {
            if (_shutdownComplete || _server is null) return;
            e.Cancel = true;
            var srv = _server;
            _server = null;
            try { await srv.DisposeAsync(); } catch { }
            _shutdownComplete = true;
            Close();
        };
    }

    private async Task InitializeAsync()
    {
        try
        {
            _server = await LoadLabServer.StartAsync(port: _port, dataDir: _dataDir, appPort: _appPort, openAccess: _openAccess);
            _copyKeyButton.Visible = !_server.OpenAccess;
            _statusLabel.Text = $"● Online · {_server.Origin} · .NET {Environment.Version.Major}";

            var wv2Dir = Path.Combine(_dataDir, "WebView2");
            Directory.CreateDirectory(wv2Dir);
            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: wv2Dir);
            await _webView.EnsureCoreWebView2Async(env);
            _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
            _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
            _webView.CoreWebView2.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                OpenUrl(e.Uri);
            };
            _webView.CoreWebView2.Navigate(_server.Origin);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (_server is not null) OpenUrl(_server.Origin);
            MessageBox.Show(
                this,
                $"Microsoft Edge WebView2 Runtime is not installed on this machine.\n\nLoad Lab opened in your default browser at:\n{_server?.Origin}",
                "Load Lab — Browser Fallback",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
        }
        catch (Exception ex)
        {
            _statusLabel.Text = "● Startup failed";
            _statusLabel.ForeColor = Color.FromArgb(255, 157, 148);
            MessageBox.Show(this, ex.Message, "Load Lab Startup Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void OnCopyKey(object? sender, EventArgs e)
    {
        try
        {
            var accountsFile = _server?.AccountsFilePath;
            if (string.IsNullOrEmpty(accountsFile) || !File.Exists(accountsFile))
            {
                MessageBox.Show(this, "Corporate mode is active; use your enterprise JWT or session token.", "Load Lab", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            using var doc = JsonDocument.Parse(File.ReadAllText(accountsFile));
            var op = doc.RootElement.EnumerateArray()
                .FirstOrDefault(x => x.TryGetProperty("role", out var r) && r.GetString() is "operator" or "org_admin" or "project_admin");
            var key = op.ValueKind == JsonValueKind.Object && op.TryGetProperty("key", out var k) ? k.GetString() : null;
            if (!string.IsNullOrEmpty(key))
            {
                Clipboard.SetText(key);
                _statusLabel.Text = $"● Operator key copied · {_server?.Origin}";
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message, "Could not copy key", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static void OpenUrl(string? url)
    {
        if (string.IsNullOrEmpty(url)) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    private static void OpenFolder(string path)
    {
        try
        {
            Directory.CreateDirectory(path);
            Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
        }
        catch { }
    }
}
