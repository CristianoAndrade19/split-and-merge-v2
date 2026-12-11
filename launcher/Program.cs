using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Win32;

[assembly: AssemblyTitle("Split & Merge Studio")]
[assembly: AssemblyDescription("Estudio local para corte, fusao Corpo + Face com IA e igualacao perceptual de tom de pele.")]
[assembly: AssemblyCompany("Split & Merge Studio")]
[assembly: AssemblyProduct("Split & Merge Studio")]
[assembly: AssemblyVersion("4.1.0.0")]
[assembly: AssemblyFileVersion("4.1.0.0")]

namespace SplitAndMergeLauncher
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static TcpListener _listener;
        private static volatile bool _running = true;
        private static int _port = 0;
        private static string _baseUrl = "";
        private static string _diagnosticsPath = "";

        private static readonly object _stateLock = new object();
        private static bool _clientEverConnected = false;
        private static DateTime _startUtc = DateTime.UtcNow;
        private static DateTime _lastHeartbeatUtc = DateTime.UtcNow;
        private static DateTime _pendingCloseUtc = DateTime.MinValue;
        private static int _activeSessions = 0;

        private static Process _browserProc = null;
        private static bool _usedDedicatedAppProcess = false;
        private static NotifyIcon _trayIcon = null;

        private static readonly Dictionary<string, ResourceEntry> _routes =
            new Dictionary<string, ResourceEntry>(StringComparer.OrdinalIgnoreCase);

        private sealed class ResourceEntry
        {
            public byte[] Data;
            public string ResourceName;
            public long Length;
            public bool Immutable;
            public string ContentType;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool headlessServer = false;
            int requestedPort = 0;

            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i] ?? "";
                    if (string.Equals(a, "--headless-server", StringComparison.OrdinalIgnoreCase))
                    {
                        headlessServer = true;
                    }
                    else if (a.StartsWith("--port=", StringComparison.OrdinalIgnoreCase))
                    {
                        int parsed;
                        if (int.TryParse(a.Substring(7), out parsed) && parsed > 0 && parsed < 65536)
                        {
                            requestedPort = parsed;
                        }
                    }
                }
            }

            string appDataRoot = headlessServer ? AppDomain.CurrentDomain.BaseDirectory : Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SplitAndMergeStudio"
            );
            try { Directory.CreateDirectory(appDataRoot); } catch { }
            string portFile = Path.Combine(appDataRoot, "running_port.txt");
            _diagnosticsPath = Path.Combine(headlessServer ? AppDomain.CurrentDomain.BaseDirectory : appDataRoot, "startup.log");

            // Single-instance reuse when launched normally without explicit --port or --headless-server
            bool createdNewMutex = true;
            Mutex instanceMutex = null;
            if (!headlessServer && requestedPort == 0)
            {
                try
                {
                    instanceMutex = new Mutex(true, @"Local\SplitAndMergeStudio_ServerMutex_v1", out createdNewMutex);
                }
                catch
                {
                    createdNewMutex = true;
                }

                if (!createdNewMutex)
                {
                    int existingPort = ReadExistingPort(portFile);
                    if (existingPort > 0 && PingExistingServer(existingPort))
                    {
                        LaunchAppWindow("http://127.0.0.1:" + existingPort + "/", appDataRoot);
                        return 0;
                    }
                }
            }

            try
            {
                LoadEmbeddedAssets();
            }
            catch (Exception ex)
            {
                LogStartupFailure("startup", ex);
                if (!headlessServer)
                {
                    MessageBox.Show(
                        "Erro ao carregar recursos internos do executavel:\n" + ex.Message,
                        "Split & Merge Studio",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
                return 1;
            }

            try
            {
                // Keep the origin stable: IndexedDB and the browser cache are scoped to its port.
                int bindPort = requestedPort > 0 ? requestedPort : (headlessServer ? 0 : 8766);
                _listener = new TcpListener(IPAddress.Loopback, bindPort);
                _listener.Start();
                _port = ((IPEndPoint)_listener.LocalEndpoint).Port;
                _baseUrl = "http://127.0.0.1:" + _port + "/";

                if (!headlessServer && requestedPort == 0)
                {
                    try { File.WriteAllText(portFile, _port.ToString(), Encoding.ASCII); } catch { }
                }
            }
            catch (Exception ex)
            {
                LogStartupFailure("startup", ex);
                if (!headlessServer)
                {
                    MessageBox.Show(
                        "Nao foi possivel iniciar o servidor local em 127.0.0.1. A porta padrao 8766 deve estar livre para preservar o historico:\n" + ex.Message,
                        "Split & Merge Studio",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
                return 2;
            }

            Thread serverThread = new Thread(AcceptLoop);
            serverThread.IsBackground = true;
            serverThread.Name = "SplitMergeEmbeddedHttp";
            serverThread.Start();

            if (headlessServer)
            {
                Console.WriteLine("SERVER_READY " + _baseUrl);
                Console.Out.Flush();
                while (_running)
                {
                    Thread.Sleep(200);
                }
                Cleanup(portFile, instanceMutex, createdNewMutex);
                return 0;
            }

            SetupTrayIcon(appDataRoot);
            LaunchAppWindow(_baseUrl, appDataRoot);

            System.Windows.Forms.Timer lifecycleTimer = new System.Windows.Forms.Timer();
            lifecycleTimer.Interval = 500;
            lifecycleTimer.Tick += delegate
            {
                CheckLifecycleAndExitIfClosed();
            };
            lifecycleTimer.Start();

            Application.Run();

            lifecycleTimer.Stop();
            Cleanup(portFile, instanceMutex, createdNewMutex);
            return 0;
        }

        private static void Cleanup(string portFile, Mutex mutex, bool ownsMutex)
        {
            _running = false;
            try { if (_listener != null) _listener.Stop(); } catch { }
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                }
            }
            catch { }

            if (ownsMutex)
            {
                try { if (File.Exists(portFile)) File.Delete(portFile); } catch { }
                try { if (mutex != null) mutex.ReleaseMutex(); } catch { }
            }
            try { if (mutex != null) mutex.Dispose(); } catch { }
        }

        private static int ReadExistingPort(string portFile)
        {
            try
            {
                if (!File.Exists(portFile)) return 0;
                string txt = File.ReadAllText(portFile).Trim();
                int p;
                if (int.TryParse(txt, out p) && p > 0 && p < 65536) return p;
            }
            catch { }
            return 0;
        }

        private static bool PingExistingServer(int port)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/ping");
                req.Timeout = 700;
                req.Method = "GET";
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if (resp.StatusCode != HttpStatusCode.OK) return false;
                    using (StreamReader reader = new StreamReader(resp.GetResponseStream()))
                    {
                        Dictionary<string, object> info = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                        return info.ContainsKey("desktop") && info["desktop"] is bool && (bool)info["desktop"] &&
                            info.ContainsKey("version") && Convert.ToString(info["version"]) == "4.1.0";
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static void LoadEmbeddedAssets()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string manifest = Encoding.UTF8.GetString(ReadResourceBytes(asm, "app.assets.manifest"));
            foreach (string line in manifest.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string[] fields = line.Split('\t');
                long expectedLength;
                if (fields.Length != 4 || !long.TryParse(fields[2], out expectedLength))
                    throw new InvalidDataException("Manifesto de ativos invalido.");
                RegisterAsset(asm, fields[0], fields[1], GetContentType(fields[0]), expectedLength, fields[3]);
            }
            if (!_routes.ContainsKey("/index.html")) throw new FileNotFoundException("index.html ausente do pacote.");
            _routes["/"] = _routes["/index.html"];
        }

        private static string GetContentType(string path)
        {
            switch (Path.GetExtension(path).ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": case ".mjs": return "application/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".webmanifest": return "application/manifest+json; charset=utf-8";
                case ".svg": return "image/svg+xml";
                case ".png": return "image/png";
                case ".jpg": case ".jpeg": return "image/jpeg";
                case ".webp": return "image/webp";
                case ".ico": return "image/x-icon";
                case ".wasm": return "application/wasm";
                case ".txt": return "text/plain; charset=utf-8";
                default: return "application/octet-stream";
            }
        }

        private static void RegisterAsset(Assembly asm, string route, string resName, string mime, long length, string expectedHash)
        {
            using (Stream source = asm.GetManifestResourceStream(resName))
            {
                if (source == null || source.Length != length) throw new InvalidDataException("Recurso ausente ou incompleto: " + route);
                using (SHA256 sha = SHA256.Create())
                {
                    string actual = BitConverter.ToString(sha.ComputeHash(source)).Replace("-", "").ToLowerInvariant();
                    if (!string.Equals(actual, expectedHash, StringComparison.Ordinal))
                        throw new InvalidDataException("Integridade invalida: " + route);
                }
            }
            // Large model/WASM resources are streamed from the executable on demand.
            byte[] bytes = length <= 262144 ? ReadResourceBytes(asm, resName) : null;
            _routes[route] = new ResourceEntry { Data = bytes, ResourceName = resName, Length = length,
                Immutable = route.StartsWith("/assets/vendor/", StringComparison.Ordinal), ContentType = mime };
        }

        private static byte[] ReadResourceBytes(Assembly asm, string resName)
        {
            using (Stream s = asm.GetManifestResourceStream(resName))
            {
                if (s == null)
                {
                    throw new FileNotFoundException("Recurso ausente: " + resName);
                }
                using (MemoryStream ms = new MemoryStream())
                {
                    s.CopyTo(ms);
                    return ms.ToArray();
                }
            }
        }

        private static void AcceptLoop()
        {
            while (_running)
            {
                TcpClient client = null;
                try
                {
                    client = _listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
                catch
                {
                    if (client != null)
                    {
                        try { client.Close(); } catch { }
                    }
                    if (!_running) break;
                }
            }
        }

        private static void HandleClient(object state)
        {
            TcpClient client = (TcpClient)state;
            try
            {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 5000;
                // Client owns the stream; keep it available for a structured error response.
                {
                    NetworkStream stream = client.GetStream();
                    // Read HTTP request header
                    byte[] buf = new byte[8192];
                    int totalRead = 0;
                    while (totalRead < buf.Length)
                    {
                        int n = stream.Read(buf, totalRead, buf.Length - totalRead);
                        if (n <= 0) break;
                        totalRead += n;
                        string partial = Encoding.ASCII.GetString(buf, 0, totalRead);
                        if (partial.IndexOf("\r\n\r\n", StringComparison.Ordinal) >= 0)
                        {
                            break;
                        }
                    }

                    if (totalRead <= 0) return;

                    string headerText = Encoding.UTF8.GetString(buf, 0, totalRead);
                    int lineEnd = headerText.IndexOf("\r\n", StringComparison.Ordinal);
                    string reqLine = lineEnd >= 0 ? headerText.Substring(0, lineEnd) : headerText;
                    string[] parts = reqLine.Split(' ');
                    if (parts.Length < 2) return;
                    int headerEnd = headerText.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                    if (headerEnd < 0) { WriteError(stream, "431 Request Header Fields Too Large", "Cabecalho invalido."); return; }
                    Dictionary<string, string> headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (string line in headerText.Substring(lineEnd + 2, headerEnd - lineEnd - 2).Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        int colon = line.IndexOf(':');
                        if (colon > 0) headers[line.Substring(0, colon).Trim()] = line.Substring(colon + 1).Trim();
                    }
                    string host;
                    Uri authority;
                    if (!headers.TryGetValue("Host", out host) || !Uri.TryCreate("http://" + host, UriKind.Absolute, out authority) ||
                        authority.Port != _port || authority.UserInfo.Length != 0 || authority.AbsolutePath != "/" ||
                        !(authority.Host == "127.0.0.1" || authority.Host == "localhost"))
                    { WriteError(stream, "403 Forbidden", "Host nao autorizado."); return; }

                    string rawTarget = parts[1];
                    if (!rawTarget.StartsWith("/", StringComparison.Ordinal)) { WriteError(stream, "400 Bad Request", "Destino invalido."); return; }
                    int qIdx = rawTarget.IndexOf('?');
                    string path = qIdx >= 0 ? rawTarget.Substring(0, qIdx) : rawTarget;
                    path = Uri.UnescapeDataString(path);
                    if (string.IsNullOrEmpty(path)) path = "/";
                    bool isApi = path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase);
                    if (isApi)
                    {
                        string origin, site;
                        if ((headers.TryGetValue("Origin", out origin) && !string.Equals(origin, authority.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)) ||
                            (headers.TryGetValue("Sec-Fetch-Site", out site) && site == "cross-site"))
                        { WriteError(stream, "403 Forbidden", "Origem nao autorizada."); return; }
                        if (!string.Equals(path, "/api/ping", StringComparison.OrdinalIgnoreCase))
                        {
                            string marker;
                            if (!headers.TryGetValue("X-SplitMerge-Request", out marker) || marker != "1")
                            { WriteError(stream, "403 Forbidden", "Requisicao local obrigatoria."); return; }
                            string expected = (string.Equals(path, "/api/data-folders", StringComparison.OrdinalIgnoreCase) ||
                                string.Equals(path, "/api/pairing-status", StringComparison.OrdinalIgnoreCase) ||
                                string.Equals(path, "/api/diagnostics", StringComparison.OrdinalIgnoreCase)) ? "GET" : "POST";
                            if (!string.Equals(parts[0], expected, StringComparison.Ordinal))
                            { WriteError(stream, "405 Method Not Allowed", "Metodo nao permitido."); return; }
                        }
                    }
                    else if (parts[0] != "GET" && parts[0] != "HEAD")
                    { WriteError(stream, "405 Method Not Allowed", "Metodo nao permitido."); return; }

                    // Lifecycle & control API endpoints
                    if (string.Equals(path, "/api/ping", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":true,\"desktop\":true,\"version\":\"4.1.0\"}"));
                        return;
                    }
                    if (string.Equals(path, "/api/pairing-status", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"requiresPairing\":false,\"paired\":true}"));
                        return;
                    }
                    if (string.Equals(path, "/api/unpair", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                        return;
                    }
                    if (string.Equals(path, "/api/diagnostics", StringComparison.OrdinalIgnoreCase))
                    {
                        long cachedBytes = 0;
                        foreach (ResourceEntry asset in _routes.Values) if (asset.Data != null) cachedBytes += asset.Data.Length;
                        string details = new JavaScriptSerializer().Serialize(new { version = "4.1.0", port = _port,
                            assets = _routes.Count, cachedAssetBytes = cachedBytes, modelDelivery = "streamed", runtime = Environment.Version.ToString() });
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(details));
                        return;
                    }
                    if (string.Equals(path, "/api/open", StringComparison.OrdinalIgnoreCase))
                    {
                        lock (_stateLock)
                        {
                            _clientEverConnected = true;
                            _activeSessions++;
                            _lastHeartbeatUtc = DateTime.UtcNow;
                            _pendingCloseUtc = DateTime.MinValue;
                        }
                        WriteResponse(stream, "204 No Content", "text/plain", new byte[0]);
                        return;
                    }
                    if (string.Equals(path, "/api/heartbeat", StringComparison.OrdinalIgnoreCase))
                    {
                        lock (_stateLock)
                        {
                            _clientEverConnected = true;
                            _lastHeartbeatUtc = DateTime.UtcNow;
                            _pendingCloseUtc = DateTime.MinValue;
                        }
                        WriteResponse(stream, "204 No Content", "text/plain", new byte[0]);
                        return;
                    }
                    if (string.Equals(path, "/api/closed", StringComparison.OrdinalIgnoreCase))
                    {
                        lock (_stateLock)
                        {
                            if (_activeSessions > 0) _activeSessions--;
                            if (_activeSessions <= 0)
                            {
                                _activeSessions = 0;
                                _pendingCloseUtc = DateTime.UtcNow;
                            }
                        }
                        WriteResponse(stream, "204 No Content", "text/plain", new byte[0]);
                        return;
                    }
                    if (string.Equals(path, "/api/shutdown", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"bye\":true}"));
                        _running = false;
                        try { Application.Exit(); } catch { }
                        return;
                    }
                    if (string.Equals(path, "/api/data-folders", StringComparison.OrdinalIgnoreCase))
                    {
                        string dataDir = GetDataRoot();
                        List<string> folders = new List<string>();
                        if (Directory.Exists(dataDir))
                        {
                            string[] subs = Directory.GetDirectories(dataDir);
                            List<KeyValuePair<int, string>> numDirs = new List<KeyValuePair<int, string>>();
                            List<string> otherDirs = new List<string>();
                            foreach (string s in subs)
                            {
                                if ((File.GetAttributes(s) & FileAttributes.ReparsePoint) != 0) continue;
                                string name = Path.GetFileName(s);
                                int n;
                                if (int.TryParse(name, out n))
                                    numDirs.Add(new KeyValuePair<int, string>(n, name));
                                else
                                    otherDirs.Add(name);
                            }
                            numDirs.Sort((a, b) => b.Key.CompareTo(a.Key));
                            foreach (var p in numDirs) folders.Add(p.Value);
                            foreach (var s in otherDirs) folders.Add(s);
                        }
                        string defaultFolder = folders.Count > 0 ? folders[0] : "";
                        byte[] jsonBytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new { folders = folders, defaultFolder = defaultFolder }));
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", jsonBytes);
                        return;
                    }
                    if (string.Equals(path, "/api/save-image", StringComparison.OrdinalIgnoreCase))
                    {
                        int contentLen;
                        string length, contentType;
                        if (!headers.TryGetValue("Content-Type", out contentType) || !contentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
                        { WriteError(stream, "415 Unsupported Media Type", "Use application/json."); return; }
                        if (!headers.TryGetValue("Content-Length", out length) || !int.TryParse(length, out contentLen) || contentLen <= 0 || contentLen > 134217728)
                        { WriteError(stream, "413 Payload Too Large", "Limite de envio: 128 MiB."); return; }
                        int bodyStartInBuf = headerEnd + 4;
                        int alreadyRead = totalRead - bodyStartInBuf;
                        byte[] bodyBytes = new byte[contentLen];
                        if (alreadyRead > 0)
                        {
                            Buffer.BlockCopy(buf, bodyStartInBuf, bodyBytes, 0, Math.Min(alreadyRead, contentLen));
                        }
                        int curBodyRead = Math.Min(alreadyRead, contentLen);
                        while (curBodyRead < contentLen)
                        {
                            int r = stream.Read(bodyBytes, curBodyRead, contentLen - curBodyRead);
                            if (r <= 0) break;
                            curBodyRead += r;
                        }
                        if (curBodyRead != contentLen) { WriteError(stream, "400 Bad Request", "Corpo incompleto."); return; }

                        string bodyStr = Encoding.UTF8.GetString(bodyBytes, 0, curBodyRead);
                        JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 134217728 };
                        Dictionary<string, object> request = json.Deserialize<Dictionary<string, object>>(bodyStr);
                        string folder = ReadString(request, "folder");
                        string filename = ReadString(request, "filename");
                        string dataUrl = ReadString(request, "dataUrl");

                        if (string.IsNullOrEmpty(filename)) filename = "imagem_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + ".png";
                        ValidatePathComponent(filename);
                        if (!filename.EndsWith(".png", StringComparison.OrdinalIgnoreCase)) filename += ".png";
                        ValidatePathComponent(filename);

                        string dataRoot = GetDataRoot();
                        string targetDir = ResolveContainedPath(dataRoot, folder);
                        Directory.CreateDirectory(targetDir);
                        string targetPath = ResolveContainedPath(targetDir, filename);

                        const string pngPrefix = "data:image/png;base64,";
                        if (!dataUrl.StartsWith(pngPrefix, StringComparison.Ordinal)) throw new InvalidDataException("Imagem PNG obrigatoria.");
                        dataUrl = dataUrl.Substring(pngPrefix.Length);
                        byte[] imageBytes = Convert.FromBase64String(dataUrl);
                        byte[] signature = new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 };
                        if (imageBytes.Length < signature.Length) throw new InvalidDataException("PNG invalido.");
                        for (int i = 0; i < signature.Length; i++) if (imageBytes[i] != signature[i]) throw new InvalidDataException("PNG invalido.");
                        File.WriteAllBytes(targetPath, imageBytes);

                        string relPath = string.IsNullOrEmpty(folder) ? ("data/" + filename) : ("data/" + folder + "/" + filename);
                        string resJson = json.Serialize(new { ok = true, path = relPath.Replace("\\", "/"), fullPath = targetPath, bytes = imageBytes.Length });
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(resJson));
                        return;
                    }
                    if (string.Equals(path, "/api/open-data-folder", StringComparison.OrdinalIgnoreCase))
                    {
                        string folder = "";
                        if (qIdx >= 0)
                        {
                            foreach (string field in rawTarget.Substring(qIdx + 1).Split('&'))
                                if (field.StartsWith("folder=", StringComparison.Ordinal)) folder = Uri.UnescapeDataString(field.Substring(7));
                        }
                        string dataRoot = GetDataRoot();
                        string targetDir = ResolveContainedPath(dataRoot, folder);
                        Directory.CreateDirectory(targetDir);
                        try { Process.Start("explorer.exe", "\"" + targetDir + "\""); } catch { }
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                        return;
                    }

                    ResourceEntry entry;
                    if (_routes.TryGetValue(path, out entry))
                    {
                        lock (_stateLock)
                        {
                            _clientEverConnected = true;
                            _lastHeartbeatUtc = DateTime.UtcNow;
                            _pendingCloseUtc = DateTime.MinValue;
                        }
                        WriteAssetResponse(stream, entry, parts[0] == "HEAD");
                    }
                    else
                    {
                        byte[] nf = Encoding.UTF8.GetBytes("404 Not Found: " + path);
                        WriteResponse(stream, "404 Not Found", "text/plain; charset=utf-8", nf);
                    }
                }
            }
            catch (Exception ex)
            {
                try { WriteError(client.GetStream(), "400 Bad Request", ex is IOException ? "Falha de acesso ao arquivo." : "Dados ou caminho invalidos."); } catch { }
            }
            finally
            {
                try { client.Close(); } catch { }
            }
        }

        private static void WriteAssetResponse(NetworkStream stream, ResourceEntry entry, bool headersOnly)
        {
            string header = "HTTP/1.1 200 OK\r\nContent-Type: " + entry.ContentType + "\r\nContent-Length: " + entry.Length +
                "\r\nCache-Control: " + (entry.Immutable ? "public, max-age=31536000, immutable" : "no-cache") +
                "\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
            byte[] bytes = Encoding.ASCII.GetBytes(header);
            stream.Write(bytes, 0, bytes.Length);
            if (!headersOnly)
            {
                if (entry.Data != null) stream.Write(entry.Data, 0, entry.Data.Length);
                else using (Stream source = Assembly.GetExecutingAssembly().GetManifestResourceStream(entry.ResourceName))
                    source.CopyTo(stream, 65536);
            }
            stream.Flush();
        }

        private static void LogStartupFailure(string area, Exception error)
        {
            try { File.AppendAllText(_diagnosticsPath, DateTime.UtcNow.ToString("o") + " " + area + ": " + error + Environment.NewLine); } catch { }
        }

        private static void WriteResponse(NetworkStream stream, string status, string contentType, byte[] body)
        {
            string hdr =
                "HTTP/1.1 " + status + "\r\n" +
                "Content-Type: " + contentType + "\r\n" +
                "Content-Length: " + body.Length + "\r\n" +
                "Cache-Control: no-store, no-cache, must-revalidate\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: close\r\n\r\n";
            byte[] hdrBytes = Encoding.ASCII.GetBytes(hdr);
            stream.Write(hdrBytes, 0, hdrBytes.Length);
            if (body.Length > 0)
            {
                stream.Write(body, 0, body.Length);
            }
            stream.Flush();
        }

        private static void WriteError(NetworkStream stream, string status, string message)
        {
            byte[] discard = new byte[8192];
            int drained = 0;
            while (stream.DataAvailable && drained < 65536)
            {
                int count = stream.Read(discard, 0, discard.Length);
                if (count <= 0) break;
                drained += count;
            }
            string json = new JavaScriptSerializer().Serialize(new { ok = false, error = message });
            WriteResponse(stream, status, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json));
        }

        private static string ReadString(Dictionary<string, object> request, string key)
        {
            object value;
            if (request == null || !request.TryGetValue(key, out value) || value == null) return "";
            string text = value as string;
            if (text == null) throw new InvalidDataException("Campo de texto invalido.");
            return text;
        }

        private static void ValidatePathComponent(string component)
        {
            if (string.IsNullOrEmpty(component) || component == "." || component == ".." ||
                component.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || component.EndsWith(".") || component.EndsWith(" ") ||
                System.Text.RegularExpressions.Regex.IsMatch(component, @"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                throw new InvalidDataException("Nome de arquivo ou pasta invalido.");
        }

        private static string ResolveContainedPath(string root, string relative)
        {
            string basePath = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (Path.IsPathRooted(relative)) throw new InvalidDataException("Caminho absoluto nao permitido.");
            string current = basePath;
            if (File.Exists(current) || Directory.Exists(current))
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("Links de pasta nao permitidos.");
            if (!string.IsNullOrEmpty(relative))
            {
                foreach (string part in relative.Replace('/', '\\').Split('\\'))
                {
                    ValidatePathComponent(part);
                    current = Path.Combine(current, part);
                    if (File.Exists(current) || Directory.Exists(current))
                        if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("Links nao permitidos.");
                }
            }
            string fullPath = Path.GetFullPath(current);
            if (!string.Equals(fullPath, basePath, StringComparison.OrdinalIgnoreCase) &&
                !fullPath.StartsWith(basePath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Caminho fora da pasta permitida.");
            return fullPath;
        }

        private static string GetDataRoot()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string dir1 = Path.Combine(baseDir, "data");
            if (Directory.Exists(dir1)) return ResolveContainedPath(dir1, "");

            try
            {
                Directory.CreateDirectory(dir1);
                return ResolveContainedPath(dir1, "");
            }
            catch
            {
                string fallback = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SplitAndMergeStudio", "data");
                Directory.CreateDirectory(fallback);
                return ResolveContainedPath(fallback, "");
            }
        }

        private static void SetupTrayIcon(string appDataRoot)
        {
            try
            {
                Icon ico = null;
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.favicon.ico"))
                {
                    if (s != null) ico = new Icon(s);
                }

                ContextMenu menu = new ContextMenu();
                menu.MenuItems.Add("Abrir Janela do Split & Merge Studio", delegate
                {
                    LaunchAppWindow(_baseUrl, appDataRoot);
                });
                menu.MenuItems.Add("Copiar Endereco Local (" + _baseUrl + ")", delegate
                {
                    try { Clipboard.SetText(_baseUrl); } catch { }
                });
                menu.MenuItems.Add("-");
                menu.MenuItems.Add("Encerrar Split & Merge Studio", delegate
                {
                    _running = false;
                    Application.Exit();
                });

                _trayIcon = new NotifyIcon();
                _trayIcon.Icon = ico ?? SystemIcons.Application;
                _trayIcon.Text = "Split & Merge Studio (Rodando)";
                _trayIcon.ContextMenu = menu;
                _trayIcon.Visible = true;
                _trayIcon.DoubleClick += delegate
                {
                    LaunchAppWindow(_baseUrl, appDataRoot);
                };
            }
            catch
            {
                // Non-fatal if shell notification area is unavailable
            }
        }

        private static void LaunchAppWindow(string url, string appDataRoot)
        {
            string browserExe = FindChromiumExecutable();
            if (!string.IsNullOrEmpty(browserExe))
            {
                try
                {
                    string profileDir = Path.Combine(appDataRoot, "AppWindowProfile");
                    Directory.CreateDirectory(profileDir);

                    string args =
                        "--app=\"" + url + "\" " +
                        "--user-data-dir=\"" + profileDir + "\" " +
                        "--window-size=1460,920 " +
                        "--no-first-run " +
                        "--no-default-browser-check " +
                        "--disable-extensions " +
                        "--disable-features=Translate,msEdgeWelcomePage,msSidebar";

                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = browserExe;
                    psi.Arguments = args;
                    psi.UseShellExecute = false;

                    Process proc = Process.Start(psi);
                    if (proc != null && _browserProc == null)
                    {
                        _browserProc = proc;
                        _usedDedicatedAppProcess = true;
                    }
                    return;
                }
                catch (Exception ex)
                {
                    // Fall back to default system browser below
                    LogStartupFailure("browser-app-window", ex);
                }
            }

            try
            {
                _usedDedicatedAppProcess = false;
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                LogStartupFailure("browser-default", ex);
                MessageBox.Show(
                    "Servidor ativo em " + url + "\nAbra esse endereco no navegador.\n(" + ex.Message + ")",
                    "Split & Merge Studio",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
            }
        }

        private static string FindChromiumExecutable()
        {
            List<string> candidates = new List<string>();

            // 1. Google Chrome (cleanest zero-chrome --app window)
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe");
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe");
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe");
            AddRegistryAppPath(candidates, "chrome.exe");

            // 2. Microsoft Edge (pre-installed on Windows 10 & Windows 11)
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe");
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe");
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\Edge\Application\msedge.exe");
            AddRegistryAppPath(candidates, "msedge.exe");

            // 3. Brave Browser
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"BraveSoftware\Brave-Browser\Application\brave.exe");
            AddCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"BraveSoftware\Brave-Browser\Application\brave.exe");

            for (int i = 0; i < candidates.Count; i++)
            {
                string path = candidates[i];
                if (!string.IsNullOrEmpty(path) && File.Exists(path))
                {
                    return path;
                }
            }
            return null;
        }

        private static void AddCandidate(List<string> list, string root, string rel)
        {
            if (!string.IsNullOrEmpty(root))
            {
                list.Add(Path.Combine(root, rel));
            }
        }

        private static void AddRegistryAppPath(List<string> list, string exeName)
        {
            string subKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName;
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(subKey))
                {
                    if (k != null)
                    {
                        string val = k.GetValue(null) as string;
                        if (!string.IsNullOrEmpty(val)) list.Add(val.Trim('"'));
                    }
                }
            }
            catch { }

            try
            {
                using (RegistryKey k = Registry.LocalMachine.OpenSubKey(subKey))
                {
                    if (k != null)
                    {
                        string val = k.GetValue(null) as string;
                        if (!string.IsNullOrEmpty(val)) list.Add(val.Trim('"'));
                    }
                }
            }
            catch { }
        }

        private static void CheckLifecycleAndExitIfClosed()
        {
            if (!_running)
            {
                Application.Exit();
                return;
            }

            DateTime now = DateTime.UtcNow;

            // Fast check 1: dedicated --app Chromium process exited after running
            if (_usedDedicatedAppProcess && _browserProc != null)
            {
                try
                {
                    if (_browserProc.HasExited && (now - _startUtc).TotalSeconds > 2.5)
                    {
                        bool anyActive;
                        lock (_stateLock)
                        {
                            anyActive = _activeSessions > 0 && (now - _lastHeartbeatUtc).TotalSeconds < 3.5;
                        }
                        if (!anyActive)
                        {
                            _running = false;
                            Application.Exit();
                            return;
                        }
                    }
                }
                catch { }
            }

            // Fast check 2: pagehide beacon notified us that all windows closed (with 1.6s grace for F5 refresh)
            lock (_stateLock)
            {
                if (_clientEverConnected && _pendingCloseUtc != DateTime.MinValue)
                {
                    if ((now - _pendingCloseUtc).TotalMilliseconds > 1600)
                    {
                        _running = false;
                        Application.Exit();
                        return;
                    }
                }

                // Fallback check 3: if startup failed and no browser ever connected after 45s
                if (!_clientEverConnected && (now - _startUtc).TotalSeconds > 45)
                {
                    _running = false;
                    Application.Exit();
                    return;
                }
            }
        }
    }
}

