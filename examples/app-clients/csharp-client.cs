// Minimal C# (.NET 6+) client for the MailSocket app gateway: a Unity or desktop app can copy this.
//
//   dotnet new console -n AppClient && copy this file over Program.cs
//   set MAILSOCKET_APP=twinarchitect & set MAILSOCKET_TOKEN=<token from the Apps tab> & dotnet run -- "How tall may it be?"
//
// Frames are JSON text: APP_AUTH -> APP_AUTH_OK, APP_REQUEST -> APP_ACK -> APP_RESPONSE or APP_ERROR.
// Unreal Engine: use the WebSockets module (IWebSocket) the same way: connect, send APP_AUTH on connect,
// then APP_REQUEST, and handle the same four frames in OnMessage. Keep the same requestId when you retry.
using System;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

class Program
{
    static async Task<int> Main(string[] args)
    {
        // 8765 is only the preferred port: MailSocket moves to a free one when it is busy. The real port is in <MailSocket home>/data/runtime.json
        // (wsPort) and in the dashboard Settings; set MAILSOCKET_URL to it when it is not 8765.
        string url = Environment.GetEnvironmentVariable("MAILSOCKET_URL") ?? "ws://127.0.0.1:8765";
        string app = Environment.GetEnvironmentVariable("MAILSOCKET_APP");
        string token = Environment.GetEnvironmentVariable("MAILSOCKET_TOKEN");
        string question = args.Length > 0 ? string.Join(" ", args) : "Hello, are you there?";
        if (string.IsNullOrEmpty(app) || string.IsNullOrEmpty(token)) { Console.Error.WriteLine("Set MAILSOCKET_APP and MAILSOCKET_TOKEN."); return 2; }

        string requestId = "req-" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + "-" + Guid.NewGuid().ToString("N").Substring(0, 6);
        using var ws = new ClientWebSocket();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(150));
        try { await ws.ConnectAsync(new Uri(url), cts.Token); }
        catch (Exception e) { Console.Error.WriteLine("cannot connect: " + e.Message); return 2; }

        await Send(ws, new { type = "APP_AUTH", app, token }, cts.Token);
        var buffer = new byte[64 * 1024];
        while (!cts.IsCancellationRequested && ws.State == WebSocketState.Open)
        {
            var sb = new StringBuilder();
            WebSocketReceiveResult r;
            do
            {
                r = await ws.ReceiveAsync(buffer, cts.Token);
                sb.Append(Encoding.UTF8.GetString(buffer, 0, r.Count));
            } while (!r.EndOfMessage);

            using var doc = JsonDocument.Parse(sb.ToString());
            string type = doc.RootElement.GetProperty("type").GetString();
            if (type == "APP_AUTH_OK")
                await Send(ws, new { type = "APP_REQUEST", requestId, requestType = "chat", payload = question }, cts.Token);
            else if (type == "APP_ACK")
                Console.Error.WriteLine("queued, waiting for an AI...");
            else if (type == "APP_RESPONSE")
            {
                var p = doc.RootElement.GetProperty("payload");
                Console.WriteLine(p.ValueKind == JsonValueKind.String ? p.GetString() : p.ToString());
                return 0;
            }
            else if (type == "APP_ERROR")
            {
                Console.Error.WriteLine("error " + doc.RootElement.GetProperty("code").GetString() + ": " + doc.RootElement.GetProperty("message").GetString());
                return 1;
            }
        }
        Console.Error.WriteLine("no answer in time");
        return 1;
    }

    static Task Send(ClientWebSocket ws, object frame, CancellationToken ct) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(frame)), WebSocketMessageType.Text, true, ct);
}
