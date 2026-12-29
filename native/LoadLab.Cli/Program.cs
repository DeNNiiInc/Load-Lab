using System.Diagnostics;
using System.Runtime.InteropServices;
using LoadLab.Core;

int port = int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var ep) ? ep : 3000;
string? dataDir = Environment.GetEnvironmentVariable("LAB_DATA_DIR");
int? appPort = int.TryParse(Environment.GetEnvironmentVariable("LAB_APP_PORT"), out var ap) ? ap : null;
bool openBrowser = false;

for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--version":
        case "-v":
            Console.WriteLine($"Load Lab Native Server v{LoadLabVersion.Current} (.NET {Environment.Version})");
            return 0;
        case "--help":
        case "-h":
            Console.WriteLine($"""
                Load Lab Native Server v{LoadLabVersion.Current} (.NET {Environment.Version})
                Bounded workload testing and enterprise performance reporting for isolated local websites.

                Usage: LoadLab-Server [options]
                  --port <number>       Loopback port (default: 3000, or 0 for ephemeral)
                  --data-dir <path>     Persistent data directory (default: %LOCALAPPDATA%/LoadLab)
                  --app-port <number>   Optional opted-in local app port (1024-65535)
                  --open                Open the dashboard URL in your default browser
                  --version             Print version and exit
                  --help                Show this help text
                """);
            return 0;
        case "--port" when i + 1 < args.Length && int.TryParse(args[++i], out var p):
            port = p;
            break;
        case "--data-dir" when i + 1 < args.Length:
            dataDir = args[++i];
            break;
        case "--app-port" when i + 1 < args.Length && int.TryParse(args[++i], out var a):
            appPort = a;
            break;
        case "--open":
            openBrowser = true;
            break;
        default:
            Console.Error.WriteLine($"Unknown option: {args[i]}");
            return 2;
    }
}

bool openAccess = Environment.GetEnvironmentVariable("LAB_REQUIRE_AUTH") != "1"
    && Environment.GetEnvironmentVariable("LAB_POLICY") is null
    && Environment.GetEnvironmentVariable("LAB_SEAL_KEY") is null;

await using var server = await LoadLabServer.StartAsync(
    port: port,
    dataDir: dataDir,
    appPort: appPort,
    openAccess: openAccess,
    logStream: line => Console.WriteLine(line));

if (!server.OpenAccess && server.AccountsFilePath is not null)
    Console.WriteLine($"Access keys are in {server.AccountsFilePath}");
Console.WriteLine($"Load Lab (Native .NET {Environment.Version.Major}) is ready at {server.Origin}");

if (openBrowser)
{
    try { Process.Start(new ProcessStartInfo(server.Origin) { UseShellExecute = true }); }
    catch { }
}

var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
Console.CancelKeyPress += (_, e) => { e.Cancel = true; tcs.TrySetResult(); };
using var sigTerm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, ctx => { ctx.Cancel = true; tcs.TrySetResult(); });
AppDomain.CurrentDomain.ProcessExit += (_, _) => tcs.TrySetResult();
await tcs.Task;
return 0;
