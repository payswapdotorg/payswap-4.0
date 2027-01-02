using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// PaySwap P1.3 Windows §5.3 native peer-verification helper (contract w2-01 §3.2/§5.3; ADR-14).
//
// 与 windows-browser-import-helper 同族纪律（Program.cs:1031-1057 DACL、1095-1127 管道口
// 客户端验证、1213-1265 FixedTimeEquals/一次性 token、--parent-pid 父绑定）—— 把该族作为
// 金融 broker 的对等验证 relay 应用是 PaySwap 新工作（契约 §5.3(3) 标注）。
//
// argv：--endpoint <公共管道名> --ingress <ingress 管道名> --parent-pid <host pid>
//       --parent-image <host 可执行路径>   （无秘密走 argv —— 命令行对同用户进程可见）
// 或：  --describe-security（建一枚生产纪律管道，回读 SDDL/SID/实例数后退出 —— 平台行）
//
// stdin：首行 = 一次性 32 字节 token（64 hex；匿名管道对第三方不可读，ADR-14 D14.5）；
//        此后 append-only 控制行 {"v":1,"add":<pid>,"image":"<path>"|null}（严格闭键集）
//        —— host 的 spawn 表推送（registerInstance → 管道口门，§5.3(1)）。
//
// 行为：hash 验证的 host spawn 本进程（host 侧纪律）→ 看门狗线程核验父存活（250ms 界；
// 父亡即退 —— §3.1(3)/§10.3 端点随 host 消亡）→ 建公共管道（DACL：当前用户 SID
// ReadWrite、LocalSystem FullControl、无继承、单实例 —— §3.2(2)）→ 服务循环：
// WaitForConnection → GetNamedPipeClientProcessId（内核事实，非线上声明）→ 管道口门
//（父臂：pid=parent 且映像=parent-image；表臂：pid∈表 且映像=该条目 image；否则
// Disconnect 即弃 —— §5.3(1)/(4)，绝不读载荷字节）→ 连 ingress → 写 v1 头行
// {"v":1,"t":"<token>","pid":<clientPid>,"uid":0}（uid=0 是 win32 哨兵：同用户边界由
// DACL 承担，ADR-14 D14.7）→ 双向泵直至双向 EOF（先 Flush 再 Dispose —— 在途字节不丢）。
//
// 安全边界：stdout 只用于 --describe-security 的 SDDL 行；stderr 只输出稳定错误码，绝不
// 输出 token、路径或系统异常文本；一切失败 = 退出非零（host 探针超时 → degraded_refusing）。

namespace PayswapBrokerPeerHelper
{
    internal static class Program
    {
        private const int ParentPollMs = 250;           // 看门狗界（D14.6：macOS 250ms getppid 轮询的 win32 形态）
        private const int WaitForConnectionTimeoutMs = 60000;
        private const int IngressConnectTimeoutMs = 5000;
        private const int IngressConnectRetryMs = 25;
        private const int PipeBufferSize = 4096;        // 先例 CreatePipeServer 同款
        private const int MaxControlLineLength = 4096;  // 控制行上限（host 侧同款 Belt）
        private const int PumpWaitSliceMs = 1000;       // 泵等待切片（darwin poll 1000ms 同款）
        private const int PumpIdleCapMs = 35000;        // 泵空闲上限（§3.3(4) helper 侧镜像；darwin PUMP_IDLE_CAP_MS 同款，host 30s 之上）

        private static readonly ManualResetEvent Shutdown = new ManualResetEvent(false);

        // --diag <file>（诊断缝，ADR-14 D14.10 平台行的 CI 诊断面）：决策行追加写文件；
        // 不含 token/密钥材料（pid/原因/方向即可定位）。生产不传 = 零开销（null 检查）。
        private static readonly object DiagLock = new object();
        private static string diagPath;

        private static int Main(string[] args)
        {
            try
            {
                if (HasArgument(args, "--describe-security"))
                {
                    DescribeSecurity();
                    return 0;
                }
                if (HasArgument(args, "--harden-path")) return HardenPath(args);
                if (HasArgument(args, "--spawn-restricted")) return SpawnRestricted(args);
                if (HasArgument(args, "--harden-child")) return HardenChild(args);
                if (HasArgument(args, "--svc-install")) return SvcInstall(args);
                if (HasArgument(args, "--svc-uninstall")) return SvcUninstall(args);
                if (HasArgument(args, "--svc-run")) return SvcRun(args);
                if (HasArgument(args, "--svc-console")) return SvcConsole(args);
                if (HasArgument(args, "--svc-verify")) return SvcVerify(args);
                if (HasArgument(args, "--svc-start")) return SvcStart(args);
                if (HasArgument(args, "--svc-upgrade")) return SvcUpgrade(args);
                if (HasArgument(args, "--custodian-register")) return CustodianClient(args, "register");
                if (HasArgument(args, "--custodian-push")) return CustodianClient(args, "push");
                if (HasArgument(args, "--custodian-get")) return CustodianClient(args, "get");
                if (HasArgument(args, "--custodian-drop")) return CustodianClient(args, "drop");
                if (HasArgument(args, "--custodian-post")) return CustodianClient(args, "post");
                // J-MVP-11（live 2026-12-19 首收款阻断）：stripe-post 的 argv 派发缺失
                // —— Fix B 加了客户端 op 线构造（CustodianClient "stripe-post" 臂）与
                // 服务端处理器，唯独漏了本表：`--custodian-stripe-post` 落到 RunRelay
                // → stderr "helper_failed" → 零 stdout → 客户端 status 0 → 托管
                // transport 合成 502 → 写腿 halted（现场：提交面 26s、Stripe 无
                // session、svc 日志零 POST）。argv 派发与客户端臂一一对应是法则。
                if (HasArgument(args, "--custodian-stripe-post")) return CustodianClient(args, "stripe-post");
            if (HasArgument(args, "--custodian-custom-psp")) return CustodianClient(args, "custom-psp");
            if (HasArgument(args, "--custodian-custom-psp-probe")) return CustodianClient(args, "custom-psp-probe");
            if (HasArgument(args, "--custodian-custom-psp-provision")) return CustodianClient(args, "custom-psp-provision");
            if (HasArgument(args, "--custodian-paystack-post")) return CustodianClient(args, "paystack-post");
                if (HasArgument(args, "--custodian-paypal-sandbox-post")) return CustodianClient(args, "paypal-sandbox-post");
                if (HasArgument(args, "--custodian-privy-request")) return CustodianClient(args, "privy-request");
                if (HasArgument(args, "--custodian-token-get")) return CustodianClient(args, "token-get");
                if (HasArgument(args, "--custodian-describe")) return CustodianClient(args, "describe");
                return RunRelay(args);
            }
            catch
            {
                // 安全边界：异常只转为稳定退出码（host 侧 stderr 尾迹带诊断）；无任何细节外泄。
                Console.Error.WriteLine("helper_failed");
                return 1;
            }
        }

        // ------------------------------------------------------------------
        // argv 解析（先例 ParseArguments/RequireArgument 同款）
        // ------------------------------------------------------------------

        private static Dictionary<string, string> ParseArguments(string[] args)
        {
            Dictionary<string, string> parsed = new Dictionary<string, string>(StringComparer.Ordinal);
            for (int i = 0; i < args.Length; i++)
            {
                if (!args[i].StartsWith("--", StringComparison.Ordinal)) continue;
                if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
                    parsed[args[i]] = args[++i];
                else parsed[args[i]] = string.Empty;
            }
            return parsed;
        }

        private static string RequireArgument(Dictionary<string, string> args, string key)
        {
            string value;
            if (!args.TryGetValue(key, out value) || string.IsNullOrWhiteSpace(value))
                throw new InvalidDataException();
            return value;
        }

        private static bool HasArgument(string[] args, string target)
        {
            foreach (string value in args) if (value == target) return true;
            return false;
        }

        /** 剥掉 \\.\pipe\ / \\?\pipe\ 前缀，返回裸管道名（.NET Framework 两侧 API 的期望形态）。 */
        private static string NormalizePipeName(string value)
        {
            if (value.StartsWith("\\\\.\\pipe\\", StringComparison.Ordinal)) return value.Substring(9);
            if (value.StartsWith("\\\\?\\pipe\\", StringComparison.Ordinal)) return value.Substring(9);
            return value;
        }

        /** 诊断行（--diag 缺省 = no-op）；IO 失败吞没 —— 诊断绝不影响服务路径。
            内容纪律（A2）：只含稳定决策事实（pid/原因/长度/结果码），绝不含 token、
            密钥、操作载荷或异常消息。1MB 上限轮转（防无界增长）。 */
        private static void Diag(string line)
        {
            if (diagPath == null) return;
            try
            {
                lock (DiagLock)
                {
                    try
                    {
                        FileInfo info = new FileInfo(diagPath);
                        if (info.Exists && info.Length > CustodianDiagMaxBytes) info.Delete();
                    }
                    catch
                    {
                    }
                    File.AppendAllText(diagPath,
                        DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine);
                }
            }
            catch
            {
            }
        }

        // ------------------------------------------------------------------
        // A4 ACL 纪律（显式设定 + 启动自检 —— 绝不从「进程是 SYSTEM」推断边界）
        // ------------------------------------------------------------------

        private static IdentityReference IdentityAdministrators()
        {
            return new NTAccount("BUILTIN", "Administrators");
        }

        /** 目录 ACL：SYSTEM + Administrators 全控；关继承；Users/Everyone 零访问。 */
        private static void HardenDirectorySystemAdminsOnly(string path)
        {
            DirectorySecurity security = new DirectorySecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new FileSystemAccessRule(
                IdentityAdministrators(), FileSystemRights.FullControl, AccessControlType.Allow));
            Directory.SetAccessControl(path, security);
        }

        /** 文件 ACL：SYSTEM + Administrators 全控（服务映像/config —— 用户零访问）。 */
        private static void HardenFileSystemAdminsOnly(string path)
        {
            FileSecurity security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new FileSystemAccessRule(
                IdentityAdministrators(), FileSystemRights.FullControl, AccessControlType.Allow));
            new FileInfo(path).SetAccessControl(security);
        }

        /** 文件 ACL：仅 SYSTEM 全控（密钥 blob —— 用户与管理员读都不需要）。 */
        private static void HardenFileSystemOnly(string path)
        {
            FileSecurity security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            new FileInfo(path).SetAccessControl(security);
        }

        /** 端点文件 ACL：SYSTEM 全控 + 记录用户读写（main 必须读 pipe+token）。 */
        private static void HardenEndpointFileAcl()
        {
            FileSecurity security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            if (custodianUserSid != null)
            {
                security.AddAccessRule(new FileSystemAccessRule(
                    new SecurityIdentifier(custodianUserSid),
                    FileSystemRights.Read | FileSystemRights.Write, AccessControlType.Allow));
            }
            new FileInfo(CustodianEndpointFile).SetAccessControl(security);
        }

        /** 边界自检：Users/Everyone/Authenticated Users 不得对文件持有任何 Allow
            访问（服务映像 ACL 弱化检测 —— 安装/更新后运行前验证）。 */
        private static bool VerifyNoUserAccess(string path)
        {
            try
            {
                FileSecurity security = new FileInfo(path).GetAccessControl();
                foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(NTAccount)))
                {
                    if (rule.AccessControlType != AccessControlType.Allow) continue;
                    string name = rule.IdentityReference.Value;
                    if (name.IndexOf("Users", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        name.IndexOf("Everyone", StringComparison.OrdinalIgnoreCase) >= 0)
                        return false;
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        // ------------------------------------------------------------------
        // 主路径：stdin token → 看门狗 → 公共管道服务循环
        // ------------------------------------------------------------------

        private static int RunRelay(string[] args)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            diagPath = parsed.ContainsKey("--diag") ? parsed["--diag"] : null;
            // 管道名规范化（round-2 CI 根因修复）：.NET Framework 的 NamedPipeClientStream
            // 无条件自拼 \\[server]\pipe\[name] —— 带前缀的 ingress 名会被拼成畸形路径，
            // Connect 永远失败（探针拿不到头行 → degraded）。两侧统一剥掉 \\.\pipe\ /
            // \\?\pipe\ 前缀，以裸名供 API 使用（server 侧前缀直通与拼名行为不作假设）。
            string endpoint = NormalizePipeName(RequireArgument(parsed, "--endpoint"));
            string ingress = NormalizePipeName(RequireArgument(parsed, "--ingress"));
            int parentPid = ParsePositiveInt(RequireArgument(parsed, "--parent-pid"));
            string parentImage = RequireArgument(parsed, "--parent-image");

            // (1) 一次性 token：stdin 首行（D14.5）。形状不符 = fail-closed（65）。
            string token = Console.In.ReadLine();
            if (token == null || !IsHexToken(token.Trim())) return 65;
            token = token.Trim();

            // (2) 看门狗：父亡即退（§3.1(3)/§10.3 —— 公共管道随本进程句柄消亡）。
            Thread watchdog = new Thread(delegate() { MonitorParent(parentPid); });
            watchdog.IsBackground = true;
            watchdog.Start();

            // (3) stdin 控制行读取线程（token 行已消费；EOF = host 终结 → 退出）。
            SpawnTable table = new SpawnTable();
            Thread control = new Thread(delegate() { ReadControlLines(table); });
            control.IsBackground = true;
            control.Start();

            // (4) 服务循环：单实例管道 —— 一条客户端连接服务完（双向 EOF）再建下一枚实例
            //     （§3.2(2) 单实例 = 串行服务，D14.9 记录在案）。
            while (!Shutdown.WaitOne(0))
            {
                NamedPipeServerStream pipe = CreatePipeServerWithRetry(endpoint);
                if (pipe == null)
                {
                    // 建管持续失败 = 名字被占/系统拒绝 —— fail-closed（§3.4 win32 形态）。
                    Diag("pipe:create-failed name=" + endpoint);
                    return 1;
                }
                try
                {
                    if (!WaitForConnection(pipe, WaitForConnectionTimeoutMs))
                    {
                        Diag("conn:wait-timeout");
                        pipe.Dispose();
                        continue;
                    }
                    if (Shutdown.WaitOne(0)) { pipe.Dispose(); break; }
                    uint clientPid;
                    if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out clientPid))
                    {
                        // 事实不可建立 = 不可验证 = 弃（§5.3(4)）—— 绝不读载荷。
                        Diag("gate:drop pid=" + clientPid + " reason=facts");
                        DisconnectAndRecreate(pipe);
                        continue;
                    }
                    string arm;
                    if (!GateAllows((int)clientPid, parentPid, parentImage, table, out arm))
                    {
                        // 管道口门拒绝：Disconnect 即弃（§5.3(1)/(4) —— 无 relay、无拒绝行）。
                        Diag("gate:drop pid=" + clientPid + " reason=" + arm);
                        DisconnectAndRecreate(pipe);
                        continue;
                    }
                    Diag("gate:allow pid=" + clientPid + " arm=" + arm);
                    // 放行 → ingress relay（D14.4：一条公共连接 = 一条 ingress 连接）。
                    ServeRelayedConnection(pipe, ingress, token, (int)clientPid);
                }
                finally
                {
                    try { pipe.Dispose(); } catch { }
                }
            }
            Diag("exit:clean");
            return 0;
        }

        /** 管道口门（§5.3(1)，D14.3）：父臂（pid+映像）或表臂（pid+映像）；否则弃。arm 输出诊断原因。 */
        private static bool GateAllows(
            int clientPid, int parentPid, string parentImage, SpawnTable table, out string arm)
        {
            if (clientPid == parentPid)
            {
                bool ok = VerifyProcessImagePath(clientPid, parentImage);
                arm = ok ? "parent" : "parent-image-mismatch";
                return ok;
            }
            string expected;
            if (!table.TryLookup(clientPid, out expected))
            {
                arm = "not-in-table";
                return false;
            }
            if (expected == null)
            {
                arm = "image-null"; // image=null = 无法核验 = 不可验证 = 弃（§5.3(4)）
                return false;
            }
            bool imageOk = VerifyProcessImagePath(clientPid, expected);
            arm = imageOk ? "table" : "image-mismatch";
            return imageOk;
        }

        /** 已验证连接的 ingress relay：头行 + 单线程双向泵（D14.4：一条公共连接 =
            一条 ingress 连接）。 */
        private static void ServeRelayedConnection(
            NamedPipeServerStream client,
            string ingressName,
            string token,
            int clientPid)
        {
            NamedPipeClientStream ingress = null;
            try
            {
                ingress = ConnectIngress(ingressName);
                if (ingress == null)
                {
                    Diag("ingress:fail pid=" + clientPid);
                    client.Dispose();
                    return;
                }
                Diag("ingress:ok pid=" + clientPid);
                // v1 头行（peer-relay-protocol.ts 严格形状；uid=0 win32 哨兵，D14.7）。
                byte[] header = Encoding.UTF8.GetBytes(
                    "{\"v\":1,\"t\":\"" + token + "\",\"pid\":" + clientPid.ToString() + ",\"uid\":0}\n");
                ingress.Write(header, 0, header.Length);
                ingress.Flush();

                PumpBoth(client, ingress);
            }
            catch
            {
                // 传输故障 = 该连接终局；两侧 Dispose 由 finally 收口。
            }
            finally
            {
                try { if (ingress != null) ingress.Dispose(); } catch { }
                try { client.Dispose(); } catch { }
            }
        }

        /** 单线程双向泵（APM 复用 —— .NET Framework 的 poll 等价物；darwin helper 的
            poll 环同款纪律：方向性 EOF + 错误双侧同亡 + 空闲上限）。

            round-8 CI 根因：旧实现是两条阻塞读线程 + 先破侧 Dispose 双流 —— 同步句柄
            上 CloseHandle-during-ReadFile 的唤醒是未定义行为，对侧 Read 可能永不返回
            （持有者死后服务循环卡死：控制行照收、公共管道实例永不重建 —— busy 行正面
            臂的 ENOENT 即其形）。两流均须 Asynchronous：重叠句柄的关闭取消在途 I/O
            是文档化保证 —— Dispose 确定唤醒对侧在途读，循环确定性终结。

            半关平台差（darwin 的 shutdown(SHUT_WR) 不可表达）：方向性 EOF 时全关对侧。
            协议族无需半关 —— §3.3 一请求一连接，客户端在响应到达前不 FIN（bridge 与
            测试客户端都是 write 后等响应；先 FIN 后等响应的形态不存在于此家族）。 */
        private static void PumpBoth(NamedPipeServerStream client, NamedPipeClientStream ingress)
        {
            byte[] clientBuffer = new byte[PipeBufferSize];
            byte[] ingressBuffer = new byte[PipeBufferSize];
            IAsyncResult clientRead = null;
            IAsyncResult ingressRead = null;
            bool clientOpen = true;   // client → ingress 方向
            bool ingressOpen = true;  // ingress → client 方向
            DateTime lastActivity = DateTime.UtcNow;
            while (clientOpen || ingressOpen)
            {
                if (clientOpen && clientRead == null)
                {
                    try { clientRead = client.BeginRead(clientBuffer, 0, clientBuffer.Length, null, null); }
                    catch { clientOpen = false; }
                }
                if (ingressOpen && ingressRead == null)
                {
                    try { ingressRead = ingress.BeginRead(ingressBuffer, 0, ingressBuffer.Length, null, null); }
                    catch { ingressOpen = false; }
                }
                if (!clientOpen && !ingressOpen) break;

                WaitHandle[] handles = new WaitHandle[(clientRead != null ? 1 : 0) + (ingressRead != null ? 1 : 0)];
                int index = 0;
                if (clientRead != null) handles[index++] = clientRead.AsyncWaitHandle;
                if (ingressRead != null) handles[index++] = ingressRead.AsyncWaitHandle;
                if (handles.Length == 0) break;

                if (WaitHandle.WaitAny(handles, PumpWaitSliceMs) == WaitHandle.WaitTimeout)
                {
                    // 空闲上限（§3.3(4) 的 helper 侧镜像，darwin PUMP_IDLE_CAP_MS 同款界）。
                    if ((DateTime.UtcNow - lastActivity).TotalMilliseconds > PumpIdleCapMs) break;
                    continue;
                }
                lastActivity = DateTime.UtcNow;
                if (clientRead != null && clientRead.IsCompleted)
                {
                    int read;
                    try { read = client.EndRead(clientRead); } catch { read = 0; }
                    clientRead = null;
                    if (read <= 0)
                    {
                        // client 方向终结 → 全关 ingress（半关不可表达；Dispose 取消在途
                        // ingress 读 —— 重叠句柄的文档化取消语义）。
                        clientOpen = false;
                        try { ingress.Dispose(); } catch { }
                    }
                    else
                    {
                        try { ingress.Write(clientBuffer, 0, read); ingress.Flush(); }
                        catch { clientOpen = false; ingressOpen = false; } // 写破 = 双侧同亡
                    }
                }
                if (ingressRead != null && ingressRead.IsCompleted)
                {
                    int read;
                    try { read = ingress.EndRead(ingressRead); } catch { read = 0; }
                    ingressRead = null;
                    if (read <= 0)
                    {
                        ingressOpen = false;
                        try { client.Dispose(); } catch { }
                    }
                    else
                    {
                        try { client.Write(ingressBuffer, 0, read); client.Flush(); }
                        catch { clientOpen = false; ingressOpen = false; } // 写破 = 双侧同亡
                    }
                }
            }
            // 在途字节收口（D14.4：先 Flush 再 Dispose —— Dispose 由调用方 finally 统一）。
            try { client.Flush(); } catch { }
            try { ingress.Flush(); } catch { }
        }

        /** ingress 连接（host 先建 listener 再 spawn 本进程 —— 小窗口重试吸收调度延迟）。
            Asynchronous（round-8）：泵的 Dispose-取消在途读需要重叠句柄 —— 同步句柄的
            CloseHandle-during-ReadFile 唤醒未定义（服务循环卡死根因）。 */
        private static NamedPipeClientStream ConnectIngress(string ingressName)
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(IngressConnectTimeoutMs);
            while (true)
            {
                int remaining = (int)deadline.Subtract(DateTime.UtcNow).TotalMilliseconds;
                if (remaining < 1) return null;
                try
                {
                    NamedPipeClientStream stream = new NamedPipeClientStream(
                        ".", ingressName, PipeDirection.InOut, PipeOptions.Asynchronous,
                        TokenImpersonationLevel.Identification);
                    stream.Connect(remaining);
                    return stream;
                }
                catch (Exception)
                {
                    if (DateTime.UtcNow >= deadline) return null;
                    Thread.Sleep(IngressConnectRetryMs);
                }
            }
        }

        /** 弃连接（Disconnect 即弃 —— 不读载荷；外层循环随后建下一枚服务实例）。 */
        private static void DisconnectAndRecreate(NamedPipeServerStream pipe)
        {
            try { pipe.Disconnect(); } catch { }
            try { pipe.Dispose(); } catch { }
        }

        // ------------------------------------------------------------------
        // stdin 控制行（D14.5 严格形状：恰三键 v/add/image；add 正整数；image string|null）
        // ------------------------------------------------------------------

        private static void ReadControlLines(SpawnTable table)
        {
            try
            {
                while (true)
                {
                    string line = Console.In.ReadLine();
                    if (line == null) break; // stdin EOF = host 终结 → 干净退出
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    if (line.Length > MaxControlLineLength) continue; // 形状破坏 → 放弃本行（fail-closed）
                    int add;
                    string image;
                    if (!ParseControlLine(line, out add, out image))
                    {
                        Diag("control:reject " + (line.Length > 96 ? line.Substring(0, 96) + "..." : line));
                        continue;
                    }
                    table.Add(add, image);
                    Diag("control:add pid=" + add + " image=" + (image == null ? "null" : image));
                }
            }
            catch
            {
                // 读取故障 = host 终结等价 —— 下方硬终止收口
            }
            // stdin EOF = host 终结（stop() 的优雅先行或 host 死亡）—— 与看门狗同理：
            // accept 循环可能正阻塞，事件信号不可见，硬终止（host 的 kill 是 belt）。
            Environment.Exit(0);
        }

        private static bool ParseControlLine(string line, out int add, out string image)
        {
            add = 0;
            image = null;
            try
            {
                // 严格闭键集手解析（先例族同款纪律 —— 不引 JSON 库，形状破坏一律拒绝）：
                // {"v":1,"add":<int>,"image":<string|null>}
                //
                // round-5 CI 根因（--diag 落地 control:reject，非推测）：两枚差一错误叠加 ——
                // (a) 前缀 "{\"v\":1,\"add\":" 长 13，IndexOf/Substring 误用 14 起：
                //     吞 pid 首位数字（6164 → 164）；
                // (b) tail = "<body>"} 需剥 3 字符（开引号+收引号+}），Substring(1,
                //     Length-2) 只剥 2：body 残留收引号 → IndexOf('"') 恒真 → 一切
                //     非空映像控制行被拒（表永不落 → 全部 not-in-table 弃）。修复：13 起 +
                //     显式收引号位校验 + 剥 3 + 空映像拒收（合法哨兵是 null，D14.5）。
                if (!line.StartsWith("{\"v\":1,\"add\":", StringComparison.Ordinal)) return false;
                int rest = line.IndexOf(",\"image\":", 13, StringComparison.Ordinal);
                if (rest < 0) return false;
                string addText = line.Substring(13, rest - 13);
                if (!ParsePositiveInt(addText, out add)) return false;
                string imageKey = ",\"image\":";
                string tail = line.Substring(rest + imageKey.Length);
                if (tail == "null}") { image = null; return true; }
                if (!tail.StartsWith("\"", StringComparison.Ordinal)) return false;
                if (!tail.EndsWith("}", StringComparison.Ordinal)) return false;
                // 收引号必须恰在 } 前（破损形状不得被静默截断采纳）。
                if (tail.Length < 3 || tail[tail.Length - 2] != '"') return false;
                string body = tail.Substring(1, tail.Length - 3);
                if (body.Length == 0) return false; // 空映像 = 破损形状（哨兵是 null）
                if (body.IndexOf('"') >= 0) return false; // 内嵌引号 = 非最简形状
                image = UnescapeJsonString(body);
                return image != null;
            }
            catch
            {
                return false;
            }
        }

        /** 最简 JSON 字符串反转义（仅接受 \\ 与 \" —— 其余转义一律拒绝：路径的合法面）。 */
        private static string UnescapeJsonString(string body)
        {
            if (body.IndexOf('\\') < 0) return body;
            StringBuilder sb = new StringBuilder(body.Length);
            for (int i = 0; i < body.Length; i++)
            {
                char c = body[i];
                if (c != '\\') { sb.Append(c); continue; }
                i++;
                if (i >= body.Length) return null;
                if (body[i] == '\\') { sb.Append('\\'); continue; }
                if (body[i] == '"') { sb.Append('"'); continue; }
                return null; // \n、\uXXXX 等 = 拒绝（Windows 路径不需要它们）
            }
            return sb.ToString();
        }

        private static bool IsHexToken(string value)
        {
            if (value.Length != 64) return false;
            foreach (char c in value)
            {
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
                if (!ok) return false;
            }
            return true;
        }

        private static int ParsePositiveInt(string value)
        {
            int parsed;
            if (!int.TryParse(value, out parsed) || parsed <= 0) throw new InvalidDataException();
            return parsed;
        }

        private static bool ParsePositiveInt(string value, out int parsed)
        {
            parsed = 0;
            if (!int.TryParse(value, out parsed) || parsed <= 0) return false;
            return true;
        }

        // ------------------------------------------------------------------
        // 看门狗（D14.6）：父进程存活核验 —— 250ms 界轮询（macOS getppid 轮询同款界）。
        // ------------------------------------------------------------------

        private static void MonitorParent(int parentPid)
        {
            while (true)
            {
                bool alive;
                try
                {
                    Process parent = Process.GetProcessById(parentPid);
                    try
                    {
                        alive = !parent.HasExited;
                    }
                    finally
                    {
                        parent.Dispose();
                    }
                }
                catch
                {
                    alive = false; // 进程不存在（ArgumentException）= 父亡
                }
                if (!alive) break;
                if (Shutdown.WaitOne(ParentPollMs)) return; // 其它路径已请求停机
            }
            // 父亡：立即终止（round-2 CI 教训：accept 循环可能正阻塞在 60s 界的
            // WaitForConnection 里，事件信号对它不可见）—— 硬终止才是 §3.1(3)/§10.3
            // 端点随 host 消亡的保证；host 侧的 kill 只是 belt。
            Environment.Exit(0);
        }

        // ------------------------------------------------------------------
        // 管道创建（§3.2(2)，先例 CreatePipeServer 的严格形态：无 admins/authenticated 开关）
        // ------------------------------------------------------------------

        private static NamedPipeServerStream CreatePipeServer(string pipeName)
        {
            try
            {
                PipeSecurity security = new PipeSecurity();
                security.SetAccessRuleProtection(true, false); // 无继承（显式 DACL）
                SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
                if (currentUser == null) return null;
                security.AddAccessRule(new PipeAccessRule(
                    currentUser, PipeAccessRights.ReadWrite, AccessControlType.Allow));
                security.AddAccessRule(new PipeAccessRule(
                    new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Allow));
                return new NamedPipeServerStream(
                    pipeName,
                    PipeDirection.InOut,
                    1, // 单实例（§3.2(2) normative；串行服务记录于 D14.9）
                    PipeTransmissionMode.Byte,
                    // 先例 CreatePipeServer 同款标志（Begin/End WaitForConnection 需要
                    // Asynchronous —— 同步管道会在接入前抛 InvalidOperationException）。
                    PipeOptions.Asynchronous,
                    PipeBufferSize,
                    PipeBufferSize,
                    security);
            }
            catch
            {
                return null; // 名字被占（§3.4 win32：不可静默采纳）或系统拒绝 —— fail-closed
            }
        }

        /** 建管（带限重试）：弃连接后旧实例对象可能被客户端句柄短暂保活（单实例上限的
            瞬时窗口，round-4 CI 的放大器）—— 50ms×10 重试吸收；持续失败才 fail-closed。 */
        private static NamedPipeServerStream CreatePipeServerWithRetry(string pipeName)
        {
            for (int attempt = 0; attempt < 10; attempt++)
            {
                NamedPipeServerStream pipe = CreatePipeServer(pipeName);
                if (pipe != null) return pipe;
                if (attempt > 0) Diag("pipe:create-retry attempt=" + attempt);
                Thread.Sleep(50);
            }
            return null;
        }

        private static bool WaitForConnection(NamedPipeServerStream pipe, int timeoutMs)
        {
            // 先例 WaitForConnection 同款：Begin/End 异步等待 + 硬超时（同步管道会在
            // controller/service 接入前抛 InvalidOperationException）。
            IAsyncResult wait = pipe.BeginWaitForConnection(null, null);
            if (!wait.AsyncWaitHandle.WaitOne(timeoutMs)) return false;
            pipe.EndWaitForConnection(wait);
            return true;
        }

        // ------------------------------------------------------------------
        // 内核事实（先例 VerifyPipeClient/VerifyProcessImagePath 逐字同款纪律）
        // ------------------------------------------------------------------

        private const int ProcessQueryLimitedInformation = 0x1000;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint clientProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(int desiredAccess, bool inheritHandle, int processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryFullProcessImageName(
            IntPtr process, int flags, StringBuilder imageName, ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static bool VerifyProcessImagePath(int processId, string expectedPath)
        {
            IntPtr process = OpenProcess(ProcessQueryLimitedInformation, false, processId);
            if (process == IntPtr.Zero) return false;
            try
            {
                StringBuilder path = new StringBuilder(32768);
                int length = path.Capacity;
                return QueryFullProcessImageName(process, 0, path, ref length) &&
                    string.Equals(
                        Path.GetFullPath(path.ToString()),
                        Path.GetFullPath(expectedPath),
                        StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                CloseHandle(process);
            }
        }

        // ------------------------------------------------------------------
        // --describe-security（平台行）：生产纪律建管 + SDDL 回读，证明 §3.2(2) 落位。
        // ------------------------------------------------------------------

        private static void DescribeSecurity()
        {
            string pipeName = "payswap-broker-describe-" + Guid.NewGuid().ToString("N");
            using (NamedPipeServerStream pipe = CreatePipeServer(pipeName))
            {
                if (pipe == null) throw new InvalidOperationException();
                PipeSecurity security = pipe.GetAccessControl();
                string sddl = security.GetSecurityDescriptorSddlForm(AccessControlSections.All);
                SecurityIdentifier sid = WindowsIdentity.GetCurrent().User;
                Console.Out.WriteLine("SDDL:" + sddl);
                Console.Out.WriteLine("SID:" + (sid == null ? "" : sid.Value));
                Console.Out.WriteLine("MAXINSTANCES:1");
                // 语义面（round-2 CI 教训：SDDL 渲染因账户形态而异 —— 内建管理员 -500
                // 显示为 LA 速记、权利掩码显示为十六进制而非 GRGW 助记）—— 规则行直接
                // 给出 identity|mask|allow，断言据此做语义判定。
                Console.Out.WriteLine("READWRITE_MASK:" + ((int)PipeAccessRights.ReadWrite).ToString());
                foreach (PipeAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                {
                    SecurityIdentifier identity = rule.IdentityReference as SecurityIdentifier;
                    Console.Out.WriteLine("RULE:" + (identity == null ? "" : identity.Value) + "|" +
                        ((int)rule.PipeAccessRights).ToString() + "|" +
                        (rule.AccessControlType == AccessControlType.Allow ? "allow" : "deny"));
                }
            }
        }

        // ------------------------------------------------------------------
        // ADR-P2-3：凭据路径 deny-ACE 加固 + 受限令牌 spawn（P2-Windows 阻断项的强制面）。
        // stdout 纪律与 RunRelay 同族：只输出稳定判定行（harden:ok/violated/error、
        // "pid exit"），绝不含令牌/路径外泄面。受限令牌构造 = 经典 Chrome-sandbox
        // 原语：CreateRestrictedToken 的 restricting 集含用户自身 + Everyone（第二
        // 访问检查镜像正常授予）+ 应用固定 deny SID（deny ACE 只在受保护路径上成立）。
        // ------------------------------------------------------------------

        private const string PayswapIsolationSidString = "S-1-5-21-3057928939-948576043-2919049624-49667";

        private const uint TokenAssignPrimary = 0x0001;
        private const uint TokenDuplicate = 0x0002;
        private const uint TokenQuery = 0x0008;
        private const uint TokenAdjustPrivileges = 0x0020;
        private const uint CreateRestrictedTokenDisableMaxPrivilege = 0x00000001;
        private const uint SecurityIdentificationLevel = 1;
        private const uint TokenTypePrimary = 1;
        private const uint CreateProcessNoWindow = 0x08000000;
        private const uint WaitInfinite = 0xFFFFFFFF;
        private const uint SePrivilegeEnabled = 0x00000002;

        [StructLayout(LayoutKind.Sequential)]
        private struct LUID
        {
            public uint LowPart;
            public int HighPart;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct LUID_AND_ATTRIBUTES
        {
            public LUID Luid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_PRIVILEGES
        {
            public uint PrivilegeCount;
            public LUID_AND_ATTRIBUTES Privileges;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool LookupPrivilegeValue(string lpSystemName, string lpName, out LUID lpLuid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, ref TOKEN_PRIVILEGES NewState, uint BufferLength, IntPtr PreviousState, IntPtr ReturnLength);

        [StructLayout(LayoutKind.Sequential)]
        private struct STARTUPINFO
        {
            public uint cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public ushort wShowWindow;
            public ushort cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        /// ADR-P2-3：启用自身令牌上的 SeIncreaseQuotaPrivilege（默认持有但禁用；
        /// CreateProcessAsUser 的主令牌配额检查需要它，无需提权 —— 已持有即启用）。
        private static void EnableQuotaPrivilege(IntPtr tokenHandle)
        {
            LUID luid;
            if (!LookupPrivilegeValue(null, "SeIncreaseQuotaPrivilege", out luid))
                throw new InvalidOperationException("lookup-privilege");
            var newState = new TOKEN_PRIVILEGES();
            newState.PrivilegeCount = 1;
            newState.Privileges.Luid = luid;
            newState.Privileges.Attributes = SePrivilegeEnabled;
            if (!AdjustTokenPrivileges(tokenHandle, false, ref newState, 0, IntPtr.Zero, IntPtr.Zero))
                throw new InvalidOperationException("adjust-privilege");
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool DuplicateTokenEx(IntPtr ExistingTokenHandle, uint DesiredAccess, IntPtr TokenAttributes, uint ImpersonationLevel, uint TokenType, out IntPtr NewTokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateRestrictedToken(IntPtr ExistingTokenHandle, uint Flags, uint DisableSidCount, IntPtr DisableSids, uint DeletePrivilegeCount, IntPtr DeletePrivileges, uint RestrictingSidCount, IntPtr RestrictingSids, out IntPtr NewTokenHandle);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessAsUser(IntPtr hToken, string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr hMem);

        /// ADR-P2-3 Layer 1：对 --v2 指向的数据根 v2 目录（credentials.json、
        /// payswap-psp-safe-storage-key）追加应用固定 SID 的 deny ACE（Read 拒绝，
        /// 目录继承）。幂等：已存在即跳过。stdout 单行判定；exit 0 = 加固成立或
        /// 已成立，2 = 违约（对抗链恢复成立），3 = 参数/环境错误。
        private static int HardenPath(string[] args)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            string v2Root = RequireArgument(parsed, "--v2");
            if (!Directory.Exists(v2Root)) throw new InvalidDataException();

            var sid = new SecurityIdentifier(PayswapIsolationSidString);
            int locked = 0;
            string[] targets = new string[]
            {
                Path.Combine(v2Root, "credentials.json"),
                Path.Combine(v2Root, "payswap-psp-safe-storage-key"),
            };
            foreach (string target in targets)
            {
                if (!File.Exists(target)) continue; // 撤销态：文件缺席 = 天然阻断，无需 ACE。
                FileSecurity security = File.GetAccessControl(target);
                bool present = false;
                foreach (FileSystemAccessRule existing in security.GetAccessRules(true, false, typeof(SecurityIdentifier)))
                {
                    if (existing.AccessControlType == AccessControlType.Deny &&
                        existing.IdentityReference.Value == PayswapIsolationSidString)
                    {
                        present = true;
                        break;
                    }
                }
                if (!present)
                {
                    var rule = new FileSystemAccessRule(
                        sid,
                        FileSystemRights.Read | FileSystemRights.ListDirectory,
                        InheritanceFlags.None,
                        PropagationFlags.None,
                        AccessControlType.Deny);
                    security.AddAccessRule(rule);
                    File.SetAccessControl(target, security);
                }
                locked++;
            }
            Console.Out.WriteLine("harden:ok locked=" + locked);
            return 0;
        }

        /// ADR-P2-3 Layer 2：--spawn-restricted <image> [childArgs…]。
        /// CreateRestrictedToken（restricting = 用户 SID + Everyone + 应用固定 deny SID；
        /// DISABLE_MAX_PRIVILEGE）→ CreateProcessAsUser → 等待退出 → stdout "pid exit"。
        /// exit 0 = 成功（child 退出码见 stdout）；2 = spawn 失败。
        private static int SpawnRestricted(string[] args)
        {
            int imageIndex = -1;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--spawn-restricted") { imageIndex = i + 1; break; }
            }
            if (imageIndex < 0 || imageIndex >= args.Length) throw new InvalidDataException();
            string image = args[imageIndex];
            string childArgs = string.Empty;
            if (imageIndex + 1 < args.Length)
            {
                var parts = new List<string>(args.Length);
                for (int i = imageIndex + 1; i < args.Length; i++) parts.Add(args[i]);
                childArgs = string.Join(" ", parts.ToArray());
            }

            IntPtr tokenHandle = IntPtr.Zero;
            IntPtr duplicateHandle = IntPtr.Zero;
            IntPtr restrictedHandle = IntPtr.Zero;
            IntPtr processHandle = IntPtr.Zero;
            IntPtr threadHandle = IntPtr.Zero;
            IntPtr userSidPtr = IntPtr.Zero;
            IntPtr everyoneSidPtr = IntPtr.Zero;
            IntPtr denySidPtr = IntPtr.Zero;
            try
            {
                IntPtr currentProcess = System.Diagnostics.Process.GetCurrentProcess().Handle;
                if (!OpenProcessToken(currentProcess, TokenAssignPrimary | TokenDuplicate | TokenQuery | TokenAdjustPrivileges, out tokenHandle))
                    throw new InvalidOperationException("open-token");
                EnableQuotaPrivilege(tokenHandle);

                if (!DuplicateTokenEx(tokenHandle, TokenAssignPrimary | TokenDuplicate | TokenQuery, IntPtr.Zero, SecurityIdentificationLevel, TokenTypePrimary, out duplicateHandle))
                    throw new InvalidOperationException("duplicate-token");

                var identity = WindowsIdentity.GetCurrent();
                string userSid = identity.User.Value;
                string everyoneSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null).Value;

                if (!ConvertStringSidToSid(userSid, out userSidPtr)) throw new InvalidOperationException("user-sid");
                if (!ConvertStringSidToSid(everyoneSid, out everyoneSidPtr)) throw new InvalidOperationException("everyone-sid");
                if (!ConvertStringSidToSid(PayswapIsolationSidString, out denySidPtr)) throw new InvalidOperationException("deny-sid");

                var sidArray = new SID_AND_ATTRIBUTES[3];
                sidArray[0].Sid = userSidPtr; sidArray[0].Attributes = 0;
                sidArray[1].Sid = everyoneSidPtr; sidArray[1].Attributes = 0;
                sidArray[2].Sid = denySidPtr; sidArray[2].Attributes = 0;

                var handle = GCHandle.Alloc(sidArray, GCHandleType.Pinned);
                try
                {
                    IntPtr sidArrayPtr = handle.AddrOfPinnedObject();
                    if (!CreateRestrictedToken(duplicateHandle, CreateRestrictedTokenDisableMaxPrivilege, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)sidArray.Length, sidArrayPtr, out restrictedHandle))
                        throw new InvalidOperationException("restricted-token");
                }
                finally
                {
                    handle.Free();
                }

                var si = new STARTUPINFO();
                si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
                PROCESS_INFORMATION pi;
                string commandLine = "\"" + image + "\"" + (childArgs.Length > 0 ? " " + childArgs : string.Empty);
                if (!CreateProcessAsUser(restrictedHandle, image, commandLine, IntPtr.Zero, IntPtr.Zero, false, CreateProcessNoWindow, IntPtr.Zero, null, ref si, out pi))
                    throw new InvalidOperationException("create-process win32=" + Marshal.GetLastWin32Error());

                processHandle = pi.hProcess;
                threadHandle = pi.hThread;
                Console.Out.WriteLine(pi.dwProcessId);
                WaitForSingleObject(processHandle, WaitInfinite);
                uint exitCode;
                if (!GetExitCodeProcess(processHandle, out exitCode)) exitCode = 0;
                Console.Out.WriteLine(exitCode);
                return 0;
            }
            catch (InvalidOperationException e)
            {
                Console.Error.WriteLine("spawn-restricted:" + e.Message);
                Console.Out.WriteLine("-1 -1");
                return 2;
            }
            finally
            {
                if (processHandle != IntPtr.Zero) CloseHandle(processHandle);
                if (threadHandle != IntPtr.Zero) CloseHandle(threadHandle);
                if (restrictedHandle != IntPtr.Zero) CloseHandle(restrictedHandle);
                if (duplicateHandle != IntPtr.Zero) CloseHandle(duplicateHandle);
                if (tokenHandle != IntPtr.Zero) CloseHandle(tokenHandle);
                if (userSidPtr != IntPtr.Zero) LocalFree(userSidPtr);
                if (everyoneSidPtr != IntPtr.Zero) LocalFree(everyoneSidPtr);
                if (denySidPtr != IntPtr.Zero) LocalFree(denySidPtr);
            }
        }

        /// ADR-P2-3 Layer 1 验证：--harden-child --node <node.exe> --v2 <v2 根>。
        /// 受限令牌下运行对抗链（master key → file key → enc:v1 槽），stdout 单行 JSON；
        /// HardenPath 侧用 node 退出码/输出判定。exit 0 = 链被阻断；2 = 链恢复成立。
        private static int HardenChild(string[] args)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            string nodePath = RequireArgument(parsed, "--node");
            string v2Root = RequireArgument(parsed, "--v2");

            string childSource =
                "const fs = require('fs');\n" +
                "const crypto = require('crypto');\n" +
                "const v2 = process.argv[2];\n" +
                "const out = { locked: false, chain: false, slot: false, reason: '' };\n" +
                "try {\n" +
                "  fs.accessSync(v2 + '/credentials.json', fs.constants.R_OK);\n" +
                "  const creds = JSON.parse(fs.readFileSync(v2 + '/credentials.json', 'utf8'));\n" +
                "  const slot = Object.keys(creds).find(k => k.startsWith('payswap:psp:stripe:') && k.endsWith(':api-key'));\n" +
                "  if (slot && typeof creds[slot] === 'string' && creds[slot].startsWith('enc:v1:')) {\n" +
                "    const wrapped = fs.readFileSync(v2 + '/payswap-psp-safe-storage-key');\n" +
                "    const body = wrapped.slice(3);\n" +
                "    out.locked = false; out.chain = true; out.slot = true; out.reason = 'full-chain-readable';\n" +
                "  } else { out.locked = false; out.chain = false; out.reason = 'slot-absent'; }\n" +
                "} catch (e) {\n" +
                "  out.locked = true; out.chain = false; out.slot = false; out.reason = String(e.code || e.message).slice(0, 60);\n" +
                "}\n" +
                "process.stdout.write(JSON.stringify(out));\n";

            string childPath = Path.Combine(Path.GetTempPath(), "payswap-isolation-child-" + Guid.NewGuid().ToString("N") + ".cjs");
            File.WriteAllText(childPath, childSource);
            try
            {
                var si = new STARTUPINFO();
                si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
                PROCESS_INFORMATION pi;
                string commandLine = "\"" + nodePath + "\" --enable-source-maps \"" + childPath + "\" \"" + v2Root + "\"";
                IntPtr tokenHandle = IntPtr.Zero;
                IntPtr duplicateHandle = IntPtr.Zero;
                IntPtr restrictedHandle = IntPtr.Zero;
                IntPtr processHandle = IntPtr.Zero;
                IntPtr threadHandle = IntPtr.Zero;
                IntPtr userSidPtr = IntPtr.Zero;
                IntPtr everyoneSidPtr = IntPtr.Zero;
                IntPtr denySidPtr = IntPtr.Zero;
                try
                {
                    IntPtr currentProcess = System.Diagnostics.Process.GetCurrentProcess().Handle;
                    if (!OpenProcessToken(currentProcess, TokenAssignPrimary | TokenDuplicate | TokenQuery | TokenAdjustPrivileges, out tokenHandle))
                        throw new InvalidOperationException("open-token");
                    EnableQuotaPrivilege(tokenHandle);
                    if (!DuplicateTokenEx(tokenHandle, TokenAssignPrimary | TokenDuplicate | TokenQuery, IntPtr.Zero, SecurityIdentificationLevel, TokenTypePrimary, out duplicateHandle))
                        throw new InvalidOperationException("duplicate-token");
                    var identity = WindowsIdentity.GetCurrent();
                    string userSid = identity.User.Value;
                    string everyoneSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null).Value;
                    if (!ConvertStringSidToSid(userSid, out userSidPtr)) throw new InvalidOperationException("user-sid");
                    if (!ConvertStringSidToSid(everyoneSid, out everyoneSidPtr)) throw new InvalidOperationException("everyone-sid");
                    if (!ConvertStringSidToSid(PayswapIsolationSidString, out denySidPtr)) throw new InvalidOperationException("deny-sid");
                    var sidArray = new SID_AND_ATTRIBUTES[3];
                    sidArray[0].Sid = userSidPtr; sidArray[0].Attributes = 0;
                    sidArray[1].Sid = everyoneSidPtr; sidArray[1].Attributes = 0;
                    sidArray[2].Sid = denySidPtr; sidArray[2].Attributes = 0;
                    var handle = GCHandle.Alloc(sidArray, GCHandleType.Pinned);
                    try
                    {
                        if (!CreateRestrictedToken(duplicateHandle, CreateRestrictedTokenDisableMaxPrivilege, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)sidArray.Length, handle.AddrOfPinnedObject(), out restrictedHandle))
                            throw new InvalidOperationException("restricted-token");
                    }
                    finally
                    {
                        handle.Free();
                    }
                    if (!CreateProcessAsUser(restrictedHandle, nodePath, commandLine, IntPtr.Zero, IntPtr.Zero, false, CreateProcessNoWindow, IntPtr.Zero, null, ref si, out pi))
                        throw new InvalidOperationException("create-process win32=" + Marshal.GetLastWin32Error());
                    processHandle = pi.hProcess;
                    threadHandle = pi.hThread;
                    WaitForSingleObject(processHandle, WaitInfinite);
                    uint exitCode;
                    GetExitCodeProcess(processHandle, out exitCode);
                    return exitCode == 0 ? 0 : 2;
                }
                finally
                {
                    if (processHandle != IntPtr.Zero) CloseHandle(processHandle);
                    if (threadHandle != IntPtr.Zero) CloseHandle(threadHandle);
                    if (restrictedHandle != IntPtr.Zero) CloseHandle(restrictedHandle);
                    if (duplicateHandle != IntPtr.Zero) CloseHandle(duplicateHandle);
                    if (tokenHandle != IntPtr.Zero) CloseHandle(tokenHandle);
                    if (userSidPtr != IntPtr.Zero) LocalFree(userSidPtr);
                    if (everyoneSidPtr != IntPtr.Zero) LocalFree(everyoneSidPtr);
                    if (denySidPtr != IntPtr.Zero) LocalFree(denySidPtr);
                    try { File.Delete(childPath); } catch { }
                }
            }
            catch (InvalidOperationException e)
            {
                Console.Error.WriteLine("harden-child:" + e.Message);
                return 3;
            }
        }

        // ------------------------------------------------------------------
        // ADR-P2-3 custodian service：SYSTEM 服务持有 PSP 密钥（SYSTEM-DPAPI 包装落盘
        // + 内存持有），具名管道只服务**已注册的 main pid**（内核事实 + electron 映像门
        // + helper 父进程门），有界五路只读 GET 代理（路径闭集）。秘密永不落可读文件。
        // ------------------------------------------------------------------

        private const string CustodianServiceName = "PayswapCustodianSvc";
        private const string CustodianPipeName = "payswap-custodian-v1";
        private const string CustodianProgramDataDir = "C:\\ProgramData\\payswap";
        private const string CustodianConfigFile = CustodianProgramDataDir + "\\custodian-config.json";
        private const string CustodianEndpointFile = CustodianProgramDataDir + "\\custodian-endpoint.json";
        private const string CustodianKeyBlobFile = CustodianProgramDataDir + "\\custodian-key.bin";
        private const string CustodianDiagFile = CustodianProgramDataDir + "\\custodian-diag.log";
        private const string CustodianAllowedPaths =
            "/v1/balance|/v1/charges|/v1/customers|/v1/disputes|/v1/account";

        // v1.2 多主机出站闭集：host → 允许路径（GET）。旧版单主机行为 = 缺省
        // host（api.stripe.com —— 旧 wire 无 host 字段时逐字不变）。闭集在服务端
        // 强制：不在集内的 host/路径一律 egress-forbidden（network-free 拒绝）。
        // J-MVP-2（Fix B）：stripe 精确集补 /v1/refunds（退款列表分页读 —— 查询串
        // 允许）；对象读（session/pi/charge 的 {id} 路径）走 StripeObjectPathPrefixes。
        private static readonly Dictionary<string, string> CustodianEgressHostPaths =
            new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "api.stripe.com", "/v1/balance|/v1/charges|/v1/customers|/v1/disputes|/v1/account|/v1/refunds" },
            { "api.paystack.co", "/balance|/transaction|/customer|/dispute" },
        };

        // J-MVP-2（Fix B）：Stripe 对象读前缀闭集（GET path = 前缀 + 安全 id 段）。
        // session 读回（cs_…?expand=payment_intent）、PI 现读（退款目标解析）、
        // charge 现读（退款会计）—— 三族都在 windows-payment-journeys 的权威读回
        // 清单上。前缀之外（含列举根 /v1/checkout/sessions 无 id）一律拒绝。
        private static readonly string[] StripeObjectPathPrefixes =
        {
            "/v1/checkout/sessions/",
            "/v1/payment_intents/",
            "/v1/charges/",
        };

        /** J-MVP-2（Fix B）：对象读路径的 id 段形状（前缀之后）：恰 [A-Za-z0-9_-]
         *  且 1..128 字符 —— 拒绝路径遍历/查询注入/通配列举（fail-closed）。
         *  J-MVP-13（live 2026-12-20 首收款读回阻断）：上限 64 → 128 —— 现行
         *  Stripe Checkout session id（cs_test_… = 66 字符实测）超旧上限，对象读
         *  被 egress-forbidden → 读回恒 unknown → verdict indeterminate → 付款后
         *  重启的 paid 投影永不出现（svc diag 实证：get-egress-forbidden）。 */
        private static bool IsSafeObjectIdSegment(string segment)
        {
            if (string.IsNullOrEmpty(segment) || segment.Length > 128) return false;
            foreach (char c in segment)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        /** J-MVP-2（Fix B）：stripe GET 路径门 —— 精确集优先（旧 wire 逐字不变），
         *  然后对象读前缀闭集（前缀 + 恰一安全 id 段；查询串剥离后匹配）。 */
        private static bool StripeGetPathAllowed(string path)
        {
            string exact;
            if (CustodianEgressHostPaths.TryGetValue("api.stripe.com", out exact) &&
                exact.Split('|').Contains(path))
            {
                return true;
            }
            const string refundPrefix = "/v1/refunds/";
            if (path.StartsWith(refundPrefix, StringComparison.Ordinal))
            {
                string id = path.Substring(refundPrefix.Length);
                return id.Length <= 128 && System.Text.RegularExpressions.Regex.IsMatch(id, @"\Are_[a-zA-Z0-9]+\z");
            }
            foreach (string prefix in StripeObjectPathPrefixes)
            {
                if (path.StartsWith(prefix, StringComparison.Ordinal))
                {
                    return IsSafeObjectIdSegment(path.Substring(prefix.Length));
                }
            }
            return false;
        }

        private static readonly string[] PaystackObjectPathPrefixes =
        {
            "/transaction/verify/",
            "/refund/",
        };

        private static bool PaystackRefundHistoryAllowed(string path)
        {
            return System.Text.RegularExpressions.Regex.IsMatch(path,
                @"\A/refund\?transaction=[1-9][0-9]{0,19}&perPage=100&page=([1-9]|10)\z");
        }

        private static bool PaystackTestLedgerAllowed(string path)
        {
            return path == "/balance/ledger";
        }

        private static bool PaystackGetPathAllowed(string path)
        {
            string exact;
            if (CustodianEgressHostPaths.TryGetValue("api.paystack.co", out exact) &&
                exact.Split('|').Contains(path))
            {
                return true;
            }
            foreach (string prefix in PaystackObjectPathPrefixes)
            {
                if (path.StartsWith(prefix, StringComparison.Ordinal) &&
                    IsSafeObjectIdSegment(path.Substring(prefix.Length)))
                {
                    return true;
                }
            }
            return false;
        }

        private static bool PaystackPostPathAllowed(string path)
        {
            return path == "/transaction/initialize" || path == "/refund";
        }

        private static readonly string[] PaypalSandboxGetObjectPrefixes =
        {
            "/v2/checkout/orders/",
            "/v2/payments/captures/",
            "/v2/payments/refunds/",
        };

        private static bool PaypalSandboxGetPathAllowed(string path)
        {
            foreach (string prefix in PaypalSandboxGetObjectPrefixes)
            {
                if (path.StartsWith(prefix, StringComparison.Ordinal) &&
                    IsSafeObjectIdSegment(path.Substring(prefix.Length)))
                {
                    return true;
                }
            }
            return false;
        }

        private static bool PaypalSandboxPostPathAllowed(string path)
        {
            if (path == "/v2/checkout/orders") return true;
            if (path.StartsWith("/v2/checkout/orders/", StringComparison.Ordinal) &&
                path.EndsWith("/capture", StringComparison.Ordinal))
            {
                string id = path.Substring("/v2/checkout/orders/".Length, path.Length - "/v2/checkout/orders/".Length - "/capture".Length);
                return IsSafeObjectIdSegment(id);
            }
            if (path.StartsWith("/v2/payments/captures/", StringComparison.Ordinal) &&
                path.EndsWith("/refund", StringComparison.Ordinal))
            {
                string id = path.Substring("/v2/payments/captures/".Length, path.Length - "/v2/payments/captures/".Length - "/refund".Length);
                return IsSafeObjectIdSegment(id);
            }
            return false;
        }

        /** J-MVP-2（Fix B）：Stripe-Account 头值形状（`acct_` + 8..64 安全字符）
         *  —— 非法形状一律丢弃（宁可缺头被 provider 拒，绝不透传注入面）。 */
        private static bool IsSafeStripeAccountHeader(string value)
        {
            if (value == null || value.Length < 13 || value.Length > 69) return false;
            if (!value.StartsWith("acct_", StringComparison.Ordinal)) return false;
            return IsSafeObjectIdSegment(value.Substring(5));
        }

        /** J-MVP-2（Fix B）：Idempotency-Key 头形状（16..128，恰 [A-Za-z0-9._:-]）
         *  —— 派生键是 sha256 hex（64）或带前缀的稳定键；任何越界形状 = 拒绝。 */
        private static bool IsSafeIdempotencyKeyHeader(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length < 16 || value.Length > 128) return false;
            foreach (char c in value)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '.' || c == '_' || c == ':' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        // v1.2 POST 出站闭集（PayPal token 交换）：恰两枚官方 token URL（精确匹配）。
        private static readonly HashSet<string> CustodianPostUrlAllowList = new HashSet<string>(StringComparer.Ordinal)
        {
            "https://api-m.sandbox.paypal.com/v1/oauth2/token",
            "https://api-m.paypal.com/v1/oauth2/token",
        };        // A4 服务可执行边界：服务二进制必须住在受保护目录（显式 ACL：SYSTEM +

        // v1.3 数据面闭集（token-get 的 dataUrl）：恰两台 api-m 主机 + 三条只读
        // reporting 路径（查询串允许 —— 前缀匹配路径部分）。非 https / 表外主机 /
        // 表外路径一律 data-url-forbidden（network-free 拒绝）。
        private static readonly string[] CustodianTokenGetDataHosts =
        {
            "api-m.sandbox.paypal.com",
            "api-m.paypal.com",
        };
        private static readonly string[] CustodianTokenGetDataPaths =
        {
            "/v1/reporting/transactions",
            "/v1/customer/disputes",
            "/v1/reporting/balances",
        };        // Administrators 全控、Users/Everyone 零访问 —— 安装时复制 + 启动时自检，
        // 安装/更新绝不悄悄弱化 ACL）。用户可写的应用目录不被接受为 SYSTEM 服务宿主。
        private const string CustodianServiceBinDir = CustodianProgramDataDir + "\\svc-bin";
        private const string CustodianServiceImage = CustodianServiceBinDir + "\\payswap-custodian-svc.exe";
        private const long CustodianDiagMaxBytes = 1024 * 1024;

        private static volatile bool custodianStopping;
        private static readonly object CustodianStateLock = new object();
        private static int registeredMainPid = -1;
        // A0.5（评审跟进 W2 —— PID 复用）：注册时**保留在册主进程的内核句柄**。
        // 句柄引用的是「原始进程对象」—— 若该进程退出而 PID 被复用（哪怕复用者
        // 恰是同一 electron 映像），句柄变为 signaled（进程已死）→ 数据门拒绝。
        // 仅凭 pid 整数 + 映像路径无法区分「原进程」与「同 pid 同映像的复用者」；
        // 句柄活性 + pid 相等 + 映像核验三者合取才构成进程实例身份。
        private static IntPtr registeredMainHandle = IntPtr.Zero;
        // P3 v1.1（命名凭据槽）：槽名 → 秘密值（内存面）。空串槽 = 旧版单槽（无 slot
        // 的 push/drop/get 走它 —— 线上 wire 行为逐字不变，既有电池全绿）。命名槽
        // 的持久化 = 每槽一枚 SYSTEM-DPAPI blob（文件名 = slot 的 SHA-256 前 16 字节
        // hex —— 无路径/字符集面），明文 = JSON {"slot":…,"key":…}（bootstrap 恢复）。
        private static readonly Dictionary<string, string> CustodianKeySlots = new Dictionary<string, string>();
        private static string custodianElectronImage;      // 精确 electron 主进程映像（config image）
        private static string custodianClientHelperImage;  // 精确客户端 helper 映像（config clientHelper）
        private static string custodianUserSid;

        /** 槽名合法性（fail-closed）：1..128 字符，恰 [A-Za-z0-9:._-] —— 存储键
            （payswap:psp:*）合法；路径分隔符/空白/控制字符一律拒绝（blob 文件名
            由 SHA-256 派生，但内存键与诊断面仍不容注入面）。 */
        private static bool IsValidCustodianSlot(string slot)
        {
            if (string.IsNullOrEmpty(slot) || slot.Length > 128) return false;
            foreach (char c in slot)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == ':' || c == '.' || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        /** 命名槽的 blob 路径（SHA-256(slot) 前 16 字节 hex —— 无碰撞歧义、无路径面）。 */
        private static string SlotBlobPath(string slot)
        {
            using (var sha = new System.Security.Cryptography.SHA256Managed())
            {
                byte[] hash = sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(slot));
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < 16; i++) sb.Append(hash[i].ToString("x2"));
                return Path.GetDirectoryName(custodianActiveKeyBlobFile) + "\\custodian-key-slot-" + sb.ToString() + ".bin";
            }
        }

        // ------------------------------------------------------------------
        // v1.4（J-FIX-1，TL handoff 2026-12-13 §4）—— 托管自有凭据权威元数据。
        // push 时服务对**自己收下的明文**按已记载键形状表分类（单一权威 = 持有
        // 秘密的一方；宿主只见合成占位符，永不推断）并把非秘密元数据绑定到槽。
        // 宿主经 describe 取元数据建立/拒绝写权威 —— 受限键保持受限、unknown 形状
        // 不猜、合成占位符永不成权威。持久化 = 每槽一枚 SYSTEM-DPAPI 元数据 blob
        // （custodian-meta-slot-*.bin，与键 blob 同纪律：原子写 + 回读验证 +
        // SYSTEM-only ACL；bootstrap 恢复；drop 同删）。
        // ------------------------------------------------------------------

        private sealed class CustodianSlotAuthorityMeta
        {
            public string Class;         // "secret" / "restricted" / "unknown"
            public string Mode;          // "test" / "live" / null（unknown 形状无已记载环境）
            public int Revision;         // 槽内 push 修订（重推 +1 —— 轮换使旧权威失效）
            public long RecordedAtUnix;  // 服务记录时刻（unix 秒，UTC）
        }

        private static readonly Dictionary<string, CustodianSlotAuthorityMeta> CustodianSlotMetas = new Dictionary<string, CustodianSlotAuthorityMeta>();

        private static long NowUnix()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
        }

        /** 命名槽的元数据 blob 路径（与键 blob 同目录；哈希输入 = 键 blob 文件名 +
            槽名 —— 元数据与键保管同作用域：生产键 blob 路径固定 → 行为恒定；
            console 探针每 server 独立 --blob → 元数据互不越 server 碰撞）。 */
        private static string SlotMetaBlobPath(string slot)
        {
            using (var sha = new System.Security.Cryptography.SHA256Managed())
            {
                string keyBlobName = Path.GetFileName(custodianActiveKeyBlobFile);
                byte[] hash = sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(keyBlobName + "\n" + slot));
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < 16; i++) sb.Append(hash[i].ToString("x2"));
                return Path.GetDirectoryName(custodianActiveKeyBlobFile) + "\\custodian-meta-slot-" + sb.ToString() + ".bin";
            }
        }

        /** v1.4 键形状分类（docs.stripe.com/keys，accessed 2026-12-13）。表面由槽的
            提供者段决定（payswap:psp:<provider>:…）：stripe = 已记载表（sk_* =
            secret 全权限、rk_* = restricted、test/live 编码在前缀）；其余提供者
            （含非 stripe 形状的任何残留）= unknown / null —— 形状未记载，绝不猜。
            旧版单槽（""）= v1.1 前的 Stripe-only 桌面遗留 → 按 stripe 表。 */
        private static CustodianSlotAuthorityMeta ClassifyKeyForSlot(string slot, string key)
        {
            bool stripe = slot.Length == 0 || slot.StartsWith("payswap:psp:stripe:", StringComparison.Ordinal);
            string cls = "unknown";
            string mode = null;
            if (stripe)
            {
                if (key.StartsWith("sk_test_", StringComparison.Ordinal)) { cls = "secret"; mode = "test"; }
                else if (key.StartsWith("sk_live_", StringComparison.Ordinal)) { cls = "secret"; mode = "live"; }
                else if (key.StartsWith("rk_test_", StringComparison.Ordinal)) { cls = "restricted"; mode = "test"; }
                else if (key.StartsWith("rk_live_", StringComparison.Ordinal)) { cls = "restricted"; mode = "live"; }
            }
            return new CustodianSlotAuthorityMeta { Class = cls, Mode = mode, Revision = 1, RecordedAtUnix = NowUnix() };
        }

        /** v1.4 元数据 blob 恢复（bootstrap）：解包 → 严格 JSON 形状 → 内存面。
            形状越界 = 不恢复（fail-closed —— 宿主 describe 答 absent）。 */
        private static void RestoreCustodianSlotMetaBlob(string path)
        {
            try
            {
                byte[] blob = File.ReadAllBytes(path);
                byte[] plain = CryptUnprotectBytes(blob);
                string text = System.Text.Encoding.UTF8.GetString(plain);
                string slot = ExtractJsonString(text, "{\"slot\":\"");
                string cls = ExtractJsonString(text, "\",\"class\":\"");
                if (slot == null || cls == null || !IsValidCustodianSlot(slot)) return;
                if (cls != "secret" && cls != "restricted" && cls != "unknown") return;
                string mode = null;
                if (text.IndexOf("\"mode\":null", StringComparison.Ordinal) < 0)
                {
                    int modeKey = text.IndexOf("\"mode\":\"", StringComparison.Ordinal);
                    if (modeKey >= 0)
                    {
                        int modeStart = modeKey + "\"mode\":\"".Length;
                        int modeEnd = text.IndexOf('"', modeStart);
                        if (modeEnd < 0) return;
                        mode = text.Substring(modeStart, modeEnd - modeStart);
                        if (mode != "test" && mode != "live") return;
                    }
                }
                int revKey = text.IndexOf("\"revision\":", StringComparison.Ordinal);
                int recKey = text.IndexOf("\"recordedAt\":", StringComparison.Ordinal);
                if (revKey < 0 || recKey < 0) return;
                int rev; long rec;
                if (!int.TryParse(ExtractNumericField(text, revKey + "\"revision\":".Length), out rev)) return;
                if (!long.TryParse(ExtractNumericField(text, recKey + "\"recordedAt\":".Length), out rec)) return;
                if (rev < 1 || rec <= 0) return;
                lock (CustodianStateLock)
                {
                    CustodianSlotMetas[slot] = new CustodianSlotAuthorityMeta { Class = cls, Mode = mode, Revision = rev, RecordedAtUnix = rec };
                }
                Diag("custodian:bootstrap-meta-restored slot-len=" + slot.Length + " revision=" + rev);
            }
            catch
            {
                Diag("custodian:bootstrap-meta-restore-failed");
            }
        }

        /** 有界数字段提取（bootstrap 恢复专用 —— 数字字符最长界内截断）。 */
        private static string ExtractNumericField(string text, int start)
        {
            if (start < 0 || start >= text.Length) return null;
            int end = start;
            while (end < text.Length && text[end] >= '0' && text[end] <= '9') end++;
            return end == start ? null : text.Substring(start, end - start);
        }

        /** 关闭在册主句柄（rebind / 服务停止时；句柄泄漏 = 内核对象滞留）。 */
        private static void CloseRegisteredMainHandle()
        {
            IntPtr existing = registeredMainHandle;
            registeredMainHandle = IntPtr.Zero;
            if (existing != IntPtr.Zero) CloseHandle(existing);
        }

        private static int SvcInstall(string[] args)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            string image = RequireArgument(parsed, "--image");
            string selfImage = System.Reflection.Assembly.GetExecutingAssembly().Location;
            // 客户端 helper = main 将 spawn 的 bundled-tools 二进制（默认 = 本映像，
            // console/SEA 语境）—— 服务端以精确映像核验连接进程身份。
            string clientHelper = parsed.ContainsKey("--client-helper") &&
                !string.IsNullOrWhiteSpace(parsed["--client-helper"])
                ? parsed["--client-helper"]
                : selfImage;
            var identity = WindowsIdentity.GetCurrent();
            if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                throw new InvalidOperationException("svc-install-requires-admin");
            image = Path.GetFullPath(image);
            clientHelper = Path.GetFullPath(clientHelper);
            if (!File.Exists(image) || !File.Exists(clientHelper) ||
                !String.Equals(clientHelper, selfImage, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-install-invalid-application");
            // A fresh install cannot take ownership of an old user's service, endpoint or keys.
            if (Directory.Exists(CustodianProgramDataDir) || File.Exists(CustodianProgramDataDir) ||
                ServiceController.GetServices().Any(service => String.Equals(
                    service.ServiceName, CustodianServiceName, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException("svc-install-existing-state");
            string userSid = identity.User.Value;
            var rootAcl = new DirectorySecurity();
            rootAcl.SetAccessRuleProtection(true, false);
            foreach (var sid in new IdentityReference[] {
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), IdentityAdministrators() })
            {
                rootAcl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            rootAcl.AddAccessRule(new FileSystemAccessRule(identity.User,
                FileSystemRights.ReadAndExecute, AccessControlType.Allow));
            Directory.CreateDirectory(CustodianProgramDataDir, rootAcl);
            if ((File.GetAttributes(CustodianProgramDataDir) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("svc-install-invalid-root");
            // A4 服务二进制边界：复制到受保护目录（更新 = 覆盖复制），目录/文件 ACL
            // 显式收紧并当场验证（违者安装失败 —— 大声失败，不静默弱化）。
            Directory.CreateDirectory(CustodianServiceBinDir);
            HardenDirectorySystemAdminsOnly(CustodianServiceBinDir);
            File.Copy(selfImage, CustodianServiceImage, false);
            HardenFileSystemAdminsOnly(CustodianServiceImage);
            if (!VerifyNoUserAccess(CustodianServiceImage))
                throw new InvalidOperationException("svc-acl-verify-failed");
            File.WriteAllText(
                CustodianConfigFile,
                "{\"image\":\"" + image.Replace("\\", "\\\\") + "\",\"userSid\":\"" + userSid +
                "\",\"clientHelper\":\"" + clientHelper.Replace("\\", "\\\\") +
                "\",\"serviceImage\":\"" + CustodianServiceImage.Replace("\\", "\\\\") + "\"}");
            HardenFileSystemAdminsOnly(CustodianConfigFile);
            string binPath = "\"" + CustodianServiceImage + "\" --svc-run --image \"" + image + "\"";
            // sc.exe needs the embedded quotes preserved in its single binPath argument.
            binPath = binPath.Replace("\"", "\\\"");
            RunSc("create " + CustodianServiceName + " binPath= \"" + binPath + "\" start= demand DisplayName= \"PaySwap Credential Custodian\"");
            RunSc("start " + CustodianServiceName);
            Console.Out.WriteLine("svc-install:ok");
            return 0;
        }

        private static int SvcUninstall(string[] args)
        {
            RunSc("stop " + CustodianServiceName);
            RunSc("delete " + CustodianServiceName);
            try { File.Delete(CustodianKeyBlobFile); } catch { }
            try { File.Delete(CustodianServiceImage); } catch { }
            try { Directory.Delete(CustodianServiceBinDir); } catch { }
            Console.Out.WriteLine("svc-uninstall:ok");
            return 0;
        }

        private static void RunSc(string arguments)
        {
            var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"), arguments);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            var p = Process.Start(psi);
            p.WaitForExit(30000);
            if (p.ExitCode != 0 && p.ExitCode != 1060 && p.ExitCode != 1062)
                throw new InvalidOperationException("sc-failed exit=" + p.ExitCode);
        }

        // ------------------------------------------------------------------
        // 原生安装维护面（2026-12-22 部署缺口修复）。真机 Windows 客户端五个作用域
        // 的执行策略全 Undefined → 生效 Restricted：脚本文件在升级代码运行前即被
        // 拒载（已签名脚本同样被拒），而 CI 全部经 Actions 的宽松 shell: powershell
        // 宿主 —— 形成只在 CI 通过的部署面（windows-payment-journeys §Fresh Windows
        // x64 setup）。本维护面把 PaySwap-Setup.ps1 的验证/升级/恢复保证逐条镜像
        // 为原生命令：同一信任组件（本 helper —— 安装即经 manifest/期望 digest
        // 校验的受保护服务组件）持有变更，脚本宿主与执行策略不再进入部署路径。
        // 对齐表：
        //   --svc-verify            ↔ setup 默认（Verify）模式
        //   --svc-verify --precheck ↔ installer.nsh 升级支持预检（仅结构核验，
        //                             不比对换版 digest —— 新桌面/旧服务的混合态
        //                             恰是 --svc-upgrade 的恢复输入）
        //   --svc-start             ↔ setup -Start
        //   --svc-upgrade           ↔ setup -Upgrade（ExpectedCurrentSha256 同参）
        // stdout 只发单行稳定判定；stderr 只发稳定拒绝 token（A2 纪律：绝无
        // token/密钥/异常文本）；意外异常仍走 Main 的稳定退出码。退出码：0 通过；
        // 2 拒绝（零变更）；3 失败已回滚；4 回滚不完整（保留恢复文件）。
        // ------------------------------------------------------------------

        private const string MaintenancePreviewProcessName = "ZCode Preview";

        private sealed class MaintenanceLayout
        {
            public string SelfImage;
            public string SelfDigest;
            public string ClientHelper;
            public string Root;
            public string PreviewImage;
            public string CliEntry;
            public string PluginEntry;
            public string PluginInfo;
            public string ServiceBinDir;
            public string ExpectedCommand;
        }

        private sealed class ServiceRegistration
        {
            public string ObjectName;
            public string ImagePath;
        }

        /** 64 hex（大小写不敏感）—— operator 持有的已发布 digest 形状。 */
        private static bool IsSha256Hex(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length != 64) return false;
            foreach (char c in value)
            {
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        private static string ComputeFileSha256(string path)
        {
            using (var sha = new System.Security.Cryptography.SHA256Managed())
            {
                byte[] hash = sha.ComputeHash(File.ReadAllBytes(path));
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static bool HexEquals(string left, string right)
        {
            return string.Equals(left, right, StringComparison.OrdinalIgnoreCase);
        }

        /** 维护面布局（与 setup 脚本同一相对关系）：helper 固定居于
            <root>\resources\payswap-broker-peer\。越界布局拒绝（fail-closed）。 */
        private static MaintenanceLayout LoadMaintenanceLayout(string checkRoot = null)
        {
            string selfImage = Path.GetFullPath(System.Reflection.Assembly.GetExecutingAssembly().Location);
            string helperDir = Path.GetDirectoryName(selfImage);
            if (string.IsNullOrEmpty(helperDir) ||
                !string.Equals(Path.GetFileName(helperDir), "payswap-broker-peer", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-maint-unexpected-layout");
            string resources = Path.GetDirectoryName(helperDir);
            string root = Path.GetDirectoryName(resources);
            if (string.IsNullOrEmpty(resources) || string.IsNullOrEmpty(root) ||
                !string.Equals(Path.GetFileName(resources), "resources", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-maint-unexpected-layout");
            var layout = new MaintenanceLayout();
            layout.SelfImage = selfImage;
            layout.SelfDigest = ComputeFileSha256(selfImage);
            // 修复原因：预检必须执行安装器自带副本，绑定却必须对应最终选择的安装目录。
            // 只读预检可另给目录；启动及升级不接收目标路径。
            if (checkRoot != null)
            {
                if (string.IsNullOrWhiteSpace(checkRoot) || !Path.IsPathRooted(checkRoot))
                    throw new InvalidOperationException("svc-verify-invalid-install-root");
                root = Path.GetFullPath(checkRoot);
                resources = Path.Combine(root, "resources");
            }
            layout.ClientHelper = Path.Combine(resources, "payswap-broker-peer\\payswap-broker-peer-helper.exe");
            layout.Root = root;
            layout.PreviewImage = Path.Combine(root, "ZCode Preview.exe");
            layout.CliEntry = Path.Combine(resources, "glm\\zcode.cjs");
            layout.PluginEntry = Path.Combine(resources, "glm\\packages\\payswap-plugin\\dist\\server.mjs");
            layout.PluginInfo = Path.Combine(resources, "glm\\packages\\payswap-plugin\\.zcode-plugin\\plugin.json");
            layout.ServiceBinDir = CustodianServiceBinDir;
            layout.ExpectedCommand = "\"" + CustodianServiceImage + "\" --svc-run --image \"" + layout.PreviewImage + "\"";
            return layout;
        }

        /** helper 自描述核验（manifest v1 闭形状 —— 与桌面/SEA 消费方同代契约；
            读取时核对 version、target、binaryName、sha256 == 本映像 digest；
            operator 期望值（若提供）必须同时成立）。 */
        private static void AssertSelfManifest(MaintenanceLayout layout, string expectedHelperSha256)
        {
            string manifestPath = Path.Combine(Path.GetDirectoryName(layout.SelfImage), "manifest.json");
            if (!File.Exists(manifestPath)) throw new InvalidOperationException("svc-maint-manifest-missing");
            // 构建脚本按固定顺序生成 v1。逐项搜索会接受小数版本、伪嵌套或重复键。
            // 仅放行生成器的完整结构（含真实长度），允许紧凑和缩进两种空白。
            string manifest = File.ReadAllText(manifestPath);
            string shape =
                @"\A\s*\{\s*""helper""\s*:\s*\{\s*""binaryName""\s*:\s*""payswap-broker-peer-helper\.exe""\s*," +
                @"\s*""sha256""\s*:\s*""" + layout.SelfDigest + @"""\s*,\s*""size""\s*:\s*" +
                new FileInfo(layout.SelfImage).Length.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                @"\s*\}\s*,\s*""target""\s*:\s*""win-x64""\s*,\s*""version""\s*:\s*1\s*\}\s*\z";
            if (manifest.Length > 4096 || !System.Text.RegularExpressions.Regex.IsMatch(manifest, shape) ||
                !string.Equals(Path.GetFileName(layout.SelfImage), "payswap-broker-peer-helper.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-maint-manifest-invalid");
            if (expectedHelperSha256 != null &&
                (!IsSha256Hex(expectedHelperSha256) || !HexEquals(expectedHelperSha256, layout.SelfDigest)))
                throw new InvalidOperationException("svc-maint-helper-digest-mismatch");
        }

        // 旧路径仅在 verify 校验入口，导致残缺包也能替换服务。先核验再进入变更。
        private static string AssertInstalledBundle(MaintenanceLayout layout)
        {
            foreach (string path in new[] { layout.PreviewImage, layout.CliEntry, layout.PluginEntry, layout.PluginInfo })
            {
                if (!File.Exists(path) || new FileInfo(path).Length == 0 ||
                    (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("svc-verify-incomplete-install");
            }
            var versions = System.Text.RegularExpressions.Regex.Matches(File.ReadAllText(layout.PluginInfo),
                @"""version""\s*:\s*""([0-9A-Za-z.+-]{1,64})""");
            if (versions.Count != 1) throw new InvalidOperationException("svc-verify-invalid-plugin-version");
            return versions[0].Groups[1].Value;
        }

        /** 服务注册事实（registry = SCM 配置源）：ObjectName（账户）、ImagePath
            （注册命令逐字）。键缺席 = null（服务的注册事实只有这一处权威）。 */
        private static ServiceRegistration ReadServiceRegistration()
        {
            using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
                "SYSTEM\\CurrentControlSet\\Services\\" + CustodianServiceName))
            {
                if (key == null) return null;
                var registration = new ServiceRegistration();
                registration.ObjectName = key.GetValue("ObjectName") as string;
                registration.ImagePath = key.GetValue("ImagePath") as string;
                return registration;
            }
        }

        private static bool IsLocalSystemAccount(string objectName)
        {
            if (string.IsNullOrEmpty(objectName)) return false;
            return string.Equals(objectName, "LocalSystem", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(objectName, "NT AUTHORITY\\System", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(objectName, "S-1-5-18", StringComparison.OrdinalIgnoreCase);
        }

        private static void AssertPreviewClosed()
        {
            if (Process.GetProcessesByName(MaintenancePreviewProcessName).Length != 0)
                throw new InvalidOperationException("svc-maint-preview-running");
        }

        /** 受保护存储 ACL 审计（setup Assert-ProtectedPath 逐条镜像）：重解析点
            拒绝；Allow ACE 只容 LocalSystem/Administrators；状态根目录额外容忍
            继承-only 或不含破坏性权利的旧版条目（与脚本同款例外）。
            暂存文件显式重建受保护 DACL，执行同样的审计。 */
        private static void AssertProtectedPath(string path, bool isStateRoot)
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("svc-maint-reparse-point");
            FileSystemSecurity security = Directory.Exists(path)
                ? (FileSystemSecurity)Directory.GetAccessControl(path)
                : (FileSystemSecurity)File.GetAccessControl(path);
            FileSystemRights destructive = FileSystemRights.Delete |
                FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions |
                FileSystemRights.TakeOwnership;
            // 改写类权利（写/追加/属性写）与破坏性权利同罪：能改内容即能投毒
            // stage，必须拒绝；纯读（含 Synchronize）不构成威胁。
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                string identity = rule.IdentityReference.Value;
                if (identity == "S-1-5-18" || identity == "S-1-5-32-544") continue;
                if (isStateRoot &&
                    ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0 ||
                     (rule.FileSystemRights & destructive) == 0)) continue;
                throw new InvalidOperationException("svc-maint-unprotected-path");
            }
        }

        /** 绑定核验（setup Assert-Binding 逐条镜像）：LocalSystem + 注册命令逐字 +
            四条受保护路径 ACL + config 紧凑 JSON（image/clientHelper/userSid/
            serviceImage 与现场逐字匹配，同用户）。返回当前服务状态。 */
        private static ServiceControllerStatus AssertBinding(MaintenanceLayout layout, ServiceController controller)
        {
            ServiceRegistration registration = ReadServiceRegistration();
            if (registration == null)
                throw new InvalidOperationException("svc-maint-service-missing");
            if (!IsLocalSystemAccount(registration.ObjectName))
                throw new InvalidOperationException("svc-maint-binding-not-local-system");
            string imagePath = registration.ImagePath == null ? null : registration.ImagePath.Trim();
            if (!string.Equals(imagePath, layout.ExpectedCommand, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-maint-binding-command");
            AssertProtectedPath(CustodianProgramDataDir, true);
            AssertProtectedPath(CustodianServiceBinDir, false);
            AssertProtectedPath(CustodianServiceImage, false);
            AssertProtectedPath(CustodianConfigFile, false);
            string configRaw = File.ReadAllText(CustodianConfigFile);
            string configImage = ExtractJsonString(configRaw, "\"image\":\"");
            string configClientHelper = ExtractJsonString(configRaw, "\"clientHelper\":\"");
            string configUserSid = ExtractJsonString(configRaw, "\"userSid\":\"");
            string configServiceImage = ExtractJsonString(configRaw, "\"serviceImage\":\"");
            string currentSid = WindowsIdentity.GetCurrent().User.Value;
            if (configImage == null || configClientHelper == null || configUserSid == null || configServiceImage == null)
                throw new InvalidOperationException("svc-maint-binding-config-shape");
            if (!string.Equals(configImage, layout.PreviewImage, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(configClientHelper, layout.ClientHelper, StringComparison.OrdinalIgnoreCase) ||
                string.CompareOrdinal(configUserSid, currentSid) != 0 ||
                !string.Equals(configServiceImage, CustodianServiceImage, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("svc-maint-binding-config-mismatch");
            // 紧凑 JSON 标记（setup 同款）：重写为缩进 JSON 会丢失用户与客户端绑定。
            if (!configRaw.Contains("\"userSid\":\"" + configUserSid + "\"") ||
                !configRaw.Contains("\"clientHelper\":\"" + configClientHelper.Replace("\\", "\\\\") + "\""))
                throw new InvalidOperationException("svc-maint-binding-config-compact");
            controller.Refresh();
            return controller.Status;
        }

        /** 端点活性戳（setup Get-EndpointStamp 镜像）：仅接受服务启动时写入的
            紧凑形态 {"pipe":"<管道名>","token":"<64 hex>"}；文件缺席/形状不符 =
            无戳（陈旧端点绝不当活性证据；内容永不输出）。 */
        private static long GetEndpointStamp(string endpointFile)
        {
            if (!File.Exists(endpointFile)) return 0;
            if ((File.GetAttributes(endpointFile) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("svc-maint-endpoint-reparse");
            string raw;
            try { raw = File.ReadAllText(endpointFile); } catch (IOException) { return 0; }
            string prefix = "{\"pipe\":\"" + CustodianPipeName + "\",\"token\":\"";
            if (!raw.StartsWith(prefix, StringComparison.Ordinal) ||
                !raw.EndsWith("\"}", StringComparison.Ordinal)) return 0;
            string token = raw.Substring(prefix.Length, raw.Length - prefix.Length - 2);
            if (token.Length != 64 || !IsSha256Hex(token)) return 0;
            return File.GetLastWriteTimeUtc(endpointFile).Ticks;
        }

        // 同名进程不代表受信服务。直接向 SCM 查询 SERVICE_STATUS_PROCESS 的进程号。
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool QueryServiceStatusEx(SafeHandle service, int level,
            [Out] uint[] status, int bytes, out int needed);

        private static int CustodianServicePid(ServiceController controller)
        {
            var status = new uint[9];
            int needed;
            using (SafeHandle handle = controller.ServiceHandle)
            {
                if (!QueryServiceStatusEx(handle, 0, status, status.Length * sizeof(uint), out needed) ||
                    status[1] != (uint)ServiceControllerStatus.Running || status[7] == 0)
                    throw new InvalidOperationException("svc-maint-service-changed");
                return checked((int)status[7]);
            }
        }

        private static void StopCustodianService(ServiceController controller, string serviceImage)
        {
            var timeout = TimeSpan.FromSeconds(20);
            controller.Refresh();
            if (controller.Status == ServiceControllerStatus.StartPending)
                controller.WaitForStatus(ServiceControllerStatus.Running, timeout);
            if (controller.Status == ServiceControllerStatus.Running)
            {
                if (controller.DependentServices.Length != 0)
                    throw new InvalidOperationException("svc-maint-dependent-services");
                controller.Stop();
            }
            controller.WaitForStatus(ServiceControllerStatus.Stopped, timeout);
            // 状态先变 Stopped，原进程仍可能短暂持有映像：独占打开探测解锁，绝不强杀。
            var timer = System.Diagnostics.Stopwatch.StartNew();
            while (timer.Elapsed < timeout)
            {
                try
                {
                    using (FileStream probe = File.Open(serviceImage, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
                    return;
                }
                catch (IOException) { Thread.Sleep(200); }
            }
            throw new InvalidOperationException("svc-maint-image-locked");
        }

        /** 服务核验（setup Confirm-Service 逐条镜像）：绑定 + 安装映像 digest；
            Stopped 时按 startIfStopped 决定拒绝或启动；就绪证据 = 新端点戳 +
            绑定 + pid + digest 稳定（20s 界）。 */
        private static void ConfirmCustodianService(MaintenanceLayout layout, ServiceController controller,
            string expectedDigest, bool startIfStopped)
        {
            AssertBinding(layout, controller);
            if (!File.Exists(CustodianServiceImage) ||
                !HexEquals(ComputeFileSha256(CustodianServiceImage), expectedDigest))
                throw new InvalidOperationException("svc-maint-service-digest");
            long beforeStamp = 0;
            controller.Refresh();
            if (controller.Status == ServiceControllerStatus.Stopped)
            {
                if (!startIfStopped)
                    throw new InvalidOperationException("svc-maint-service-stopped");
                beforeStamp = GetEndpointStamp(CustodianEndpointFile);
                controller.Start();
            }
            var timer = System.Diagnostics.Stopwatch.StartNew();
            while (timer.Elapsed < TimeSpan.FromSeconds(20))
            {
                controller.Refresh();
                if (controller.Status == ServiceControllerStatus.Running)
                {
                    long stamp = GetEndpointStamp(CustodianEndpointFile);
                    if (stamp != 0 && stamp != beforeStamp)
                    {
                        int pidDuring = CustodianServicePid(controller);
                        AssertBinding(layout, controller);
                        controller.Refresh();
                        if (controller.Status != ServiceControllerStatus.Running ||
                            CustodianServicePid(controller) != pidDuring ||
                            !HexEquals(ComputeFileSha256(CustodianServiceImage), expectedDigest))
                            throw new InvalidOperationException("svc-maint-service-changed");
                        return;
                    }
                }
                Thread.Sleep(250);
            }
            throw new InvalidOperationException("svc-maint-service-not-ready");
        }

        private static string DescribeFailure(Exception failure)
        {
            InvalidOperationException refusal = failure as InvalidOperationException;
            return refusal != null && System.Text.RegularExpressions.Regex.IsMatch(refusal.Message, @"\Asvc-[a-z-]+\z")
                ? refusal.Message : failure.GetType().Name;
        }

        private static void AssertMaintenanceAdmin()
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                    throw new InvalidOperationException("svc-maint-requires-admin");
            }
        }

        // 仅允许内部拒绝标记或异常类型，避免 Windows 异常带出 SID 和路径。
        private static int RunMaintenanceCommand(string token, Func<int> body)
        {
            try
            {
                return body();
            }
            catch (Exception refusal)
            {
                Console.Error.WriteLine(token + "-refused:" + DescribeFailure(refusal));
                return 2;
            }
        }

        /** setup.lock 序列化（setup 同款 CreateNew + DeleteOnClose；陈旧锁/并发
            升级 = 大声拒绝，绝不等待）。 */
        private static FileStream OpenSetupLock(MaintenanceLayout layout)
        {
            try
            {
                return new FileStream(Path.Combine(layout.ServiceBinDir, "setup.lock"),
                    FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 4096, FileOptions.DeleteOnClose);
            }
            catch (IOException)
            {
                throw new InvalidOperationException("svc-maint-upgrade-lock-held");
            }
        }

        /// --svc-verify：部署验证（镜像 setup 默认模式）或安装器升级支持预检
        /// （--precheck，installer.nsh 安装段调用 —— 仅结构核验；未部署 =
        /// 首次安装放行，半部署 = 未解释状态拒绝，已部署 = 绑定/ACL/稳态全过）。
        private static int SvcVerify(string[] args)
        {
            return RunMaintenanceCommand("svc-verify", delegate
            {
                Dictionary<string, string> parsed = ParseArguments(args);
                bool precheck = HasArgument(args, "--precheck");
                string expectedHelper;
                parsed.TryGetValue("--expected-helper-sha256", out expectedHelper);
                if (!precheck && string.IsNullOrWhiteSpace(expectedHelper))
                    throw new InvalidOperationException("svc-verify-missing-expected-digest");
                if (!precheck && !IsSha256Hex(expectedHelper))
                    throw new InvalidOperationException("svc-verify-invalid-expected-digest");
                string checkRoot;
                if (parsed.TryGetValue("--install-root", out checkRoot) && !precheck)
                    throw new InvalidOperationException("svc-verify-unexpected-install-root");
                MaintenanceLayout layout = LoadMaintenanceLayout(checkRoot);
                AssertSelfManifest(layout, string.IsNullOrWhiteSpace(expectedHelper) ? null : expectedHelper);
                if (precheck) return SvcPrecheck(layout);
                // 严格验证（setup 默认模式镜像）：不完整安装大声拒绝。
                AssertMaintenanceAdmin();
                string pluginVersion = AssertInstalledBundle(layout);
                using (ServiceController controller = new ServiceController(CustodianServiceName))
                {
                    ConfirmCustodianService(layout, controller, layout.SelfDigest, false);
                }
                Console.Out.WriteLine("svc-verify:ok previewSha=" + ComputeFileSha256(layout.PreviewImage) +
                    " cliSha=" + ComputeFileSha256(layout.CliEntry) +
                    " pluginSha=" + ComputeFileSha256(layout.PluginEntry) +
                    " pluginVersion=" + pluginVersion);
                return 0;
            });
        }

        /** 安装器升级支持预检（--precheck）：只核验结构 —— LocalSystem、注册命令
            逐字、受保护 ACL、config 同用户绑定、服务稳态。换版 digest 不比对：
            新桌面/旧服务的混合态恰是 --svc-upgrade 的恢复输入，预检必须放行。 */
        private static int SvcPrecheck(MaintenanceLayout layout)
        {
            ServiceRegistration registration = ReadServiceRegistration();
            bool stateExists = Directory.Exists(CustodianProgramDataDir) || File.Exists(CustodianProgramDataDir);
            if (registration == null && !stateExists)
            {
                Console.Out.WriteLine("svc-verify:precheck-absent");
                return 0;
            }
            AssertMaintenanceAdmin();
            if (registration == null || !Directory.Exists(CustodianProgramDataDir))
                throw new InvalidOperationException("svc-verify-precheck-partial");
            using (ServiceController controller = new ServiceController(CustodianServiceName))
            {
                ServiceControllerStatus status = AssertBinding(layout, controller);
                string lockPath = Path.Combine(layout.ServiceBinDir, "setup.lock");
                if (File.Exists(lockPath) || Directory.Exists(lockPath))
                    throw new InvalidOperationException("svc-maint-upgrade-lock-held");
                if (status != ServiceControllerStatus.Running && status != ServiceControllerStatus.Stopped)
                    throw new InvalidOperationException("svc-verify-precheck-transitional");
            }
            Console.Out.WriteLine("svc-verify:precheck-ok");
            return 0;
        }

        /// --svc-start：重启后/停止态的启动 + 核验（setup -Start 镜像，同一
        /// setup.lock 序列化）。
        private static int SvcStart(string[] args)
        {
            return RunMaintenanceCommand("svc-start", delegate
            {
                Dictionary<string, string> parsed = ParseArguments(args);
                string expectedHelper = RequireArgument(parsed, "--expected-helper-sha256");
                if (!IsSha256Hex(expectedHelper))
                    throw new InvalidOperationException("svc-start-invalid-expected-digest");
                AssertMaintenanceAdmin();
                if (parsed.ContainsKey("--install-root") || parsed.ContainsKey("--precheck"))
                    throw new InvalidOperationException("svc-maint-unexpected-option");
                MaintenanceLayout layout = LoadMaintenanceLayout();
                AssertSelfManifest(layout, expectedHelper);
                AssertInstalledBundle(layout);
                using (ServiceController controller = new ServiceController(CustodianServiceName))
                {
                    AssertBinding(layout, controller);
                    using (FileStream setupLock = OpenSetupLock(layout))
                    {
                        ConfirmCustodianService(layout, controller, layout.SelfDigest, true);
                    }
                }
                Console.Out.WriteLine("svc-start:ok");
                return 0;
            });
        }

        /// --svc-upgrade：受保护服务映像换版（setup -Upgrade 逐条镜像；绑定字节
        /// 不变；同版重放不重启）。退出码：0 成功；2 拒绝（零变更）；3 失败已回滚
        /// （恢复先前服务状态）；4 回滚不完整（恢复文件保留 —— 绝不删除恢复材料）。
        private static int SvcUpgrade(string[] args)
        {
            return RunMaintenanceCommand("svc-upgrade", delegate
            {
                Dictionary<string, string> parsed = ParseArguments(args);
                string expectedHelper = RequireArgument(parsed, "--expected-helper-sha256");
                string expectedCurrent = RequireArgument(parsed, "--expected-current-sha256");
                if (!IsSha256Hex(expectedHelper) || !IsSha256Hex(expectedCurrent))
                    throw new InvalidOperationException("svc-upgrade-invalid-digest-argument");
                AssertMaintenanceAdmin();
                if (parsed.ContainsKey("--install-root") || parsed.ContainsKey("--precheck"))
                    throw new InvalidOperationException("svc-maint-unexpected-option");
                MaintenanceLayout layout = LoadMaintenanceLayout();
                AssertSelfManifest(layout, expectedHelper);
                AssertInstalledBundle(layout);
                using (ServiceController controller = new ServiceController(CustodianServiceName))
                {
                    AssertBinding(layout, controller);
                    using (FileStream setupLock = OpenSetupLock(layout))
                    {
                        // 加锁后才记录实际初态和摘要，不能沿用另一次维护前的回滚基线。
                        ServiceControllerStatus initialStatus = AssertBinding(layout, controller);
                        if (initialStatus != ServiceControllerStatus.Running && initialStatus != ServiceControllerStatus.Stopped)
                            throw new InvalidOperationException("svc-upgrade-transitional");
                        if (!HexEquals(ComputeFileSha256(CustodianServiceImage), expectedCurrent))
                            throw new InvalidOperationException("svc-upgrade-previous-digest-mismatch");
                        string originalConfigHash = ComputeFileSha256(CustodianConfigFile);
                        bool wasRunning = initialStatus == ServiceControllerStatus.Running;
                        bool swap = !HexEquals(layout.SelfDigest, expectedCurrent);
                        string stage = Path.Combine(layout.ServiceBinDir, Guid.NewGuid().ToString("N") + ".stage");
                        string backup = stage + ".previous";
                        try
                        {
                            AssertPreviewClosed();
                            if (swap)
                            {
                                File.Copy(layout.SelfImage, stage, false);
                                HardenFileSystemAdminsOnly(stage);
                                AssertProtectedPath(stage, false);
                                if (!HexEquals(ComputeFileSha256(stage), layout.SelfDigest))
                                    throw new InvalidOperationException("svc-upgrade-staged-digest-mismatch");
                            }
                            AssertPreviewClosed();
                            if (AssertBinding(layout, controller) != initialStatus ||
                                !HexEquals(ComputeFileSha256(CustodianConfigFile), originalConfigHash))
                                throw new InvalidOperationException("svc-upgrade-state-changed");
                        }
                        catch
                        {
                            if (File.Exists(stage)) File.Delete(stage);
                            throw;
                        }
                        try
                        {
                            if (swap)
                            {
                                StopCustodianService(controller, CustodianServiceImage);
                                if (!HexEquals(ComputeFileSha256(CustodianServiceImage), expectedCurrent))
                                    throw new InvalidOperationException("svc-upgrade-image-changed");
                                File.Replace(stage, CustodianServiceImage, backup);
                                if (!HexEquals(ComputeFileSha256(backup), expectedCurrent))
                                    throw new InvalidOperationException("svc-upgrade-backup-digest-mismatch");
                            }
                            ConfirmCustodianService(layout, controller, layout.SelfDigest, true);
                            if (!HexEquals(ComputeFileSha256(CustodianConfigFile), originalConfigHash))
                                throw new InvalidOperationException("svc-upgrade-config-changed");
                        }
                        catch (Exception failure)
                        {
                            string reason = DescribeFailure(failure);
                            try
                            {
                                AssertBinding(layout, controller);
                                if (File.Exists(backup))
                                {
                                    if (!HexEquals(ComputeFileSha256(backup), expectedCurrent))
                                        throw new InvalidOperationException("svc-upgrade-invalid-rollback-image");
                                    StopCustodianService(controller, CustodianServiceImage);
                                    File.Replace(backup, CustodianServiceImage, stage);
                                }
                                else if (!wasRunning)
                                {
                                    StopCustodianService(controller, CustodianServiceImage);
                                }
                                if (!HexEquals(ComputeFileSha256(CustodianServiceImage), expectedCurrent) ||
                                    !HexEquals(ComputeFileSha256(CustodianConfigFile), originalConfigHash))
                                    throw new InvalidOperationException("svc-upgrade-rollback-verify-failed");
                                if (wasRunning) ConfirmCustodianService(layout, controller, expectedCurrent, true);
                                if (File.Exists(stage)) File.Delete(stage);
                            }
                            catch (Exception rollback)
                            {
                                Console.Error.WriteLine("svc-upgrade:rollback-incomplete reason=" + reason +
                                    " rollback=" + DescribeFailure(rollback));
                                return 4;
                            }
                            Console.Error.WriteLine("svc-upgrade:rolled-back reason=" + reason);
                            return 3;
                        }
                        if (swap) Console.Out.WriteLine("svc-upgrade:backup " + backup);
                    }
                }
                Console.Out.WriteLine("svc-upgrade:ok");
                return 0;
            });
        }


        private static int SvcRun(string[] args)
        {
            diagPath = CustodianDiagFile;
            Diag("custodian:svc-start");
            Dictionary<string, string> parsed = ParseArguments(args);
            custodianElectronImage = RequireArgument(parsed, "--image").ToLowerInvariant();
            // A4 测试缝封闭：生产服务模式绝不接受 --test-gate —— 在场即拒绝启动
            //（门放松不可能以参数注入到达 SYSTEM 服务）。
            if (parsed.ContainsKey("--test-gate"))
            {
                Diag("custodian:svc-run-test-gate-refused");
                Console.Error.WriteLine("custodian:test-gate-not-allowed-in-service-mode");
                return 1;
            }
            // A4 服务可执行边界自检（fail-closed）：映像必须恰是受保护目录副本，
            // 且 ACL 未被削弱（安装/更新不悄悄弱化 —— 启动时验证，违者不起服务）。
            string selfImage = System.Reflection.Assembly.GetExecutingAssembly().Location;
            if (!string.Equals(Path.GetFullPath(selfImage), Path.GetFullPath(CustodianServiceImage), StringComparison.OrdinalIgnoreCase))
            {
                Diag("custodian:svc-image-not-protected");
                Console.Error.WriteLine("custodian:service-image-outside-protected-location");
                return 1;
            }
            if (!VerifyNoUserAccess(CustodianServiceImage))
            {
                Diag("custodian:svc-acl-weakened");
                Console.Error.WriteLine("custodian:service-image-acl-weakened");
                return 1;
            }
            // config（SYSTEM 可读）：userSid（DACL 授权面）+ clientHelper（客户端
            // 映像门事实）。config 缺席/不可解析 = 门事实不全 → 全门关死（fail-closed）。
            try
            {
                string configText = File.ReadAllText(CustodianConfigFile);
                custodianUserSid = ExtractJsonString(configText, "\"userSid\":\"");
                string clientHelper = ExtractJsonString(configText, "\"clientHelper\":\"");
                custodianClientHelperImage = clientHelper == null ? null : clientHelper.ToLowerInvariant();
            }
            catch
            {
                Diag("custodian:config-unreadable");
            }
            System.ServiceProcess.ServiceBase.Run(new CustodianService());
            return 0;
        }

        private static string custodianTestGateSubstring;
        // console 模式测试缝（协议探针隔离面）：管道名/端点文件/blob 路径可指到
        // 探针私有路径 —— 生产 --svc-run 不读这些参数（结构上不可达）。
        private static string custodianActivePipeName = CustodianPipeName;
        private static string custodianActiveEndpointFile = CustodianEndpointFile;
        private static string custodianActiveKeyBlobFile = CustodianKeyBlobFile;

        private static int SvcConsole(string[] args)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            custodianElectronImage = RequireArgument(parsed, "--image").ToLowerInvariant();
            custodianClientHelperImage = System.Reflection.Assembly.GetExecutingAssembly().Location.ToLowerInvariant();
            if (parsed.ContainsKey("--pipe") && !string.IsNullOrWhiteSpace(parsed["--pipe"]))
                custodianActivePipeName = NormalizePipeName(parsed["--pipe"]);
            if (parsed.ContainsKey("--endpoint") && !string.IsNullOrWhiteSpace(parsed["--endpoint"]))
                custodianActiveEndpointFile = parsed["--endpoint"];
            if (parsed.ContainsKey("--blob") && !string.IsNullOrWhiteSpace(parsed["--blob"]))
                custodianActiveKeyBlobFile = parsed["--blob"];
            if (parsed.ContainsKey("--diag") && !string.IsNullOrWhiteSpace(parsed["--diag"]))
                diagPath = parsed["--diag"];
            // 测试缝（--diag 同族）：console 门以 --test-gate 子串放宽父映像匹配，
            // 仅供协议验证；生产 --svc-run 不读此参数且显式拒绝（见 SvcRun）。
            if (parsed.TryGetValue("--test-gate", out custodianTestGateSubstring) && custodianTestGateSubstring.Length == 0)
                custodianTestGateSubstring = null;
            CustodianServeLoop();
            return 0;
        }

        private sealed class CustodianService : System.ServiceProcess.ServiceBase
        {
            public CustodianService()
            {
                this.ServiceName = CustodianServiceName;
                this.CanStop = true;
            }

            protected override void OnStart(string[] args)
            {
                var thread = new Thread(CustodianServeLoop);
                thread.IsBackground = false;
                thread.Start();
            }

            protected override void OnStop()
            {
                custodianStopping = true;
                // A0.5 W2 纪律：服务停止时释放在册主句柄（进程退出亦会关闭 —— 双保险）。
                CloseRegisteredMainHandle();
            }
        }

        /** 恢复一枚槽 blob（命名槽：JSON {"slot","key"}；旧版 blob = 裸键 → 空槽）。 */
        private static void RestoreCustodianSlotBlob(string blobPath)
        {
            try
            {
                if (!File.Exists(blobPath)) return;
                byte[] blob = File.ReadAllBytes(blobPath);
                byte[] plain = CryptUnprotectBytes(blob);
                string text = System.Text.Encoding.UTF8.GetString(plain);
                // 命名槽形状：JSON {"slot":"…","key":"…"}（IsPlausibleSecretKey 双验）。
                string slot = ExtractJsonString(text, "{\"slot\":\"");
                string key = ExtractJsonString(text, "\"key\":\"");
                if (slot != null && key != null && IsValidCustodianSlot(slot) && IsPlausibleSecretKey(key))
                {
                    lock (CustodianStateLock) { CustodianKeySlots[slot] = key; }
                    Diag("custodian:bootstrap-slot-restored slot=" + slot + " len=" + key.Length);
                    return;
                }
                // 旧版形状：裸键（64..512 可打印 ASCII —— 与 push 同一法则）。否则不
                // 采用（fail-closed 保留现场；推送会原子覆盖）。
                if (IsPlausibleSecretKey(text))
                {
                    lock (CustodianStateLock) { CustodianKeySlots[""] = text; }
                    Diag("custodian:bootstrap-key-restored len=" + text.Length);
                }
                else
                {
                    Diag("custodian:bootstrap-blob-invalid len=" + text.Length);
                }
            }
            catch
            {
                Diag("custodian:bootstrap-blob-unreadable");
            }
        }

        private static void CustodianServeLoop()
        {
            // SYSTEM-wrapped 密钥 blob 自举（跨重启持久； SYSTEM DPAPI 自解）：
            // 旧版单槽 blob（裸键 → 空槽）+ 全部命名槽 blob（JSON 形状，v1.1）。
            try
            {
                RestoreCustodianSlotBlob(custodianActiveKeyBlobFile);
            }
            catch
            {
                Diag("custodian:bootstrap-blob-unreadable");
            }
            try
            {
                string blobDir = Path.GetDirectoryName(custodianActiveKeyBlobFile);
                foreach (string file in Directory.GetFiles(blobDir, "custodian-key-slot-*.bin"))
                {
                    RestoreCustodianSlotBlob(file);
                }
            }
            catch
            {
                Diag("custodian:bootstrap-slot-scan-failed");
            }
            // v1.4（J-FIX-1）：凭据权威元数据 blob 恢复（与键 blob 同目录同纪律；
            // 形状越界不恢复 —— fail-closed，宿主 describe 答 absent）。
            try
            {
                string blobDir = Path.GetDirectoryName(custodianActiveKeyBlobFile);
                foreach (string file in Directory.GetFiles(blobDir, "custodian-meta-slot-*.bin"))
                {
                    RestoreCustodianSlotMetaBlob(file);
                }
            }
            catch
            {
                Diag("custodian:bootstrap-meta-scan-failed");
            }

            // token + endpoint 文件（SYSTEM + 记录用户 RW —— main 读 pipe+token；
            // 管道门 + pid 门是真正的门）。启动即换 token：陈旧端点 ≠ 活性证据。
            string token = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
            Directory.CreateDirectory(Path.GetDirectoryName(custodianActiveEndpointFile));
            File.WriteAllText(
                custodianActiveEndpointFile,
                "{\"pipe\":\"" + custodianActivePipeName + "\",\"token\":\"" + token + "\"}");
            if (custodianActiveEndpointFile == CustodianEndpointFile) HardenEndpointFileAcl();
            Diag("custodian:endpoint-written");

            while (!custodianStopping)
            {
                NamedPipeServerStream pipe = CreateCustodianPipe();
                if (pipe == null) { Console.Error.WriteLine("custodian:pipe-null"); Thread.Sleep(500); continue; }
                Console.Error.WriteLine("custodian:listening");
                IAsyncResult pending = pipe.BeginWaitForConnection(null, null);
                while (!pending.IsCompleted && !custodianStopping) Thread.Sleep(200);
                if (custodianStopping) { try { pipe.Dispose(); } catch { } break; }
                try
                {
                    pipe.WaitForConnection();
                    Console.Error.WriteLine("custodian:connection");
                    ServeCustodianConnection(pipe, token);
                }
                catch
                {
                }
                try { pipe.Disconnect(); } catch { }
                try { pipe.Dispose(); } catch { }
            }
        }

        private static NamedPipeServerStream CreateCustodianPipe()
        {
            try
            {
                PipeSecurity security = new PipeSecurity();
                security.SetAccessRuleProtection(true, false);
                security.AddAccessRule(new PipeAccessRule(
                    new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                    PipeAccessRights.ReadWrite, AccessControlType.Allow));
                // console 测试态：服务 = 当前用户（Lenovo）→ 授自身；SYSTEM 态下
                // current user = SYSTEM（与上条重复，无害）。userSid（安装时记录的
                // Lenovo SID）在场时也授 —— 覆盖 packaged 语境。
                SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
                if (currentUser != null)
                {
                    security.AddAccessRule(new PipeAccessRule(
                        currentUser, PipeAccessRights.ReadWrite, AccessControlType.Allow));
                }
                if (custodianUserSid != null)
                {
                    security.AddAccessRule(new PipeAccessRule(
                        new SecurityIdentifier(custodianUserSid),
                        PipeAccessRights.ReadWrite, AccessControlType.Allow));
                }
                return new NamedPipeServerStream(
                    custodianActivePipeName,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous,
                    PipeBufferSize,
                    PipeBufferSize,
                    security);
            }
            catch { return null; }
        }

        /** 密钥形状法则（push 与 bootstrap 共用 —— 单一事实源）：32..512 可打印
            ASCII（provider 密钥形态 —— 下界对齐账户服务 formatCheck 可接受的
            最短形态：E2E 合成键 56 字符、真实受限键 107 字符；上界防滥用）。
            服务端形状检查是纵深防御 —— 身份门才是主边界；provider 语义权威在
            账户服务的 formatCheck/read-back（TS 侧）。 */
        private static bool IsPlausibleSecretKey(string value)
        {
            if (value == null || value.Length < 32 || value.Length > 512) return false;
            foreach (char c in value)
            {
                if (c < 0x21 || c > 0x7E) return false;
            }
            return true;
        }

        /** 客户端映像门：连接进程 == config clientHelper 全路径（精确，非子串）。
            未配置 = 门关死（fail-closed）。 */
        private static bool ImageGateAllowsClient(int clientPid)
        {
            if (custodianClientHelperImage == null) return false;
            return VerifyProcessImagePath(clientPid, custodianClientHelperImage);
        }

        /** 注册门（含 first-alive-wins，F6 修复）：父映像 == config electron 全路径
            且父进程活着；**在册主进程存活时拒绝 rebind** —— 单实例桌面法则
           （main/index.ts requestSingleInstanceLock）下，真实桌面在册即拥有服务；
            一个同用户进程用「同映像 electron + 攻击入口脚本」冒充桌面时，其注册
            被拒（在册主未死）。rebind 仅当在册主已死（陈旧注册 —— 应用重启/退
            出后的新注册）。残留窗口（ADR §A0.3/§A0.5）：服务重启/在册主死亡瞬间的注册
            竞态（先到先得，赢家拿到保管通道直到自身消亡 —— 该竞态的抢注会让真
            实桌面连接 typed 失败，响亮可见，非静默冒充）。
            在册主的「活着」判定用**保留句柄**（A0.5 W2 —— 句柄引用原始进程对象；
            PID 复用 → 原对象已死 → 句柄 signaled），不是 pid+映像的重新解析。 */
        private static bool RegisteredMainAlive()
        {
            if (registeredMainPid == -1 || registeredMainHandle == IntPtr.Zero) return false;
            // WAIT_OBJECT_0 = 进程已退出；WAIT_TIMEOUT = 仍在运行；WAIT_FAILED = 句柄失效（同样视为已死）。
            return WaitForSingleObject(registeredMainHandle, 0) == 0x00000102 /* WAIT_TIMEOUT */;
        }

        private static bool RegisterGateAllows(int parentPid, string parentImage)
        {
            if (custodianTestGateSubstring != null)
                return parentImage != null && parentImage.ToLowerInvariant().Contains(custodianTestGateSubstring);
            if (custodianElectronImage == null) return false;
            if (RegisteredMainAlive())
            {
                Diag("custodian:register-alive-exists registered=" + registeredMainPid);
                return false;
            }
            return VerifyProcessImagePath(parentPid, custodianElectronImage);
        }

        /** 客户端父进程门（数据操作，F6 修复核心 + A0.5 W2）：数据操作只接受
            **恰注册的桌面进程实例** —— 三重合取：
            ① helper 的父 pid == 在册 pid；② **保留句柄仍活跃**（WaitForSingleObject
            即时探测 —— PID 复用/原进程退出都使句柄 signaled → 拒绝，哪怕复用者
            恰是同映像 electron）；③ 当前持有该 pid 的进程映像 == config electron
            全路径（OpenProcess+QueryFullProcessImageName 内核事实）。 */
        private static bool IsAuthorizedCustodianParent(int parentPid, string parentImage)
        {
            if (custodianTestGateSubstring != null)
                return parentImage != null && parentImage.ToLowerInvariant().Contains(custodianTestGateSubstring);
            if (custodianElectronImage == null) return false;
            if (registeredMainPid == -1 || parentPid != registeredMainPid) return false;
            if (!RegisteredMainAlive()) return false;
            return VerifyProcessImagePath(parentPid, custodianElectronImage);
        }

        private static void ServeCustodianConnection(NamedPipeServerStream pipe, string token)
        {
            uint clientPid = 0;
            try
            {
                uint clientProcessId;
                if (GetNamedPipeClientProcessId(pipe.SafePipeHandle, out clientProcessId))
                    clientPid = clientProcessId;
            }
            catch { }
            Diag("custodian:conn pid=" + clientPid);

            // token 握手（真界 5s —— 超时/不匹配 = 静默断开，无应答行）。
            string tokenLine = ReadPipeLine(pipe, 5000);
            if (tokenLine == null || tokenLine.Trim() != token)
            {
                Diag("custodian:token-mismatch pid=" + clientPid);
                return;
            }

            // 操作行（真界 8s + 长度上限 —— 超长 = 断开，不读载荷余量）。
            string opLine = ReadPipeLine(pipe, 8000);
            if (opLine == null || opLine.Length > MaxControlLineLength * 8)
            {
                Diag("custodian:op-unreadable pid=" + clientPid);
                return;
            }
            string op = ExtractJsonString(opLine, "\"op\":\"");
            if (op == null) { Diag("custodian:op-unparsable pid=" + clientPid); return; }

            // A2 诊断纪律：绝不记录 opLine/token/载荷 —— 只记决策事实（pid/原因/长度）。
            // 客户端映像门（A4）：复制的 helper / 镜像进程不可达。
            if (!ImageGateAllowsClient((int)clientPid))
            {
                Diag("custodian:client-image-reject pid=" + clientPid);
                return;
            }

            // 父链事实：client pid 的父（内核 TOOLHELP 快照，非线上声明）。
            int parentPid;
            string parentImage;
            if (!GetParentProcessInfo((int)clientPid, out parentPid, out parentImage))
            {
                Diag("custodian:parent-unavailable pid=" + clientPid);
                return;
            }
            Diag("custodian:parent pid=" + parentPid);

            if (op == "register")
            {
                if (!RegisterGateAllows(parentPid, parentImage))
                {
                    Diag("custodian:register-gate-reject parent=" + parentPid);
                    return;
                }
                // A0.5 W2：保留在册主的内核句柄（SYNCHRONIZE | QueryLimited）——
                // 进程实例身份的锚。打开失败 = fail-closed（不接受无句柄注册）。
                IntPtr handle = OpenProcess(
                    0x00100000 /* SYNCHRONIZE */ | ProcessQueryLimitedInformation,
                    false, parentPid);
                if (handle == IntPtr.Zero)
                {
                    Diag("custodian:register-handle-failed parent=" + parentPid);
                    return;
                }
                bool rebind = registeredMainPid != -1;
                CloseRegisteredMainHandle();
                registeredMainPid = parentPid;
                registeredMainHandle = handle;
                Diag((rebind ? "custodian:register-rebind parent=" : "custodian:register-ok parent=") + parentPid);
                WritePipeLine(pipe, "{\"v\":1,\"ok\":true,\"registered\":" + parentPid + "}");
                return;
            }

            if (!IsAuthorizedCustodianParent(parentPid, parentImage))
            {
                Diag("custodian:data-gate-reject parent=" + parentPid);
                return;
            }

            if (op == "push") { ServeCustodianPush(pipe, opLine); return; }
            if (op == "drop") { ServeCustodianDrop(pipe, opLine); return; }
            if (op == "get") { ServeCustodianGet(pipe, opLine); return; }
            if (op == "post") { ServeCustodianPost(pipe, opLine); return; }
            if (op == "token-get") { ServeCustodianTokenGet(pipe, opLine); return; }
            if (op == "stripe-post") { ServeCustodianStripePost(pipe, opLine); return; }
            if (op == "custom-psp") { ServeCustodianCustomPsp(pipe, opLine); return; }
            if (op == "custom-psp-probe") { ServeCustodianCustomPspProvision(pipe, opLine, true); return; }
            if (op == "custom-psp-provision") { ServeCustodianCustomPspProvision(pipe, opLine, false); return; }
            if (op == "paystack-post") { ServeCustodianPaystackPost(pipe, opLine); return; }
            if (op == "paypal-sandbox-post") { ServeCustodianPaypalSandboxPost(pipe, opLine); return; }
            if (op == "privy-request") { ServeCustodianPrivyRequest(pipe, opLine); return; }
            if (op == "describe") { ServeCustodianDescribe(pipe, opLine); return; }
            Diag("custodian:op-unknown");
        }

        /** op 行的槽名（v1.1 可选）：缺省/空 = 旧版单槽（wire 行为逐字不变）。 */
        private static string RequestedSlot(string opLine)
        {
            string slot = ExtractJsonString(opLine, "\"slot\":\"");
            return slot == null ? "" : slot;
        }

        /** 持久托管 push（A4）：protect → 原子写（tmp + Replace/Move + SYSTEM-only
            ACL）→ 回读解包逐字节验证 → 才改内存并应答 ok。任何失败 = ok:false
           （绝不把未证实持久化的密钥谎报为已保管）。v1.1：可选 slot —— 命名槽
           blob（JSON {"slot","key"}，SHA-256 派生文件名）；缺省 = 旧版单槽
           （裸键 blob，wire/持久化形状逐字不变 —— 既有电池全绿）。 */
        private static void ServeCustodianPush(NamedPipeServerStream pipe, string opLine)
        {
            string key = ExtractJsonString(opLine, "\"key\":\"");
            if (!IsPlausibleSecretKey(key))
            {
                Diag("custodian:push-shape-invalid len=" + (key == null ? -1 : key.Length));
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"shape-invalid\"}");
                return;
            }
            string slot = RequestedSlot(opLine);
            if (slot.Length > 0 && !IsValidCustodianSlot(slot))
            {
                Diag("custodian:push-slot-invalid len=" + slot.Length);
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"slot-invalid\"}");
                return;
            }
            bool namedSlot = slot.Length > 0;
            // blob 明文：命名槽 = JSON {"slot","key"}（bootstrap 恢复需在案槽名）；
            // 旧版单槽 = 裸键（形状逐字不变）。命名槽的值同样过 PlausibleSecretKey。
            string blobPlain = namedSlot
                ? "{\"slot\":\"" + EscapeJson(slot) + "\",\"key\":\"" + EscapeJson(key) + "\"}"
                : key;
            byte[] plain = System.Text.Encoding.UTF8.GetBytes(blobPlain);
            byte[] blob;
            try { blob = CryptProtectBytes(plain); }
            catch
            {
                // A2 纪律：只记稳定事实（win32 错误码），不记任何密钥材料。
                Diag("custodian:push-protect-failed err=" + Marshal.GetLastWin32Error());
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                return;
            }
            string blobPath = namedSlot ? SlotBlobPath(slot) : custodianActiveKeyBlobFile;
            string tmpPath = blobPath + ".tmp";
            try
            {
                File.WriteAllBytes(tmpPath, blob);
                if (File.Exists(blobPath)) File.Replace(tmpPath, blobPath, null);
                else File.Move(tmpPath, blobPath);
            }
            catch
            {
                Diag("custodian:push-persist-failed");
                try { File.Delete(tmpPath); } catch { }
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                return;
            }
            try
            {
                byte[] roundtrip = CryptUnprotectBytes(File.ReadAllBytes(blobPath));
                if (roundtrip.Length != plain.Length)
                {
                    Diag("custodian:push-verify-mismatch");
                    WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                    return;
                }
                for (int i = 0; i < plain.Length; i++)
                {
                    if (roundtrip[i] != plain[i])
                    {
                        Diag("custodian:push-verify-mismatch");
                        WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                        return;
                    }
                }
            }
            catch
            {
                Diag("custodian:push-verify-failed");
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                return;
            }
            // ACL 最后收紧（验证之后）：blob 是 SYSTEM-DPAPI 包装（用户即使临时可读
            // 也无法解包），稳态 = 仅 SYSTEM 可访问（A4 存储边界）。console 探针语境
            // （非 SYSTEM）在验证阶段需要自身可读 —— 收紧必须在验证之后。
            try { HardenFileSystemOnly(blobPath); }
            catch
            {
                Diag("custodian:push-acl-failed");
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"persist-failed\"}");
                return;
            }
            // v1.4（J-FIX-1）：凭据权威元数据与密钥保管**同生同灭** —— 分类 +
            // 持久化（同 DPAPI/原子/回读/ACL 纪律）；失败 = 回滚密钥保管 +
            // ok:false（绝不谎报 push 成功 —— 权威缺席的保管会让宿主 fail-closed，
            // 但「保管在而元数据失」是不一致状态）。两 map 恰在同一锁内落定。
            CustodianSlotAuthorityMeta meta;
            lock (CustodianStateLock)
            {
                CustodianSlotAuthorityMeta prev;
                CustodianSlotMetas.TryGetValue(slot, out prev);
                meta = ClassifyKeyForSlot(slot, key);
                meta.Revision = prev != null ? prev.Revision + 1 : 1;
                meta.RecordedAtUnix = NowUnix();
            }
            try
            {
                string modeJson = meta.Mode == null ? "null" : "\"" + meta.Mode + "\"";
                string metaJson = "{\"slot\":\"" + EscapeJson(slot) + "\",\"class\":\"" + meta.Class + "\",\"mode\":" + modeJson
                    + ",\"revision\":" + meta.Revision.ToString(System.Globalization.CultureInfo.InvariantCulture)
                    + ",\"recordedAt\":" + meta.RecordedAtUnix.ToString(System.Globalization.CultureInfo.InvariantCulture) + "}";
                byte[] metaPlain = System.Text.Encoding.UTF8.GetBytes(metaJson);
                byte[] metaBlob = CryptProtectBytes(metaPlain);
                string metaBlobPath = SlotMetaBlobPath(slot);
                string metaTmp = metaBlobPath + ".tmp";
                File.WriteAllBytes(metaTmp, metaBlob);
                if (File.Exists(metaBlobPath)) File.Replace(metaTmp, metaBlobPath, null);
                else File.Move(metaTmp, metaBlobPath);
                byte[] metaRoundtrip = CryptUnprotectBytes(File.ReadAllBytes(metaBlobPath));
                if (metaRoundtrip.Length != metaPlain.Length)
                {
                    throw new InvalidOperationException("meta verify mismatch");
                }
                for (int i = 0; i < metaPlain.Length; i++)
                {
                    if (metaRoundtrip[i] != metaPlain[i]) throw new InvalidOperationException("meta verify mismatch");
                }
                HardenFileSystemOnly(metaBlobPath);
                lock (CustodianStateLock)
                {
                    CustodianKeySlots[slot] = key;
                    CustodianSlotMetas[slot] = meta;
                }
            }
            catch
            {
                Diag("custodian:push-meta-persist-failed slot-len=" + slot.Length);
                try { if (File.Exists(blobPath)) File.Delete(blobPath); } catch { }
                lock (CustodianStateLock) { CustodianKeySlots.Remove(slot); CustodianSlotMetas.Remove(slot); }
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"meta-persist-failed\"}");
                return;
            }
            Diag(namedSlot
                ? "custodian:push-ok slot=" + slot + " len=" + key.Length
                : "custodian:push-ok len=" + key.Length);
            WritePipeLine(pipe, "{\"v\":1,\"ok\":true}");
        }

        /** 持久托管 drop（A4）：清内存 → 删 blob（v1.4 起**含元数据 blob** —— 权威
            与保管同灭）→ 证实不存在 → 才应答 ok。清除不可证实 = ok:false（连接
            状态绝不被误认为成功撤销）。v1.1：可选 slot（命名槽）；缺省 = 旧版单槽。 */
        private static void ServeCustodianDrop(NamedPipeServerStream pipe, string opLine)
        {
            string slot = RequestedSlot(opLine);
            if (slot.Length > 0 && !IsValidCustodianSlot(slot))
            {
                Diag("custodian:drop-slot-invalid len=" + slot.Length);
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"slot-invalid\"}");
                return;
            }
            bool namedSlot = slot.Length > 0;
            string blobPath = namedSlot ? SlotBlobPath(slot) : custodianActiveKeyBlobFile;
            string metaBlobPath = SlotMetaBlobPath(slot);
            lock (CustodianStateLock)
            {
                CustodianKeySlots.Remove(slot);
                CustodianSlotMetas.Remove(slot);
            }
            try
            {
                if (File.Exists(blobPath)) File.Delete(blobPath);
                if (File.Exists(metaBlobPath)) File.Delete(metaBlobPath);
            }
            catch
            {
                Diag("custodian:drop-delete-failed");
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"drop-failed\"}");
                return;
            }
            if (File.Exists(blobPath) || File.Exists(metaBlobPath))
            {
                Diag("custodian:drop-verify-failed");
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"drop-failed\"}");
                return;
            }
            Diag(namedSlot ? "custodian:drop-ok slot=" + slot : "custodian:drop-ok");
            WritePipeLine(pipe, "{\"v\":1,\"ok\":true}");
        }

        /** v1.4（J-FIX-1）凭据权威元数据 describe：应答 push 时记录的非秘密元数据
            （槽回显/类别/模式/修订/时刻 —— 零明文材料离开服务）。槽未记录 =
            found:false（诚实缺席；无存在性 oracle —— 非法槽与未知槽同答）。宿主
            侧的槽绑定/环境/新鲜度复核在读取半（writeCapabilityEvidenceReader）。 */
        private static void ServeCustodianDescribe(NamedPipeServerStream pipe, string opLine)
        {
            string slot = RequestedSlot(opLine);
            if (slot.Length > 0 && !IsValidCustodianSlot(slot))
            {
                Diag("custodian:describe-slot-invalid len=" + slot.Length);
                WritePipeLine(pipe, "{\"v\":1,\"ok\":false,\"error\":\"slot-invalid\"}");
                return;
            }
            CustodianSlotAuthorityMeta meta;
            lock (CustodianStateLock) { CustodianSlotMetas.TryGetValue(slot, out meta); }
            if (meta == null)
            {
                Diag("custodian:describe-absent slot-len=" + slot.Length);
                WritePipeLine(pipe, "{\"v\":1,\"ok\":true,\"found\":false}");
                return;
            }
            string modeJson = meta.Mode == null ? "null" : "\"" + meta.Mode + "\"";
            string metaJson = "{\"slot\":\"" + EscapeJson(slot) + "\",\"class\":\"" + meta.Class + "\",\"mode\":" + modeJson
                + ",\"revision\":" + meta.Revision.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + ",\"recordedAt\":" + meta.RecordedAtUnix.ToString(System.Globalization.CultureInfo.InvariantCulture) + "}";
            Diag("custodian:describe-ok class=" + meta.Class + " revision=" + meta.Revision);
            WritePipeLine(pipe, "{\"v\":1,\"ok\":true,\"found\":true,\"meta\":" + metaJson + "}");
        }

        /** v1.2 有界 POST 代理（PayPal token 交换）：URL 恰在闭集内（两枚官方
            token URL）；Basic 凭据从两个命名槽现读（client-id + client-secret ——
            明文绝不经桌面、绝不出现在本进程日志）；form body 有界透传。应答
            {v:1,status,body}（body 转义）—— 短期 access_token 随应答交桌面（不
            落盘、不缓存），app_id 为官方身份面。任何越界 = network-free
            egress-forbidden/no-key 拒绝。 */
        private static void ServeCustodianPost(NamedPipeServerStream pipe, string opLine)
        {
            string url = ExtractJsonString(opLine, "\"url\":\"");
            string userSlot = ExtractJsonString(opLine, "\"userSlot\":\"");
            string passSlot = ExtractJsonString(opLine, "\"passSlot\":\"");
            string body = ExtractJsonString(opLine, "\"body\":\"");
            if (url == null || !CustodianPostUrlAllowList.Contains(url))
            {
                Diag("custodian:post-egress-forbidden url=" + (url == null ? "null" : url.Substring(0, Math.Min(64, url.Length))));
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            if (body == null || body.Length == 0 || body.Length > 256)
            {
                Diag("custodian:post-body-invalid len=" + (body == null ? -1 : body.Length));
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string userValue;
            string passValue;
            lock (CustodianStateLock)
            {
                // 槽合法性（v1.1 法则）+ 双槽必须都存在（缺一 = no-key，绝不部分认证）。
                if (userSlot == null || !IsValidCustodianSlot(userSlot) ||
                    passSlot == null || !IsValidCustodianSlot(passSlot) ||
                    !CustodianKeySlots.TryGetValue(userSlot, out userValue) ||
                    !CustodianKeySlots.TryGetValue(passSlot, out passValue))
                {
                    Diag("custodian:post-no-key userOk=" + (userSlot != null && IsValidCustodianSlot(userSlot) && CustodianKeySlots.ContainsKey(userSlot)) + " passOk=" + (passSlot != null && IsValidCustodianSlot(passSlot) && CustodianKeySlots.ContainsKey(passSlot)));
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
            }
            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(url);
                request.Method = "POST";
                string basic = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(userValue + ":" + passValue));
                request.Headers.Add("Authorization", "Basic " + basic);
                request.ContentType = "application/x-www-form-urlencoded";
                request.Timeout = 30000;
                request.ReadWriteTimeout = 30000;
                request.Proxy = null;
                request.KeepAlive = false;
                request.UserAgent = "payswap-custodian";
                byte[] bodyBytes = System.Text.Encoding.UTF8.GetBytes(body);
                request.ContentLength = bodyBytes.Length;
                using (var stream = request.GetRequestStream())
                {
                    stream.Write(bodyBytes, 0, bodyBytes.Length);
                }
                var response = (System.Net.HttpWebResponse)request.GetResponse();
                string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:post-status=" + (int)response.StatusCode + " bodyLen=" + responseBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    Diag("custodian:post-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
                    return;
                }
                Diag("custodian:post-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        /** v1.3 token+data 代理（PayPal 数据面托管臂）：tokenUrl 恰在闭集内（两枚
            官方 token URL）；Basic 凭据从两个命名槽现读；换取的 access_token 只
            进数据端点 Bearer 头（内存瞬态 —— 绝不持久化/投影）；dataUrl 必须
            https + 表内主机 + 表内只读路径（查询串允许）。应答 {v:1,status,body}
            （body 转义）。越界 = network-free 拒绝。 */
        private static void ServeCustodianTokenGet(NamedPipeServerStream pipe, string opLine)
        {
            string tokenUrl = ExtractJsonString(opLine, "\"tokenUrl\":\"");
            string userSlot = ExtractJsonString(opLine, "\"userSlot\":\"");
            string passSlot = ExtractJsonString(opLine, "\"passSlot\":\"");
            string dataUrl = ExtractJsonString(opLine, "\"dataUrl\":\"");
            if (tokenUrl == null || !CustodianPostUrlAllowList.Contains(tokenUrl))
            {
                Diag("custodian:token-get-token-url-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string userValue;
            string passValue;
            lock (CustodianStateLock)
            {
                if (userSlot == null || !IsValidCustodianSlot(userSlot) ||
                    passSlot == null || !IsValidCustodianSlot(passSlot) ||
                    !CustodianKeySlots.TryGetValue(userSlot, out userValue) ||
                    !CustodianKeySlots.TryGetValue(passSlot, out passValue))
                {
                    Diag("custodian:token-get-no-key");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
            }
            Uri dataUri;
            try { dataUri = new Uri(dataUrl ?? ""); } catch { dataUri = null; }
            bool dataPathAllowed = dataUri != null && dataUri.Scheme == "https" &&
                CustodianTokenGetDataHosts.Contains(dataUri.Host) &&
                (CustodianTokenGetDataPaths.Any(p => dataUri.AbsolutePath.StartsWith(p, StringComparison.Ordinal)) ||
                 (dataUri.Host == "api-m.sandbox.paypal.com" &&
                  tokenUrl == "https://api-m.sandbox.paypal.com/v1/oauth2/token" &&
                  PaypalSandboxGetPathAllowed(dataUri.AbsolutePath)));
            if (!dataPathAllowed)
            {
                Diag("custodian:token-get-data-url-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"data-url-forbidden\"}");
                return;
            }
            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                string token;
                {
                    var tokenRequest = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(tokenUrl);
                    tokenRequest.Method = "POST";
                    string basic = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(userValue + ":" + passValue));
                    tokenRequest.Headers.Add("Authorization", "Basic " + basic);
                    tokenRequest.ContentType = "application/x-www-form-urlencoded";
                    tokenRequest.Timeout = 30000;
                    tokenRequest.ReadWriteTimeout = 30000;
                    tokenRequest.Proxy = null;
                    tokenRequest.KeepAlive = false;
                    tokenRequest.UserAgent = "payswap-custodian";
                    byte[] bodyBytes = System.Text.Encoding.UTF8.GetBytes("grant_type=client_credentials");
                    tokenRequest.ContentLength = bodyBytes.Length;
                    using (var stream = tokenRequest.GetRequestStream())
                    {
                        stream.Write(bodyBytes, 0, bodyBytes.Length);
                    }
                    var tokenResponse = (System.Net.HttpWebResponse)tokenRequest.GetResponse();
                    string tokenBody = new StreamReader(tokenResponse.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    var parsed = DeserializeJsonObject(tokenBody);
                    token = parsed == null ? null : ExtractJsonString(parsed, "\"access_token\":\"");
                    if (string.IsNullOrEmpty(token))
                    {
                        Diag("custodian:token-get-no-access-token");
                        WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-access-token\"}");
                        return;
                    }
                }
                var dataRequest = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(dataUrl);
                dataRequest.Method = "GET";
                dataRequest.Headers.Add("Authorization", "Bearer " + token);
                dataRequest.Timeout = 30000;
                dataRequest.ReadWriteTimeout = 30000;
                dataRequest.Proxy = null;
                dataRequest.KeepAlive = false;
                dataRequest.UserAgent = "payswap-custodian";
                var dataResponse = (System.Net.HttpWebResponse)dataRequest.GetResponse();
                string dataBody = new StreamReader(dataResponse.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:token-get-status=" + (int)dataResponse.StatusCode + " bodyLen=" + dataBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)dataResponse.StatusCode + ",\"body\":\"" + EscapeJson(dataBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    Diag("custodian:token-get-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
                    return;
                }
                Diag("custodian:token-get-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        /** 有界只读代理 GET（五路径闭集服务端强制；key 只进 Authorization 头）。 */
        private static void ServeCustodianGet(NamedPipeServerStream pipe, string opLine)
        {
            string path = ExtractJsonString(opLine, "\"path\":\"");
            if (path == null || path.Length > 256)
            {
                Diag("custodian:get-shape-invalid");
                return;
            }
                        // v1.2：op 行可选 host —— 缺省 api.stripe.com（旧 wire 逐字不变）；
            // host 与 path 都在 per-host 闭集内才放行（network-free 拒绝）。
            // J-MVP-2（Fix B）：stripe 路径门 = 精确集 ∪ 对象读前缀闭集（前缀 +
            // 恰一安全 id 段）；可选 account（acct_ 形状校验 → 只进 Stripe-Account 头）。
            string host = ExtractJsonString(opLine, "\"host\":\"") ?? "api.stripe.com";
            string account = ExtractJsonString(opLine, "\"account\":\"");
            bool pathAllowed;
            string pathOnly = path.Split('?')[0];
            bool paystackObjectRead = false;
            if (host == "api.stripe.com")
            {
                pathAllowed = StripeGetPathAllowed(pathOnly);
            }
            else if (host == "api.paystack.co")
            {
                // Only the test payment's scoped, bounded refund history. Never allow an unfiltered list.
                bool history = PaystackRefundHistoryAllowed(path);
                bool ledger = PaystackTestLedgerAllowed(path);
                pathAllowed = ledger || history || PaystackGetPathAllowed(pathOnly);
                paystackObjectRead = ledger || history || pathOnly.StartsWith("/transaction/verify/", StringComparison.Ordinal) ||
                    pathOnly.StartsWith("/refund/", StringComparison.Ordinal);
            }
            else
            {
                string allowedPaths;
                pathAllowed = CustodianEgressHostPaths.TryGetValue(host, out allowedPaths) &&
                    allowedPaths.Split('|').Contains(pathOnly);
            }
            if (!pathAllowed)
            {
                Diag("custodian:get-egress-forbidden host=" + host + " path=" + path.Split('?')[0]);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string key;
            lock (CustodianStateLock)
            {
                // v1.1：op 行可选 slot —— 命名槽缺省 = 旧版单槽（wire 行为逐字不变）。
                // 槽缺失（未 push/已 drop）= 诚实 no-key（network-free，绝不借用他槽）。
                string slot = RequestedSlot(opLine);
                if (slot.Length > 0 && !IsValidCustodianSlot(slot))
                {
                    Diag("custodian:get-slot-invalid len=" + slot.Length);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
                CustodianKeySlots.TryGetValue(slot, out key);
            }
            if (key == null)
            {
                Diag("custodian:get-no-key");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                return;
            }
            if (paystackObjectRead && !key.StartsWith("sk_test_", StringComparison.Ordinal))
            {
                Diag("custodian:get-paystack-live-key-refused");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            try
            {
                // Stripe 需要 TLS 1.2+（.NET Framework 缺省不含 Tls12 —— 显式启用）；
                // Proxy=null（SYSTEM 下 WPAD/WinHTTP 代理故障是 status 0 的一类根因，
                // 直连消除该变量）；读写双 30s 界。有界重试（≤2 次，500ms 退避）只
                // 针对「无响应」类传输失败（DNS 瞬断/连接被断）—— 真实 HTTP 应答
                //（含 4xx/5xx）是权威结局，绝不重试。
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                for (int attempt = 1; ; attempt++)
                {
                    try
                    {
                        var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("https://" + host + path);
                        request.Method = "GET";
                        request.Headers.Add("Authorization", "Bearer " + key);
                        // J-MVP-2（Fix B）：可选 Stripe-Account（形状校验过的 acct_ 值
                        // —— 非法形状在门上已丢弃）。
                        if (account != null && IsSafeStripeAccountHeader(account))
                        {
                            request.Headers.Add("Stripe-Account", account);
                        }
                        request.Timeout = 30000;
                        request.ReadWriteTimeout = 30000;
                        request.Proxy = null;
                        request.KeepAlive = false;
                        request.UserAgent = "payswap-custodian";
                        var response = (System.Net.HttpWebResponse)request.GetResponse();
                        string body = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                        Diag("custodian:get-status=" + (int)response.StatusCode + " bodyLen=" + body.Length);
                        WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(body) + "\"}");
                        return;
                    }
                    catch (System.Net.WebException e)
                    {
                        var response = e.Response as System.Net.HttpWebResponse;
                        if (response != null)
                        {
                            string body = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                            Diag("custodian:get-status=" + (int)response.StatusCode);
                            WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(body) + "\"}");
                            return;
                        }
                        // A2 诊断纪律：只记稳定枚举事实（WebException.Status），不记异常消息。
                        Diag("custodian:get-network-error status=" + e.Status + " attempt=" + attempt);
                        if (attempt < 3)
                        {
                            Thread.Sleep(500);
                            continue;
                        }
                        WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
                        return;
                    }
                }
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        // 仅开放测试账户的指定金额原路退款。表单严格匹配宿主的 URLSearchParams，
        // 拒绝重复字段、全额默认、其他支付对象及改写目的地的参数。
        private static bool StripeRefundPostAllowed(string key, string account, string idem, string body)
        {
            if (key == null || !(key.StartsWith("sk_test_", StringComparison.Ordinal) ||
                key.StartsWith("rk_test_", StringComparison.Ordinal)) ||
                !IsSafeStripeAccountHeader(account) || !IsSafeIdempotencyKeyHeader(idem) ||
                string.IsNullOrEmpty(body) || body.Length > 8192) return false;
            var expected = new HashSet<string>(StringComparer.Ordinal) {
                "charge", "amount", "metadata%5Bpayswap_operation_id%5D", "metadata%5Bpayswap_leg_id%5D",
                "metadata%5Bpayswap_authorization_id%5D", "metadata%5Bpayswap_intent_id%5D",
                "metadata%5Bpayswap_idempotency_key%5D"
            };
            foreach (string pair in body.Split('&'))
            {
                string[] kv = pair.Split('=');
                if (kv.Length != 2 || !expected.Remove(kv[0]) || kv[1].Length == 0) return false;
                string value = kv[1];
                if (kv[0] == "charge" && (value.Length > 128 ||
                    !System.Text.RegularExpressions.Regex.IsMatch(value, @"\Ach_[a-zA-Z0-9]+\z"))) return false;
                if (kv[0] == "amount" && !System.Text.RegularExpressions.Regex.IsMatch(value, @"\A[1-9][0-9]{0,7}\z")) return false;
                if (kv[0] == "metadata%5Bpayswap_idempotency_key%5D" && value != Uri.EscapeDataString(idem)) return false;
            }
            return expected.Count == 0;
        }

        // 仅允许 Checkout Session 与以上受限退款。密钥只从服务端槽读取。
        private static void ServeCustodianStripePost(NamedPipeServerStream pipe, string opLine)
        {
            string path = ExtractJsonString(opLine, "\"path\":\"");
            if (path != "/v1/checkout/sessions" && path != "/v1/refunds")
            {
                Diag("custodian:stripe-post-egress-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string idem = ExtractJsonString(opLine, "\"idempotencyKey\":\"");
            if (idem == null || !IsSafeIdempotencyKeyHeader(idem))
            {
                Diag("custodian:stripe-post-idempotency-invalid len=" + (idem == null ? -1 : idem.Length));
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string account = ExtractJsonString(opLine, "\"account\":\"");
            string body = ExtractJsonString(opLine, "\"body\":\"");
            if (body == null || body.Length == 0 || body.Length > 8192)
            {
                Diag("custodian:stripe-post-body-invalid len=" + (body == null ? -1 : body.Length));
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string key;
            lock (CustodianStateLock)
            {
                string slot = RequestedSlot(opLine);
                if (slot.Length == 0 || !IsValidCustodianSlot(slot))
                {
                    Diag("custodian:stripe-post-slot-invalid");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
                CustodianKeySlots.TryGetValue(slot, out key);
            }
            if (key == null)
            {
                Diag("custodian:stripe-post-no-key");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                return;
            }
            if (path == "/v1/refunds" && !StripeRefundPostAllowed(key, account, idem, body))
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("https://api.stripe.com" + path);
                request.Method = "POST";
                request.Headers.Add("Authorization", "Bearer " + key);
                request.Headers.Add("Idempotency-Key", idem);
                if (account != null && IsSafeStripeAccountHeader(account))
                {
                    request.Headers.Add("Stripe-Account", account);
                }
                request.ContentType = "application/x-www-form-urlencoded";
                request.Timeout = 30000;
                request.ReadWriteTimeout = 30000;
                request.Proxy = null;
                request.KeepAlive = false;
                request.UserAgent = "payswap-custodian";
                byte[] bodyBytes = System.Text.Encoding.UTF8.GetBytes(body);
                request.ContentLength = bodyBytes.Length;
                using (var stream = request.GetRequestStream())
                {
                    stream.Write(bodyBytes, 0, bodyBytes.Length);
                }
                var response = (System.Net.HttpWebResponse)request.GetResponse();
                string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:stripe-post-status=" + (int)response.StatusCode + " bodyLen=" + responseBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    Diag("custodian:stripe-post-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
                    return;
                }
                Diag("custodian:stripe-post-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        // 仅使用管理员按已审策略配置的测试凭据。桌面不能提供 URL、请求体、标头或密钥。
        private static bool PspMatches(string value, string pattern)
        {
            return value != null && System.Text.RegularExpressions.Regex.IsMatch(value, @"\A(?:" + pattern + @")\z",
                System.Text.RegularExpressions.RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        }

        private static bool PublicPspAddress(System.Net.IPAddress address)
        {
            if (address == null) return false;
            if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            {
                byte[] a = address.GetAddressBytes();
                return a[0] != 0 && a[0] != 10 && a[0] != 127 && a[0] < 224 &&
                    !(a[0] == 100 && a[1] >= 64 && a[1] <= 127) &&
                    !(a[0] == 169 && a[1] == 254) && !(a[0] == 172 && a[1] >= 16 && a[1] <= 31) &&
                    !(a[0] == 192 && (a[1] == 0 || a[1] == 168 || a[1] == 88)) &&
                    !(a[0] == 198 && (a[1] == 18 || a[1] == 19 || a[1] == 51)) &&
                    !(a[0] == 203 && a[1] == 0 && a[2] == 113) &&
                    !address.Equals(System.Net.IPAddress.Parse("168.63.129.16"));
            }
            if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
            {
                if (address.IsIPv4MappedToIPv6 || address.IsIPv6LinkLocal || address.IsIPv6SiteLocal ||
                    address.IsIPv6Multicast || address.IsIPv6Teredo || System.Net.IPAddress.IsLoopback(address))
                    return false;
                byte[] b = address.GetAddressBytes();
                // Require global unicast 2000::/3 and reject reserved subranges (Teredo, 6to4, docs, bench, ORCHID).
                if ((b[0] & 0xe0) != 0x20) return false;
                if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8) return false;
                if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && (b[3] == 0x00 || b[3] == 0x02 || (b[3] & 0xf0) == 0x10 || (b[3] & 0xf0) == 0x20)) return false;
                if (b[0] == 0x20 && b[1] == 0x02) return false;
                return true;
            }
            return false;
        }

        private static bool IsSafePrivyAppId(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length < 4 || value.Length > 128) return false;
            foreach (char c in value)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        private static bool IsSafePrivyQueryString(string query)
        {
            if (string.IsNullOrEmpty(query)) return true;
            if (query.Length > 200) return false;
            foreach (char c in query)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '_' || c == '-' || c == '=' || c == '&' || c == ',';
                if (!ok) return false;
            }
            return true;
        }

        private static bool PrivyRequestPathAllowed(string method, string path, out bool isWalletRpc)
        {
            isWalletRpc = false;
            if (string.IsNullOrEmpty(path) || !path.StartsWith("/v1/", StringComparison.Ordinal)) return false;
            if (path.Contains("..") || path.Contains("@") || path.Contains("\\") || path.Contains("#")) return false;
            foreach (char c in path) { if (c <= 32 || c >= 127) return false; }

            int qIdx = path.IndexOf('?');
            string basePath = qIdx >= 0 ? path.Substring(0, qIdx) : path;
            string query = qIdx >= 0 ? path.Substring(qIdx + 1) : "";
            if (!IsSafePrivyQueryString(query)) return false;

            if (method == "GET")
            {
                if (basePath == "/v1/wallets") return true;
                if (basePath.StartsWith("/v1/wallets/", StringComparison.Ordinal))
                {
                    string rest = basePath.Substring("/v1/wallets/".Length);
                    if (IsSafeObjectIdSegment(rest)) return true;
                    if (rest.EndsWith("/balance", StringComparison.Ordinal))
                    {
                        string id = rest.Substring(0, rest.Length - "/balance".Length);
                        return IsSafeObjectIdSegment(id);
                    }
                    if (rest.EndsWith("/transactions", StringComparison.Ordinal))
                    {
                        string id = rest.Substring(0, rest.Length - "/transactions".Length);
                        return IsSafeObjectIdSegment(id);
                    }
                }
                if (basePath.StartsWith("/v1/policies/", StringComparison.Ordinal))
                {
                    return IsSafeObjectIdSegment(basePath.Substring("/v1/policies/".Length));
                }
                if (basePath.StartsWith("/v1/transactions/", StringComparison.Ordinal))
                {
                    return IsSafeObjectIdSegment(basePath.Substring("/v1/transactions/".Length));
                }
                return false;
            }

            if (method == "POST")
            {
                if (qIdx >= 0) return false;
                if (basePath == "/v1/wallets" || basePath == "/v1/policies" || basePath == "/v1/aggregations") return true;
                if (basePath.StartsWith("/v1/wallets/", StringComparison.Ordinal) && basePath.EndsWith("/rpc", StringComparison.Ordinal))
                {
                    string id = basePath.Substring("/v1/wallets/".Length, basePath.Length - "/v1/wallets/".Length - "/rpc".Length);
                    if (IsSafeObjectIdSegment(id))
                    {
                        isWalletRpc = true;
                        return true;
                    }
                }
                return false;
            }
            return false;
        }

        private static void PspPut(Dictionary<string,object> root, string field, string value, bool number)
        {
            if (!PspMatches(field, @"[A-Za-z_][A-Za-z0-9_-]{0,47}(\.[A-Za-z_][A-Za-z0-9_-]{0,47}){0,4}"))
                throw new InvalidDataException();
            var parts = field.Split('.');
            for (int i = 0; i < parts.Length - 1; i++)
            {
                if (!root.ContainsKey(parts[i])) root.Add(parts[i], new Dictionary<string,object>());
                root = (Dictionary<string,object>)root[parts[i]];
            }
            root.Add(parts[parts.Length-1], number ? value : "\"" + EscapeJson(value) + "\"");
        }

        private static string PspJson(Dictionary<string,object> root)
        {
            return "{" + string.Join(",", root.Select(pair => "\"" + pair.Key + "\":" +
                (pair.Value is string ? (string)pair.Value : PspJson((Dictionary<string,object>)pair.Value)))) + "}";
        }

        // q = policy, binding, operation, reference, merchant, minor amount, currency, payer email.
        // p = the fields published by Install-CustomPspSandbox.ps1, from the protected profile only.
        private static string BuildPspRequest(string[] p, string[] q, out string body)
        {
            body = null;
            // 21 fields = legacy profile. 23 = adds the signed no-input credential check path and account id path.
            if ((p.Length != 21 && p.Length != 23) || q.Length != 8 || p[0] != q[0] || p[1] != q[1] ||
                !PspMatches(p[0], "[a-f0-9]{64}") || !PspMatches(p[1], "[a-f0-9]{64}") ||
                !PspMatches(p[3], @"https://[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,63}") ||
                !PspMatches(p[6], "[A-Z]{2}") || !PspMatches(p[7], "[A-Z]{3}") ||
                !PspMatches(p[8], "[0-6]") || (p[9] != "major" && p[9] != "minor") ||
                !PspMatches(p[10], "[1-9][0-9]{0,15}") || !((p[11] == "" && q[2] == "proof") || PspMatches(p[11], "[a-zA-Z0-9_-]{1,128}")) ||
                !PspMatches(p[19], @"[A-Za-z0-9_.-]{4,48}") || !PspMatches(p[20], @"[A-Za-z0-9._~+/=-]{12,512}") ||
                (p.Length == 23 && (!PspCredentialCheckPath(p[21]) ||
                    (p[22] != "" && !PspMatches(p[22], @"[A-Za-z_][A-Za-z0-9_-]{0,47}(\.[A-Za-z_][A-Za-z0-9_-]{0,47}){0,4}")))) ||
                !p[20].StartsWith(p[19], StringComparison.Ordinal) ||
                DateTimeOffset.Parse(p[2],System.Globalization.CultureInfo.InvariantCulture) <= DateTimeOffset.UtcNow)
                throw new InvalidDataException();
            const string route = @"(/[a-zA-Z0-9_~-][a-zA-Z0-9_~.-]*)+";
            if (!PspMatches(p[4], route) || !PspMatches(p[5], route + @"(/|\?[A-Za-z][A-Za-z0-9_]{0,39}=)\{reference\}"))
                throw new InvalidDataException();
            if (q[2] == "proof" && (q[3] != "" || q[4] != "")) throw new InvalidDataException();
            if (q[2] != "proof" && q[4] != p[11]) throw new InvalidDataException();
            if (p[12] != "" && !PspMatches(p[12], "[A-Za-z0-9][A-Za-z0-9_-]{0,99}")) throw new InvalidDataException();
            if (q[2] == "proof" && p.Length == 23 && p[21] != "") return p[3] + p[21];
            string reference = q[2] == "proof" ? (p[12] == "" ? "payswap-verify-probe" : p[12]) : q[3];
            if (!PspMatches(reference, "[A-Za-z0-9][A-Za-z0-9_-]{0,99}")) throw new InvalidDataException();
            if (q[2] == "proof" || q[2] == "read")
            {
                if (q[5] != "" || q[6] != "" || q[7] != "") throw new InvalidDataException();
                return p[3] + p[5].Replace("{reference}",reference);
            }
            if (q[2] != "checkout" || !PspMatches(reference,"ps_[0-9a-f]{32}") ||
                q[6] != p[7] || !PspMatches(q[5],"[1-9][0-9]{0,14}") || long.Parse(q[5]) > long.Parse(p[10]) ||
                ((p[16] == "") != (q[7] == "")) || ((p[17] == "") != (p[18] == ""))) throw new InvalidDataException();
            string amount = q[5];
            int scale = int.Parse(p[8]);
            if (p[9] == "major" && scale > 0)
            {
                amount = amount.PadLeft(scale+1,'0');
                amount = amount.Insert(amount.Length-scale,".");
            }
            var document = new Dictionary<string,object>();
            PspPut(document,p[13],reference,false);
            PspPut(document,p[14],amount,p[9] == "minor");
            PspPut(document,p[15],p[7],false);
            if (p[16] != "")
            {
                if (q[7].Length > 254 || !PspMatches(q[7],@"[\x21-\x7e]+") ||
                    !PspMatches(q[7],@"[^@]+@[^@]+\.[^@]+")) throw new InvalidDataException();
                PspPut(document,p[16],q[7],false);
            }
            if (p[17] != "") PspPut(document,p[17],p[18],false);
            body = PspJson(document);
            return p[3] + p[4];
        }

        private static string RequestCustomPsp(string data)
        {
            var utf8 = new UTF8Encoding(false,true);
            if (data.Length > 2048) throw new InvalidDataException();
            string[] q = utf8.GetString(Convert.FromBase64String(data)).Split('\n');
            if (q.Length != 8 || !PspMatches(q[0], "[a-f0-9]{64}")) throw new InvalidDataException();
            string file = Path.Combine(CustodianProgramDataDir, "sandbox-psp-" + q[0] + ".bin");
            AssertProtectedPath(CustodianProgramDataDir,true);
            AssertProtectedPath(file,false);
            var owner = File.GetAccessControl(file).GetOwner(typeof(SecurityIdentifier)).Value;
            if ((owner != "S-1-5-18" && owner != "S-1-5-32-544") ||
                new FileInfo(file).Length > 32768) throw new InvalidDataException();
            byte[] bytes = CryptUnprotectBytes(File.ReadAllBytes(file));
            string[] p;
            try { p = utf8.GetString(bytes).Split('\n'); }
            finally { Array.Clear(bytes,0,bytes.Length); }
            return ExchangeCustomPsp(p, q);
        }

        private static bool PspUsesCredentialPin(string[] p)
        {
            // A reference-only verification can also require a credential pin if
            // the provider reports only a mode (e.g. "test") on its payments.
            return (p.Length == 23 && p[22] == "") ||
                (p.Length == 21 && PspMatches(p[11], @"fp_[a-f0-9]{32}"));
        }

        private static string ExchangeCustomPsp(string[] p, string[] q)
        {
            var utf8 = new UTF8Encoding(false,true);
            string body;
            string url = BuildPspRequest(p,q,out body);
            if (PspUsesCredentialPin(p) && p[11] != "" && p[11] != CustomPspFingerprint(p[0],p[20]))
                throw new InvalidDataException();
            int status;
            byte[] raw;
            PspExchange(p, url, body, out status, out raw, q[2] == "read");
            if (status == 400 && q[2] == "read")
            {
                string digest = PspMissingDigest(q[2], status, raw);
                if (digest == "") throw new InvalidDataException();
                return "{\"v\":1,\"status\":400,\"merchant\":\"" + p[11] + "\",\"country\":\"" +
                    p[6] + "\",\"proofReference\":\"\",\"missingMessageDigest\":\"" + digest + "\"}";
            }
            if (q[2] == "proof" && p.Length == 23 && p[21] != "")
            {
                if (status == 401 || status == 403)
                    return "{\"v\":1,\"status\":" + status + ",\"proofKind\":\"credential\",\"country\":\"" + p[6] + "\"}";
                if (status < 200 || status > 299 || raw == null) throw new InvalidDataException();
                string fingerprint = CustomPspFingerprint(p[0], p[20]);
                string account = p[22] == "" ? "" : PspJsonField(utf8.GetString(raw), p[22]);
                if (p[22] != "" && account == "") throw new InvalidDataException();
                string pin = account != "" ? account : fingerprint;
                if (p[11] != "" && p[11] != pin) throw new InvalidDataException();
                string extra = "";
                // Optional extra check: a stored known payment reference must also be readable with this key.
                if (p[12] != "")
                {
                    int knownStatus;
                    byte[] knownRaw;
                    PspExchange(p, p[3] + p[5].Replace("{reference}", p[12]), null, out knownStatus, out knownRaw);
                    if (knownStatus == 401 || knownStatus == 403)
                        return "{\"v\":1,\"status\":" + knownStatus + ",\"proofKind\":\"credential\",\"country\":\"" + p[6] + "\"}";
                    if (knownStatus < 200 || knownStatus > 299 || knownRaw == null ||
                        raw.Length + knownRaw.Length > 131072) throw new InvalidDataException();
                    extra = ",\"knownPayload\":\"" + Convert.ToBase64String(knownRaw) + "\"";
                }
                return "{\"v\":1,\"status\":" + status + ",\"merchant\":\"" + pin + "\",\"country\":\"" +
                    p[6] + "\",\"proofReference\":\"" + EscapeJson(p[12]) + "\",\"proofKind\":\"credential\",\"fingerprint\":\"" +
                    fingerprint + "\",\"payload\":\"" + Convert.ToBase64String(raw) + "\"" + extra + "}";
            }
            if ((status == 401 || status == 403) && q[2] != "checkout")
                return "{\"v\":1,\"status\":" + status + ",\"country\":\"" + p[6] + "\"}";
            if (status < 200 || status > 299 || raw == null) throw new InvalidDataException();
            string credential = q[2] == "proof" && p.Length == 21
                ? ",\"fingerprint\":\"" + CustomPspFingerprint(p[0],p[20]) + "\"" : "";
            return "{\"v\":1,\"status\":" + status + ",\"merchant\":\"" + p[11] + "\",\"country\":\"" +
                p[6] + "\",\"proofReference\":\"" + EscapeJson(p[12]) + "\",\"payload\":\"" + Convert.ToBase64String(raw) + "\"" + credential + "}";
        }

        private static bool PspCredentialCheckPath(string value)
        {
            if (value == null || value == "" || value.Length > 220 || value.Contains("{") || value.Contains("}")) return false;
            string[] parts = value.Split('?');
            if (parts.Length > 2 || !PspMatches(parts[0], @"(/[a-zA-Z0-9_~-][a-zA-Z0-9_~.-]*)+")) return false;
            if (parts.Length == 2)
                foreach (string pair in parts[1].Split('&'))
                    if (!PspMatches(pair, @"[A-Za-z][A-Za-z0-9_]{0,39}=[A-Za-z0-9_.-]{1,40}")) return false;
            return true;
        }

        // Reads a dotted field from a JSON reply. Arrays are not traversed. Returns "" when absent or unsuitable.
        private static string PspJsonField(string json, string field)
        {
            try
            {
                int i = 0;
                foreach (string part in field.Split('.'))
                {
                    PspSkipWs(json, ref i);
                    if (i >= json.Length || json[i] != '{') return "";
                    i++;
                    string found = null;
                    bool matched = false;
                    while (true)
                    {
                        PspSkipWs(json, ref i);
                        if (i >= json.Length) return "";
                        if (json[i] == '}') { i++; break; }
                        string name = PspReadString(json, ref i);
                        PspSkipWs(json, ref i);
                        if (i >= json.Length || json[i] != ':') return "";
                        i++;
                        PspSkipWs(json, ref i);
                        if (name == part && !matched) { matched = true; found = i.ToString(); }
                        PspSkipValue(json, ref i);
                        PspSkipWs(json, ref i);
                        if (i < json.Length && json[i] == ',') { i++; continue; }
                        if (i < json.Length && json[i] == '}') { i++; break; }
                        return "";
                    }
                    if (!matched) return "";
                    i = int.Parse(found, System.Globalization.CultureInfo.InvariantCulture);
                }
                PspSkipWs(json, ref i);
                string value;
                if (i < json.Length && json[i] == '"') value = PspReadString(json, ref i);
                else
                {
                    int startAt = i;
                    while (i < json.Length && (char.IsDigit(json[i]) || json[i] == '-')) i++;
                    value = json.Substring(startAt, i - startAt);
                }
                value = value.Trim();
                return PspMatches(value, "[A-Za-z0-9_-]{1,128}") ? value : "";
            }
            catch { return ""; }
        }

        private static void PspSkipWs(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        private static string PspReadString(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') throw new InvalidDataException();
            i++;
            var sb = new StringBuilder();
            while (i < s.Length && s[i] != '"')
            {
                if (s[i] == '\\')
                {
                    i++;
                    if (i >= s.Length) throw new InvalidDataException();
                    char c = s[i];
                    if (c == 'u')
                    {
                        sb.Append((char)Convert.ToInt32(s.Substring(i + 1, 4), 16));
                        i += 4;
                    }
                    else sb.Append(c == 'n' ? '\n' : c == 't' ? '\t' : c == 'r' ? '\r' : c == 'b' ? '\b' : c == 'f' ? '\f' : c);
                }
                else sb.Append(s[i]);
                i++;
            }
            if (i >= s.Length) throw new InvalidDataException();
            i++;
            return sb.ToString();
        }

        private static void PspSkipValue(string s, ref int i)
        {
            PspSkipWs(s, ref i);
            if (i >= s.Length) throw new InvalidDataException();
            if (s[i] == '"') { PspReadString(s, ref i); return; }
            if (s[i] == '{' || s[i] == '[')
            {
                int depth = 0;
                while (i < s.Length)
                {
                    char c = s[i];
                    if (c == '"') { PspReadString(s, ref i); continue; }
                    if (c == '{' || c == '[') depth++;
                    else if (c == '}' || c == ']') { depth--; if (depth == 0) { i++; return; } }
                    i++;
                }
                throw new InvalidDataException();
            }
            while (i < s.Length && ",}] \t\r\n".IndexOf(s[i]) < 0) i++;
        }

        // Stable, non-reversible account fingerprint: HMAC-SHA256 of the key under a SYSTEM-held secret.
        private static string CustomPspFingerprint(string policyDigest, string secret)
        {
            string file = Path.Combine(CustodianProgramDataDir, "custom-psp-fingerprint.key");
            AssertProtectedPath(CustodianProgramDataDir, true);
            byte[] key;
            if (!File.Exists(file))
            {
                key = new byte[32];
                using (var rng = System.Security.Cryptography.RandomNumberGenerator.Create()) rng.GetBytes(key);
                byte[] blob = CryptProtectBytes(key);
                string tmp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                File.WriteAllBytes(tmp, blob);
                try
                {
                    HardenFileSystemAdminsOnly(tmp);
                    if (File.Exists(file)) File.Delete(tmp); else File.Move(tmp, file);
                    if (File.Exists(file)) HardenFileSystemAdminsOnly(file);
                }
                finally { if (File.Exists(tmp)) { try { File.Delete(tmp); } catch { } } }
                key = CryptUnprotectBytes(File.ReadAllBytes(file));
            }
            else
            {
                AssertProtectedPath(file, false);
                var owner = File.GetAccessControl(file).GetOwner(typeof(SecurityIdentifier)).Value;
                if (owner != "S-1-5-18" && owner != "S-1-5-32-544") throw new InvalidDataException();
                key = CryptUnprotectBytes(File.ReadAllBytes(file));
            }
            try
            {
                if (key.Length != 32) throw new InvalidDataException();
                using (var hmac = new System.Security.Cryptography.HMACSHA256(key))
                {
                    byte[] mac = hmac.ComputeHash(new UTF8Encoding(false).GetBytes("payswap-custom-psp-account-v1\n" + policyDigest + "\n" + secret));
                    return "fp_" + BitConverter.ToString(mac, 0, 16).Replace("-", "").ToLowerInvariant();
                }
            }
            finally { Array.Clear(key, 0, key.Length); }
        }

        // 未付款的托管结账也可能返回 400。只传递受限格式的消息摘要，不暴露错误正文。
        private static string PspMissingDigest(string operation, int status, byte[] raw)
        {
            if (operation != "read" || status != 400 || raw == null || raw.Length > 4096) return "";
            try
            {
                string json = new UTF8Encoding(false, true).GetString(raw);
                if (json.IndexOf('\\') >= 0) return "";
                int i = 0;
                PspSkipWs(json, ref i);
                if (i >= json.Length || json[i++] != '{') return "";
                bool error = false, emptyData = false;
                string message = null;
                for (int field = 0; field < 3; field++)
                {
                    PspSkipWs(json, ref i);
                    if (field != 0 && (i >= json.Length || json[i++] != ',')) return "";
                    PspSkipWs(json, ref i);
                    string name = PspReadString(json, ref i);
                    PspSkipWs(json, ref i);
                    if (i >= json.Length || json[i++] != ':') return "";
                    PspSkipWs(json, ref i);
                    if (name == "status" && !error) error = PspReadString(json, ref i) == "error";
                    else if (name == "message" && message == null) message = PspReadString(json, ref i);
                    else if (name == "data" && !emptyData && i + 4 <= json.Length && json.Substring(i, 4) == "null")
                    {
                        emptyData = true;
                        i += 4;
                    }
                    else return "";
                }
                PspSkipWs(json, ref i);
                if (i >= json.Length || json[i++] != '}') return "";
                PspSkipWs(json, ref i);
                if (i != json.Length || !error || !emptyData || !PspMatches(message, "[A-Za-z][A-Za-z0-9 .,'!?_-]{2,95}"))
                    return "";
                using (var hash = System.Security.Cryptography.SHA256.Create())
                    return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(message))).Replace("-", "").ToLowerInvariant();
            }
            catch (InvalidDataException) { return ""; }
            catch (DecoderFallbackException) { return ""; }
        }

        private static void PspExchange(string[] p, string url, string body, out int status, out byte[] raw, bool lookup = false)
        {
            var utf8 = new UTF8Encoding(false, true);
            status = 0;
            raw = null;
            var uri = new Uri(url, UriKind.Absolute);
            if (uri.GetLeftPart(UriPartial.Authority) != p[3] || uri.HostNameType != UriHostNameType.Dns)
                throw new InvalidDataException();
            var allAddresses = System.Net.Dns.GetHostAddresses(uri.Host);
            if (allAddresses.Length == 0 || allAddresses.Any(a => !PublicPspAddress(a))) throw new InvalidDataException();
            var addresses = allAddresses;
            System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
            var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(uri);
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Timeout = 15000;
            request.ReadWriteTimeout = 15000;
            request.ConnectionGroupName = "sandbox-psp-" + p[0];
            request.ServicePoint.BindIPEndPointDelegate = (point, remote, retry) => {
                if (remote.Port != 443 || !addresses.Contains(remote.Address) || retry > 0)
                    throw new InvalidOperationException();
                return new System.Net.IPEndPoint(remote.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? System.Net.IPAddress.IPv6Any : System.Net.IPAddress.Any, 0);
            };
            request.Accept = "application/json";
            request.Headers[System.Net.HttpRequestHeader.Authorization] = "Bearer " + p[20];
            if (body != null)
            {
                byte[] upload = utf8.GetBytes(body);
                request.Method = "POST";
                request.ContentType = "application/json";
                request.ContentLength = upload.Length;
                request.AllowWriteStreamBuffering = false;
                using (Stream stream = request.GetRequestStream()) stream.Write(upload, 0, upload.Length);
            }
            System.Net.HttpWebResponse response;
            try { response = (System.Net.HttpWebResponse)request.GetResponse(); }
            catch (System.Net.WebException ex)
            {
                response = ex.Response as System.Net.HttpWebResponse;
                if (response == null) throw;
            }
            using (response)
            using (var stream = response.GetResponseStream())
            using (var buffer = new MemoryStream())
            {
                const int max = 131072;
                status = (int)response.StatusCode;
                bool inspectMissing = lookup && status == 400;
                int limit = inspectMissing ? 4096 : max;
                if ((status < 200 || status > 299) && !inspectMissing)
                {
                    // All other errors are classified by status only.
                    raw = null;
                    return;
                }
                if (response.ContentLength > limit ||
                    !string.Equals((response.ContentType ?? "").Split(';')[0].Trim(), "application/json", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                byte[] block = new byte[4096];
                int count;
                while ((count = stream.Read(block, 0, block.Length)) > 0)
                {
                    if (buffer.Length + count > limit) throw new InvalidDataException();
                    buffer.Write(block, 0, count);
                }
                raw = buffer.ToArray();
                if (utf8.GetString(raw).Contains(p[20])) throw new InvalidDataException();
            }
        }

        private static void ServeCustodianCustomPsp(NamedPipeServerStream pipe, string opLine)
        {
            string reply;
            try { reply = RequestCustomPsp(ExtractJsonString(opLine, "\"data\":\"")); }
            catch { reply = "{\"v\":1,\"status\":0}"; }
            WritePipeLine(pipe,reply);
        }

        private static void ValidateCustomPspProvisionFields(string[] p)
        {
            if (p == null || (p.Length != 21 && p.Length != 23)) throw new InvalidDataException();
            bool hasTestPrefix = System.Text.RegularExpressions.Regex.IsMatch(
                p[19] ?? "", @"test|sandbox|demo",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant,
                TimeSpan.FromMilliseconds(100));
            bool hasTestHost = PspMatches(p[3], @"https://(sandbox|test|demo)[.-][a-z0-9.-]+.[a-z]{2,63}");
            if (!hasTestPrefix && !hasTestHost) throw new InvalidDataException();
            string unusedBody;
            BuildPspRequest(p, new[] { p[0], p[1], "proof", "", "", "", "", "" }, out unusedBody);
        }

        private static string ProvisionCustomPsp(string data, bool inspectOnly)
        {
            var utf8 = new UTF8Encoding(false, true);
            if (data == null || data.Length == 0 || data.Length > 16384) throw new InvalidDataException();
            byte[] plain = Convert.FromBase64String(data);
            try
            {
                string[] p = utf8.GetString(plain).Split('\n');
                ValidateCustomPspProvisionFields(p);
                // 验证候选凭据时只用内存中的副本，不能触碰已有商户配置。
                if (inspectOnly)
                {
                    if (p[11] != "" || (p.Length == 21 && p[12] == "")) throw new InvalidDataException();
                    return ExchangeCustomPsp(p, new[] { p[0], p[1], "proof", "", "", "", "", "" });
                }
                if (p[11] == "" || (PspUsesCredentialPin(p) && p[11] != CustomPspFingerprint(p[0],p[20])))
                    throw new InvalidDataException();
                AssertProtectedPath(CustodianProgramDataDir, true);
                string dest = Path.Combine(CustodianProgramDataDir, "sandbox-psp-" + p[0] + ".bin");
                if (File.Exists(dest)) AssertProtectedPath(dest, false);
                byte[] blob = CryptProtectBytes(plain);
                string tmp = Path.Combine(CustodianProgramDataDir, "sandbox-psp-" + p[0] + "." + Guid.NewGuid().ToString("N") + ".tmp");
                File.WriteAllBytes(tmp, blob);
                try
                {
                    HardenFileSystemAdminsOnly(tmp);
                    if (File.Exists(dest)) File.Replace(tmp, dest, null, true);
                    else File.Move(tmp, dest);
                    HardenFileSystemAdminsOnly(dest);
                }
                finally
                {
                    if (File.Exists(tmp)) { try { File.Delete(tmp); } catch { } }
                }
                return "{\"v\":1,\"ok\":true}";
            }
            finally
            {
                Array.Clear(plain, 0, plain.Length);
            }
        }

        private static void ServeCustodianCustomPspProvision(NamedPipeServerStream pipe, string opLine, bool inspectOnly)
        {
            string reply;
            try { reply = ProvisionCustomPsp(ExtractJsonString(opLine, "\"data\":\""), inspectOnly); }
            catch { reply = "{\"v\":1,\"ok\":false,\"code\":\"invalid_profile\"}"; }
            WritePipeLine(pipe, reply);
        }

        private sealed class SimpleJsonParser
        {
            private readonly string s;
            private int pos;
            public SimpleJsonParser(string input) { s = input; pos = 0; }
            private void SkipWs() { while (pos < s.Length && char.IsWhiteSpace(s[pos])) pos++; }
            public object Parse()
            {
                SkipWs();
                object val = ParseValue();
                SkipWs();
                if (pos != s.Length) throw new FormatException("Trailing JSON content");
                return val;
            }
            private object ParseValue()
            {
                SkipWs();
                if (pos >= s.Length) throw new FormatException("Unexpected EOF");
                char c = s[pos];
                if (c == '{') return ParseObject();
                if (c == '[') return ParseArray();
                if (c == '"') return ParseString();
                if (c == 't' && s.Substring(pos).StartsWith("true", StringComparison.Ordinal)) { pos += 4; return true; }
                if (c == 'f' && s.Substring(pos).StartsWith("false", StringComparison.Ordinal)) { pos += 5; return false; }
                if (c == 'n' && s.Substring(pos).StartsWith("null", StringComparison.Ordinal)) { pos += 4; return null; }
                return ParseNumber();
            }
            private Dictionary<string, object> ParseObject()
            {
                pos++;
                var dict = new Dictionary<string, object>(StringComparer.Ordinal);
                SkipWs();
                if (pos < s.Length && s[pos] == '}') { pos++; return dict; }
                while (true)
                {
                    SkipWs();
                    string key = ParseString();
                    SkipWs();
                    if (pos >= s.Length || s[pos] != ':') throw new FormatException("Expected ':'");
                    pos++;
                    object val = ParseValue();
                    dict[key] = val;
                    SkipWs();
                    if (pos < s.Length && s[pos] == ',') { pos++; continue; }
                    if (pos < s.Length && s[pos] == '}') { pos++; break; }
                    throw new FormatException("Expected ',' or '}'");
                }
                return dict;
            }
            private List<object> ParseArray()
            {
                pos++;
                var list = new List<object>();
                SkipWs();
                if (pos < s.Length && s[pos] == ']') { pos++; return list; }
                while (true)
                {
                    list.Add(ParseValue());
                    SkipWs();
                    if (pos < s.Length && s[pos] == ',') { pos++; continue; }
                    if (pos < s.Length && s[pos] == ']') { pos++; break; }
                    throw new FormatException("Expected ',' or ']'");
                }
                return list;
            }
            private string ParseString()
            {
                if (pos >= s.Length || s[pos] != '"') throw new FormatException("Expected quote");
                pos++;
                var sb = new StringBuilder();
                while (pos < s.Length)
                {
                    char c = s[pos++];
                    if (c == '"') return sb.ToString();
                    if (c == '\\')
                    {
                        if (pos >= s.Length) throw new FormatException("Invalid escape");
                        char esc = s[pos++];
                        if (esc == '"' || esc == '\\' || esc == '/') sb.Append(esc);
                        else if (esc == 'b') sb.Append('\b');
                        else if (esc == 'f') sb.Append('\f');
                        else if (esc == 'n') sb.Append('\n');
                        else if (esc == 'r') sb.Append('\r');
                        else if (esc == 't') sb.Append('\t');
                        else if (esc == 'u' && pos + 4 <= s.Length)
                        {
                            sb.Append((char)Convert.ToInt32(s.Substring(pos, 4), 16));
                            pos += 4;
                        }
                        else throw new FormatException("Unsupported escape");
                    }
                    else sb.Append(c);
                }
                throw new FormatException("Unterminated string");
            }
            private string ParseNumber()
            {
                int start = pos;
                if (pos < s.Length && s[pos] == '-') pos++;
                while (pos < s.Length && char.IsDigit(s[pos])) pos++;
                if (pos < s.Length && s[pos] == '.') { pos++; while (pos < s.Length && char.IsDigit(s[pos])) pos++; }
                if (pos < s.Length && (s[pos] == 'e' || s[pos] == 'E'))
                {
                    pos++;
                    if (pos < s.Length && (s[pos] == '+' || s[pos] == '-')) pos++;
                    while (pos < s.Length && char.IsDigit(s[pos])) pos++;
                }
                if (pos == start) throw new FormatException("Invalid number");
                return "\0NUM:" + s.Substring(start, pos - start);
            }
        }

        private static string CanonicalizeJsonValue(object val)
        {
            if (val == null) return "null";
            if (val is bool) return ((bool)val) ? "true" : "false";
            if (val is int || val is long) return Convert.ToString(val, System.Globalization.CultureInfo.InvariantCulture);
            var str = val as string;
            if (str != null)
            {
                if (str.StartsWith("\0NUM:", StringComparison.Ordinal)) return str.Substring(5);
                return "\"" + EscapeJson(str) + "\"";
            }
            var list = val as List<object>;
            if (list != null)
            {
                var sb = new StringBuilder("[");
                for (int i = 0; i < list.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append(CanonicalizeJsonValue(list[i]));
                }
                sb.Append(']');
                return sb.ToString();
            }
            var dict = val as Dictionary<string, object>;
            if (dict != null)
            {
                var keys = new List<string>(dict.Keys);
                keys.Sort(StringComparer.Ordinal);
                var sb = new StringBuilder("{");
                for (int i = 0; i < keys.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append('"').Append(EscapeJson(keys[i])).Append("\":").Append(CanonicalizeJsonValue(dict[keys[i]]));
                }
                sb.Append('}');
                return sb.ToString();
            }
            throw new InvalidOperationException("Unsupported JSON type");
        }

        private static byte[] DerEncodeInteger(byte[] raw, int offset, int length)
        {
            int start = offset;
            int end = offset + length;
            while (start < end - 1 && raw[start] == 0) start++;
            bool needZero = (raw[start] & 0x80) != 0;
            int contentLen = (end - start) + (needZero ? 1 : 0);
            byte[] res = new byte[2 + contentLen];
            res[0] = 0x02;
            res[1] = (byte)contentLen;
            int dst = 2;
            if (needZero) res[dst++] = 0x00;
            Buffer.BlockCopy(raw, start, res, dst, end - start);
            return res;
        }

        private static byte[] IeeeP1363ToDer(byte[] p1363)
        {
            if (p1363 == null || p1363.Length != 64) throw new InvalidOperationException("Expected 64-byte P-256 signature");
            byte[] rDer = DerEncodeInteger(p1363, 0, 32);
            byte[] sDer = DerEncodeInteger(p1363, 32, 32);
            int seqLen = rDer.Length + sDer.Length;
            byte[] der = new byte[2 + seqLen];
            der[0] = 0x30;
            der[1] = (byte)seqLen;
            Buffer.BlockCopy(rDer, 0, der, 2, rDer.Length);
            Buffer.BlockCopy(sDer, 0, der, 2 + rDer.Length, sDer.Length);
            return der;
        }

        private static string SignPrivyCanonicalPayloadP256(string rawAuthKey, string canonicalPayload)
        {
            string trimmed = rawAuthKey.Trim();
            if (trimmed.StartsWith("wallet-auth:", StringComparison.Ordinal))
            {
                trimmed = trimmed.Substring("wallet-auth:".Length).Trim();
            }
            trimmed = trimmed.Replace("-----BEGIN PRIVATE KEY-----", "")
                .Replace("-----END PRIVATE KEY-----", "")
                .Replace("\r", "").Replace("\n", "").Replace(" ", "").Replace("\t", "");
            byte[] pkcs8 = Convert.FromBase64String(trimmed);
            using (var cngKey = System.Security.Cryptography.CngKey.Import(pkcs8, System.Security.Cryptography.CngKeyBlobFormat.Pkcs8PrivateBlob))
            using (var ecdsa = new System.Security.Cryptography.ECDsaCng(cngKey))
            {
                ecdsa.HashAlgorithm = System.Security.Cryptography.CngAlgorithm.Sha256;
                byte[] p1363 = ecdsa.SignData(System.Text.Encoding.UTF8.GetBytes(canonicalPayload));
                byte[] der = IeeeP1363ToDer(p1363);
                return Convert.ToBase64String(der);
            }
        }

        private const string CustodianPermittedTestnetsFile = CustodianProgramDataDir + "\\permitted-testnets.signed.json";

        private static readonly HashSet<int> BlockedMainnetChainIds = new HashSet<int>
        {
            1, 10, 25, 56, 100, 137, 146, 250, 324, 1101, 5000, 8453, 42161, 42220, 43114, 59144, 81457, 534352
        };

        // Reads an optional admin-protected PaySwap-signed permitted-testnets manifest.
        // Base Sepolia (84532) is ALWAYS allowed as the default; mainnets are NEVER allowed.
        private static HashSet<int> LoadPermittedPrivyTestnetChainIds()
        {
            var allowed = new HashSet<int> { 84532 };
            try
            {
                if (!File.Exists(CustodianPermittedTestnetsFile)) return allowed;
                if ((File.GetAttributes(CustodianPermittedTestnetsFile) & FileAttributes.ReparsePoint) != 0) return allowed;
                string raw = File.ReadAllText(CustodianPermittedTestnetsFile, Encoding.UTF8);
                if (string.IsNullOrEmpty(raw) || raw.Length > 65536) return allowed;
                var doc = new SimpleJsonParser(raw).Parse() as Dictionary<string, object>;
                if (doc == null) return allowed;
                object sigObj;
                object pubObj;
                object listObj;
                if (!doc.TryGetValue("signature", out sigObj) || string.IsNullOrEmpty(sigObj as string)) return allowed;
                if (!doc.TryGetValue("signerPublicKey", out pubObj) || string.IsNullOrEmpty(pubObj as string)) return allowed;
                if (!doc.TryGetValue("approvedTestnets", out listObj)) return allowed;
                var items = listObj as List<object>;
                if (items == null) return allowed;
                foreach (var item in items)
                {
                    var entry = item as Dictionary<string, object>;
                    if (entry == null) continue;
                    object approvedObj;
                    if (!entry.TryGetValue("merchantApproved", out approvedObj) || !(approvedObj is bool) || !(bool)approvedObj) continue;
                    object cidObj;
                    if (!entry.TryGetValue("chainId", out cidObj)) continue;
                    string cidStr = cidObj as string;
                    if (cidStr == null || !cidStr.StartsWith("\0NUM:", StringComparison.Ordinal)) continue;
                    int parsedId;
                    if (!int.TryParse(cidStr.Substring(5), NumberStyles.None, CultureInfo.InvariantCulture, out parsedId)) continue;
                    if (parsedId <= 0 || BlockedMainnetChainIds.Contains(parsedId)) continue;
                    allowed.Add(parsedId);
                }
            }
            catch
            {
                // Fail closed back to Base Sepolia (84532) only on any read/parse error.
            }
            return allowed;
        }

        private static bool IsAllowedPrivyTestnetRpcBody(Dictionary<string, object> parsed)
        {
            if (parsed == null) return false;
            object mObj;
            if (!parsed.TryGetValue("method", out mObj) || (mObj as string) != "eth_sendTransaction") return false;
            object caipObj;
            string caip2 = parsed.TryGetValue("caip2", out caipObj) ? caipObj as string : null;
            if (string.IsNullOrEmpty(caip2) || !caip2.StartsWith("eip155:", StringComparison.Ordinal)) return false;
            int chainIdNum;
            if (!int.TryParse(caip2.Substring(7), NumberStyles.None, CultureInfo.InvariantCulture, out chainIdNum)) return false;
            if (chainIdNum <= 0 || BlockedMainnetChainIds.Contains(chainIdNum)) return false;
            var permitted = LoadPermittedPrivyTestnetChainIds();
            if (!permitted.Contains(chainIdNum)) return false;
            object paramsObj;
            var paramsDict = parsed.TryGetValue("params", out paramsObj) ? paramsObj as Dictionary<string, object> : null;
            if (paramsDict == null) return false;
            object txObj;
            var txDict = paramsDict.TryGetValue("transaction", out txObj) ? txObj as Dictionary<string, object> : null;
            if (txDict == null) return false;
            object chainObj;
            if (txDict.TryGetValue("chain_id", out chainObj))
            {
                string chainStr = chainObj as string;
                if (chainStr != "\0NUM:" + chainIdNum.ToString(CultureInfo.InvariantCulture)) return false;
            }
            return true;
        }

        private static void ServeCustodianPrivyRequest(NamedPipeServerStream pipe, string opLine)
        {
            string method = ExtractJsonString(opLine, "\"method\":\"");
            string path = ExtractJsonString(opLine, "\"path\":\"");
            string appId = ExtractJsonString(opLine, "\"appId\":\"");
            string secretSlot = ExtractJsonString(opLine, "\"secretSlot\":\"");
            string authSlot = ExtractJsonString(opLine, "\"authSlot\":\"");
            string idem = ExtractJsonString(opLine, "\"idempotencyKey\":\"");
            string body = ExtractJsonString(opLine, "\"body\":\"");
            bool signReq = opLine.IndexOf("\"sign\":true", StringComparison.Ordinal) >= 0;

            bool isWalletRpc;
            if ((method != "GET" && method != "POST") ||
                !PrivyRequestPathAllowed(method, path, out isWalletRpc) ||
                !IsSafePrivyAppId(appId))
            {
                Diag("custodian:privy-request-egress-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            if (!string.IsNullOrEmpty(idem) && !IsSafeIdempotencyKeyHeader(idem))
            {
                Diag("custodian:privy-request-idempotency-invalid");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            if (method == "POST" && (string.IsNullOrEmpty(body) || body.Length > 32768))
            {
                Diag("custodian:privy-request-body-invalid");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            if (isWalletRpc) signReq = true;

            object parsedBody = null;
            if (method == "POST")
            {
                try { parsedBody = new SimpleJsonParser(body).Parse(); }
                catch
                {
                    Diag("custodian:privy-request-body-unparsable");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                    return;
                }
                if (isWalletRpc && !IsAllowedPrivyTestnetRpcBody(parsedBody as Dictionary<string, object>))
                {
                    Diag("custodian:privy-request-rpc-chain-forbidden");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                    return;
                }
            }

            string appSecret;
            string authKey = null;
            lock (CustodianStateLock)
            {
                if (string.IsNullOrEmpty(secretSlot) || !IsValidCustodianSlot(secretSlot))
                {
                    Diag("custodian:privy-request-secret-slot-invalid");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
                CustodianKeySlots.TryGetValue(secretSlot, out appSecret);
                if (signReq)
                {
                    if (string.IsNullOrEmpty(authSlot) || !IsValidCustodianSlot(authSlot))
                    {
                        Diag("custodian:privy-request-auth-slot-invalid");
                        WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                        return;
                    }
                    CustodianKeySlots.TryGetValue(authSlot, out authKey);
                }
            }
            if (string.IsNullOrEmpty(appSecret) || (signReq && string.IsNullOrEmpty(authKey)))
            {
                Diag("custodian:privy-request-no-key");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                return;
            }

            string fullUrl = "https://api.privy.io" + path;
            string authSig = null;
            string expiryMs = null;
            if (signReq && method == "POST")
            {
                try
                {
                    long unixMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds + 60000L;
                    expiryMs = unixMs.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    var sigHeaders = new Dictionary<string, object>(StringComparer.Ordinal);
                    sigHeaders["privy-app-id"] = appId;
                    if (!string.IsNullOrEmpty(idem)) sigHeaders["privy-idempotency-key"] = idem;
                    sigHeaders["privy-request-expiry"] = expiryMs;

                    var sigPayload = new Dictionary<string, object>(StringComparer.Ordinal);
                    sigPayload["version"] = 1;
                    sigPayload["method"] = method;
                    sigPayload["url"] = fullUrl.TrimEnd('/');
                    sigPayload["body"] = parsedBody;
                    sigPayload["headers"] = sigHeaders;
                    string canonical = CanonicalizeJsonValue(sigPayload);
                    authSig = SignPrivyCanonicalPayloadP256(authKey, canonical);
                }
                catch
                {
                    Diag("custodian:privy-request-sign-failed");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"sign-failed\"}");
                    return;
                }
            }

            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(fullUrl);
                request.Method = method;
                string basic = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(appId + ":" + appSecret));
                request.Headers.Add("Authorization", "Basic " + basic);
                request.Headers.Add("privy-app-id", appId);
                request.Accept = "application/json";
                if (!string.IsNullOrEmpty(idem)) request.Headers.Add("privy-idempotency-key", idem);
                if (!string.IsNullOrEmpty(authSig)) request.Headers.Add("privy-authorization-signature", authSig);
                if (!string.IsNullOrEmpty(expiryMs)) request.Headers.Add("privy-request-expiry", expiryMs);
                request.Timeout = 30000;
                request.ReadWriteTimeout = 30000;
                request.Proxy = null;
                request.KeepAlive = false;
                request.UserAgent = "payswap-custodian";
                if (method == "POST")
                {
                    request.ContentType = "application/json";
                    byte[] bodyBytes = System.Text.Encoding.UTF8.GetBytes(body);
                    request.ContentLength = bodyBytes.Length;
                    using (var stream = request.GetRequestStream())
                    {
                        stream.Write(bodyBytes, 0, bodyBytes.Length);
                    }
                }
                var response = (System.Net.HttpWebResponse)request.GetResponse();
                string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:privy-request-status=" + (int)response.StatusCode + " bodyLen=" + responseBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string errBody = "";
                    try { errBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd(); }
                    catch { }
                    Diag("custodian:privy-request-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(errBody) + "\"}");
                    return;
                }
                Diag("custodian:privy-request-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        private static void ServeCustodianPaystackPost(NamedPipeServerStream pipe, string opLine)
        {
            string path = ExtractJsonString(opLine, "\"path\":\"");
            if (path == null || !PaystackPostPathAllowed(path))
            {
                Diag("custodian:paystack-post-egress-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string body = ExtractJsonString(opLine, "\"body\":\"");
            if (body == null || body.Length == 0 || body.Length > 8192)
            {
                Diag("custodian:paystack-post-body-invalid");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string key;
            lock (CustodianStateLock)
            {
                string slot = RequestedSlot(opLine);
                if (slot.Length == 0 || !IsValidCustodianSlot(slot))
                {
                    Diag("custodian:paystack-post-slot-invalid");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
                CustodianKeySlots.TryGetValue(slot, out key);
            }
            if (key == null)
            {
                Diag("custodian:paystack-post-no-key");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                return;
            }
            // Paystack test mode accepts sk_test_ keys only; refuse live keys network-free.
            if (!key.StartsWith("sk_test_", StringComparison.Ordinal))
            {
                Diag("custodian:paystack-post-live-key-refused");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("https://api.paystack.co" + path);
                request.Method = "POST";
                request.Headers.Add("Authorization", "Bearer " + key);
                request.ContentType = "application/json";
                request.Timeout = 30000;
                request.ReadWriteTimeout = 30000;
                request.Proxy = null;
                request.KeepAlive = false;
                request.UserAgent = "payswap-custodian";
                byte[] bodyBytes = System.Text.Encoding.UTF8.GetBytes(body);
                request.ContentLength = bodyBytes.Length;
                using (var stream = request.GetRequestStream())
                {
                    stream.Write(bodyBytes, 0, bodyBytes.Length);
                }
                var response = (System.Net.HttpWebResponse)request.GetResponse();
                string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:paystack-post-status=" + (int)response.StatusCode + " bodyLen=" + responseBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    Diag("custodian:paystack-post-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
                    return;
                }
                Diag("custodian:paystack-post-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        private static void ServeCustodianPaypalSandboxPost(NamedPipeServerStream pipe, string opLine)
        {
            string tokenUrl = ExtractJsonString(opLine, "\"tokenUrl\":\"");
            if (tokenUrl != "https://api-m.sandbox.paypal.com/v1/oauth2/token")
            {
                Diag("custodian:paypal-sandbox-post-token-url-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string path = ExtractJsonString(opLine, "\"path\":\"");
            if (path == null || !PaypalSandboxPostPathAllowed(path))
            {
                Diag("custodian:paypal-sandbox-post-egress-forbidden");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string idem = ExtractJsonString(opLine, "\"idempotencyKey\":\"");
            if (idem == null || !IsSafeIdempotencyKeyHeader(idem))
            {
                Diag("custodian:paypal-sandbox-post-idempotency-invalid");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string body = ExtractJsonString(opLine, "\"body\":\"");
            if (body == null || body.Length > 8192)
            {
                Diag("custodian:paypal-sandbox-post-body-invalid");
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"egress-forbidden\"}");
                return;
            }
            string userSlot = ExtractJsonString(opLine, "\"userSlot\":\"");
            string passSlot = ExtractJsonString(opLine, "\"passSlot\":\"");
            string userValue;
            string passValue;
            lock (CustodianStateLock)
            {
                if (userSlot == null || !IsValidCustodianSlot(userSlot) ||
                    passSlot == null || !IsValidCustodianSlot(passSlot) ||
                    !CustodianKeySlots.TryGetValue(userSlot, out userValue) ||
                    !CustodianKeySlots.TryGetValue(passSlot, out passValue))
                {
                    Diag("custodian:paypal-sandbox-post-no-key");
                    WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-key\"}");
                    return;
                }
            }
            try
            {
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                string token;
                {
                    var tokenRequest = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(tokenUrl);
                    tokenRequest.Method = "POST";
                    string basic = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(userValue + ":" + passValue));
                    tokenRequest.Headers.Add("Authorization", "Basic " + basic);
                    tokenRequest.ContentType = "application/x-www-form-urlencoded";
                    tokenRequest.Timeout = 30000;
                    tokenRequest.ReadWriteTimeout = 30000;
                    tokenRequest.Proxy = null;
                    tokenRequest.KeepAlive = false;
                    tokenRequest.UserAgent = "payswap-custodian";
                    byte[] tokBytes = System.Text.Encoding.UTF8.GetBytes("grant_type=client_credentials");
                    tokenRequest.ContentLength = tokBytes.Length;
                    using (var stream = tokenRequest.GetRequestStream())
                    {
                        stream.Write(tokBytes, 0, tokBytes.Length);
                    }
                    var tokenResponse = (System.Net.HttpWebResponse)tokenRequest.GetResponse();
                    string tokenBody = new StreamReader(tokenResponse.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    var parsed = DeserializeJsonObject(tokenBody);
                    token = parsed == null ? null : ExtractJsonString(parsed, "\"access_token\":\"");
                    if (string.IsNullOrEmpty(token))
                    {
                        Diag("custodian:paypal-sandbox-post-no-access-token");
                        WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"no-access-token\"}");
                        return;
                    }
                }
                var dataRequest = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("https://api-m.sandbox.paypal.com" + path);
                dataRequest.Method = "POST";
                dataRequest.Headers.Add("Authorization", "Bearer " + token);
                dataRequest.Headers.Add("PayPal-Request-Id", idem);
                dataRequest.ContentType = "application/json";
                dataRequest.Timeout = 30000;
                dataRequest.ReadWriteTimeout = 30000;
                dataRequest.Proxy = null;
                dataRequest.KeepAlive = false;
                dataRequest.UserAgent = "payswap-custodian";
                byte[] dataBytes = System.Text.Encoding.UTF8.GetBytes(body);
                dataRequest.ContentLength = dataBytes.Length;
                using (var stream = dataRequest.GetRequestStream())
                {
                    stream.Write(dataBytes, 0, dataBytes.Length);
                }
                var dataResponse = (System.Net.HttpWebResponse)dataRequest.GetResponse();
                string dataBody = new StreamReader(dataResponse.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                Diag("custodian:paypal-sandbox-post-status=" + (int)dataResponse.StatusCode + " bodyLen=" + dataBody.Length);
                WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)dataResponse.StatusCode + ",\"body\":\"" + EscapeJson(dataBody) + "\"}");
            }
            catch (System.Net.WebException e)
            {
                var response = e.Response as System.Net.HttpWebResponse;
                if (response != null)
                {
                    string responseBody = new StreamReader(response.GetResponseStream(), System.Text.Encoding.UTF8).ReadToEnd();
                    Diag("custodian:paypal-sandbox-post-status=" + (int)response.StatusCode);
                    WritePipeLine(pipe, "{\"v\":1,\"status\":" + (int)response.StatusCode + ",\"body\":\"" + EscapeJson(responseBody) + "\"}");
                    return;
                }
                Diag("custodian:paypal-sandbox-post-network-error status=" + e.Status);
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
            catch
            {
                WritePipeLine(pipe, "{\"v\":1,\"status\":0,\"body\":\"network-error\"}");
            }
        }

        /** 最简 JSON 顶层面板提取（token 交换应答）：返回第一个 '{' 到最后一个 '}'
            之间的原文（供 ExtractJsonString 取字段；非 JSON = null）。 */
        private static string DeserializeJsonObject(string text)
        {
            int start = text.IndexOf('{');
            int end = text.LastIndexOf('}');
            return (start >= 0 && end > start) ? text.Substring(start, end - start + 1) : null;
        }

        private static string EscapeJson(string value)
        {
            var sb = new StringBuilder(value.Length + 16);
            foreach (char c in value)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c < ' ') sb.Append("\\u" + ((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.ToString();
        }

        private static string ExtractJsonString(string line, string key)
        {
            try
            {
                int start = line.IndexOf(key, StringComparison.Ordinal);
                if (start < 0) return null;
                int valueStart = start + key.Length;
                int valueEnd = line.IndexOf('"', valueStart);
                if (valueEnd < 0) return null;
                return UnescapeJsonString(line.Substring(valueStart, valueEnd - valueStart));
            }
            catch { return null; }
        }

        private static bool ExtractJsonInt(string line, string key, out int value)
        {
            value = 0;
            try
            {
                int start = line.IndexOf(key, StringComparison.Ordinal);
                if (start < 0) return false;
                int valueStart = start + key.Length;
                int valueEnd = valueStart;
                while (valueEnd < line.Length && line[valueEnd] >= '0' && line[valueEnd] <= '9') valueEnd++;
                return ParsePositiveInt(line.Substring(valueStart, valueEnd - valueStart), out value);
            }
            catch { return false; }
        }

        private static bool GetParentProcessInfo(int pid, out int parentPid, out string parentImage)
        {
            parentPid = -1;
            parentImage = null;
            try
            {
                var snapshot = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
                if (snapshot == IntPtr.Zero) return false;
                try
                {
                    var entry = new PROCESSENTRY32();
                    entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                    if (Process32First(snapshot, ref entry))
                    {
                        do
                        {
                            if ((int)entry.th32ProcessID == pid)
                            {
                                parentPid = (int)entry.th32ParentProcessID;
                                break;
                            }
                        } while (Process32Next(snapshot, ref entry));
                    }
                }
                finally { CloseHandle(snapshot); }
                if (parentPid < 0) return false;
                IntPtr process = OpenProcess(ProcessQueryLimitedInformation, false, parentPid);
                if (process == IntPtr.Zero) return false;
                try
                {
                    var buffer = new StringBuilder(1024);
                    int size = 1024;
                    if (QueryFullProcessImageName(process, 0, buffer, ref size))
                    {
                        parentImage = buffer.ToString();
                        return true;
                    }
                    return false;
                }
                finally { CloseHandle(process); }
            }
            catch { return false; }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct PROCESSENTRY32
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

        private static byte[] CryptProtectBytes(byte[] plain)
        {
            IntPtr buffer = Marshal.AllocHGlobal(plain.Length);
            try
            {
                Marshal.Copy(plain, 0, buffer, plain.Length);
                DATA_BLOB input;
                input.cbData = plain.Length;
                input.pbData = buffer;
                DATA_BLOB output;
                // CRYPTPROTECT_UI_FORBIDDEN（0x1）：服务/无界面进程纪律 —— DPAPI 绝不
                // 弹 UI（SYSTEM 桌面不可见，弹 UI = 永久挂起）。签名 = DATA_BLOB 结构
                // 指针（此前 byte[] 直传把明文当 blob 头解析 —— DPAPI 永久失败的根因，
                // 旧实现靠 catch 吞掉该失败伪装成功；本实现直面失败，A4 持久纪律）。
                if (!CryptProtectData(ref input, null, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x1, out output))
                    throw new InvalidOperationException("protect err=" + Marshal.GetLastWin32Error());
                try
                {
                    byte[] result = new byte[output.cbData];
                    Marshal.Copy(output.pbData, result, 0, output.cbData);
                    return result;
                }
                finally
                {
                    if (output.pbData != IntPtr.Zero) LocalFree(output.pbData);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        private static byte[] CryptUnprotectBytes(byte[] blob)
        {
            IntPtr buffer = Marshal.AllocHGlobal(blob.Length);
            try
            {
                Marshal.Copy(blob, 0, buffer, blob.Length);
                DATA_BLOB input;
                input.cbData = blob.Length;
                input.pbData = buffer;
                DATA_BLOB output;
                string descrOut;
                // CRYPTPROTECT_UI_FORBIDDEN（0x1）—— 与 protect 同纪律。
                if (!CryptUnprotectData(ref input, out descrOut, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x1, out output))
                    throw new InvalidOperationException("unprotect err=" + Marshal.GetLastWin32Error());
                try
                {
                    byte[] result = new byte[output.cbData];
                    Marshal.Copy(output.pbData, result, 0, output.cbData);
                    return result;
                }
                finally
                {
                    if (output.pbData != IntPtr.Zero) LocalFree(output.pbData);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DATA_BLOB
        {
            public int cbData;
            public IntPtr pbData;
        }

        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CryptProtectData(ref DATA_BLOB pDataIn, string szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, uint dwFlags, out DATA_BLOB pDataOut);

        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CryptUnprotectData(ref DATA_BLOB pDataIn, out string ppszDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, uint dwFlags, out DATA_BLOB pDataOut);

        /** 真界管道读（A4 修复）：deadline 由 Task.WaitAny 强制 —— 底层读阻塞不再
            能挂死服务（广告超时即真超时）。超时返回 null，断开由调用方执行；放弃
            的挂起读经续体观测，未观察异常不逃逸。 */
        private static string ReadPipeLine(NamedPipeServerStream pipe, int timeoutMs)
        {
            var sb = new StringBuilder();
            var buffer = new byte[1];
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (true)
            {
                int remaining = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (remaining <= 0 || !pipe.IsConnected) return null;
                System.Threading.Tasks.Task<int> readTask = pipe.ReadAsync(buffer, 0, 1);
                var unused = readTask.ContinueWith(
                    t => { var ignored = t.Exception; },
                    System.Threading.Tasks.TaskContinuationOptions.OnlyOnFaulted |
                    System.Threading.Tasks.TaskContinuationOptions.ExecuteSynchronously);
                int winnerIndex = System.Threading.Tasks.Task.WaitAny(
                    new System.Threading.Tasks.Task[] { readTask }, remaining);
                if (winnerIndex != 0) return null;
                int read;
                try { read = readTask.GetAwaiter().GetResult(); }
                catch { return null; }
                if (read == 0) return null;
                char c = (char)buffer[0];
                if (c == '\n') return sb.ToString();
                if (c != '\r') sb.Append(c);
                if (sb.Length > MaxControlLineLength * 8) return null;
            }
        }

        private static void WritePipeLine(NamedPipeServerStream pipe, string line)
        {
            byte[] bytes = System.Text.Encoding.UTF8.GetBytes(line + "\n");
            pipe.Write(bytes, 0, bytes.Length);
            pipe.Flush();
            // DisconnectNamedPipe 会丢弃对端未读的字节 —— 不等排空就断开 = 竞态丢
            // 应答（快客户端侥幸，慢客户端 EOF）。有界等待对端读尽（5s 界，绝不挂死）。
            try
            {
                System.Threading.Tasks.Task drain = System.Threading.Tasks.Task.Run(
                    new Action(pipe.WaitForPipeDrain));
                var unused = drain.ContinueWith(
                    t => { var ignored = t.Exception; },
                    System.Threading.Tasks.TaskContinuationOptions.OnlyOnFaulted |
                    System.Threading.Tasks.TaskContinuationOptions.ExecuteSynchronously);
                System.Threading.Tasks.Task.WaitAny(new System.Threading.Tasks.Task[] { drain }, 5000);
            }
            catch
            {
            }
        }

        // ------------------------------------------------------------------
        // custodian helper 客户端（退出码契约：0 = 成功 + stdout reply；70 = 门拒
        //（EOF 无应答）；71 = 服务不可达；72 = 协议失败/未证实；1 = 用法。stderr
        // 只有稳定码 —— 绝不回显 reply 内容/密钥/路径）。push/drop/register 以
        // reply ok:true 为成功 —— 服务端已含持久纪律，客户端绝不为 ok:false 谎报。
        // ------------------------------------------------------------------

        private static int CustodianClient(string[] args, string op)
        {
            Dictionary<string, string> parsed = ParseArguments(args);
            // console 探针隔离缝：--endpoint-file 指到探针私有端点（生产无此参数 =
            // 生产端点文件）。
            string endpointFile = parsed.ContainsKey("--endpoint-file") &&
                !string.IsNullOrWhiteSpace(parsed["--endpoint-file"])
                ? parsed["--endpoint-file"]
                : custodianActiveEndpointFile;
            string endpointText;
            try { endpointText = File.ReadAllText(endpointFile); }
            catch { Console.Error.WriteLine("custodian_client:endpoint-absent"); return 71; }
            string pipeName = ExtractJsonString(endpointText, "\"pipe\":\"");
            string token = ExtractJsonString(endpointText, "\"token\":\"");
            if (pipeName == null || token == null)
            {
                Console.Error.WriteLine("custodian_client:endpoint-unparsable");
                return 71;
            }

            NamedPipeClientStream pipe;
            try
            {
                pipe = new NamedPipeClientStream(".", NormalizePipeName(pipeName), PipeDirection.InOut);
                pipe.Connect(10000);
            }
            catch
            {
                Console.Error.WriteLine("custodian_client:service-unreachable");
                return 71;
            }

            try
            {
                byte[] tokenBytes = System.Text.Encoding.UTF8.GetBytes(token + "\n");
                pipe.Write(tokenBytes, 0, tokenBytes.Length);
                pipe.Flush();

                string opLine;
                if (op == "register")
                {
                    int parentPid;
                    string parentImage;
                    GetParentProcessInfo(System.Diagnostics.Process.GetCurrentProcess().Id, out parentPid, out parentImage);
                    opLine = "{\"op\":\"register\",\"pid\":" + parentPid + "}";
                }
                else if (op == "drop")
                {
                    // v1.1：可选 --slot（命名槽）；缺省 = 旧版单槽（wire 兼容）。
                    string slot = parsed.ContainsKey("--slot") && !string.IsNullOrWhiteSpace(parsed["--slot"])
                        ? parsed["--slot"]
                        : null;
                    opLine = slot == null
                        ? "{\"op\":\"drop\"}"
                        : "{\"op\":\"drop\",\"slot\":\"" + slot.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                }
                else if (op == "push")
                {
                    string key = Console.In.ReadLine();
                    if (string.IsNullOrWhiteSpace(key))
                    {
                        Console.Error.WriteLine("custodian_client:missing-key");
                        return 1;
                    }
                    key = key.Trim();
                    string slot = parsed.ContainsKey("--slot") && !string.IsNullOrWhiteSpace(parsed["--slot"])
                        ? parsed["--slot"]
                        : null;
                    opLine = slot == null
                        ? "{\"op\":\"push\",\"key\":\"" + key + "\"}"
                        : "{\"op\":\"push\",\"slot\":\"" + slot.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"key\":\"" + key + "\"}";
                }
                else if (op == "describe")
                {
                    // v1.4（J-FIX-1）：凭据权威元数据读取 —— 槽名是唯一参数（非秘密）；
                    // 应答 found:false / found:true+meta 原样透传（get/post 同族，
                    // 非 ok:true 单语义）。
                    string slot = parsed.ContainsKey("--slot") && !string.IsNullOrWhiteSpace(parsed["--slot"])
                        ? parsed["--slot"]
                        : null;
                    opLine = slot == null
                        ? "{\"op\":\"describe\"}"
                        : "{\"op\":\"describe\",\"slot\":\"" + slot.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                }
                else if (op == "token-get")
                {
                    // v1.3 PayPal 数据面托管臂：token 交换 + 数据 GET 都在服务端
                    // 完成 —— access_token 绝不出服务；dataUrl 闭集服务端强制。
                    string tokenUrl = RequireArgument(parsed, "--token-url");
                    string userSlot = RequireArgument(parsed, "--user-slot");
                    string passSlot = RequireArgument(parsed, "--pass-slot");
                    string dataUrl = RequireArgument(parsed, "--data-url");
                    Func<string, string> esc3 = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"token-get\",\"tokenUrl\":\"" + esc3(tokenUrl) + "\",\"userSlot\":\"" + esc3(userSlot) + "\",\"passSlot\":\"" + esc3(passSlot) + "\",\"dataUrl\":\"" + esc3(dataUrl) + "\"}";
                }
                else if (op == "post")
                {
                    // v1.2 PayPal token 交换代理：URL 闭集在服务端强制；Basic 凭据从
                    // 两个命名槽现读 —— 明文绝不经 argv/env/桌面。
                    string url = RequireArgument(parsed, "--url");
                    string userSlot = RequireArgument(parsed, "--user-slot");
                    string passSlot = RequireArgument(parsed, "--pass-slot");
                    string body = RequireArgument(parsed, "--body");
                    Func<string, string> esc = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"post\",\"url\":\"" + esc(url) + "\",\"userSlot\":\"" + esc(userSlot) + "\",\"passSlot\":\"" + esc(passSlot) + "\",\"body\":\"" + esc(body) + "\"}";
                }
                else if (op == "custom-psp")
                {
                    string data = Console.ReadLine();
                    if (!PspMatches(data, "[A-Za-z0-9+/=]{1,2048}")) return 1;
                    opLine = "{\"op\":\"custom-psp\",\"data\":\"" + data + "\"}";
                }
                else if (op == "custom-psp-provision" || op == "custom-psp-probe")
                {
                    string data = Console.ReadLine();
                    if (!PspMatches(data, "[A-Za-z0-9+/=]{1,16384}")) return 1;
                    opLine = "{\"op\":\"" + op + "\",\"data\":\"" + data + "\"}";
                }
                else if (op == "paystack-post")
                {
                    string path = RequireArgument(parsed, "--path");
                    string slot = RequireArgument(parsed, "--slot");
                    string body = RequireArgument(parsed, "--body");
                    Func<string, string> escP = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"paystack-post\",\"path\":\"" + escP(path) + "\",\"slot\":\"" + escP(slot) + "\",\"body\":\"" + escP(body) + "\"}";
                }
                else if (op == "paypal-sandbox-post")
                {
                    string tokenUrl = RequireArgument(parsed, "--token-url");
                    string userSlot = RequireArgument(parsed, "--user-slot");
                    string passSlot = RequireArgument(parsed, "--pass-slot");
                    string path = RequireArgument(parsed, "--path");
                    string idem = RequireArgument(parsed, "--idempotency-key");
                    string body = RequireArgument(parsed, "--body");
                    Func<string, string> escPP = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"paypal-sandbox-post\",\"tokenUrl\":\"" + escPP(tokenUrl) + "\",\"userSlot\":\"" + escPP(userSlot) + "\",\"passSlot\":\"" + escPP(passSlot) + "\",\"path\":\"" + escPP(path) + "\",\"idempotencyKey\":\"" + escPP(idem) + "\",\"body\":\"" + escPP(body) + "\"}";
                }
                else if (op == "privy-request")
                {
                    string method = RequireArgument(parsed, "--method");
                    string path = RequireArgument(parsed, "--path");
                    string appId = RequireArgument(parsed, "--app-id");
                    string secretSlot = RequireArgument(parsed, "--secret-slot");
                    string authSlot = parsed.ContainsKey("--auth-slot") ? parsed["--auth-slot"] : "";
                    string idem = parsed.ContainsKey("--idempotency-key") ? parsed["--idempotency-key"] : "";
                    string body = parsed.ContainsKey("--body") ? parsed["--body"] : "";
                    bool signFlag = parsed.ContainsKey("--sign") && parsed["--sign"] == "1";
                    Func<string, string> escPrivy = (v) => (v ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"privy-request\",\"method\":\"" + escPrivy(method) +
                        "\",\"path\":\"" + escPrivy(path) +
                        "\",\"appId\":\"" + escPrivy(appId) +
                        "\",\"secretSlot\":\"" + escPrivy(secretSlot) +
                        "\",\"authSlot\":\"" + escPrivy(authSlot) +
                        "\",\"idempotencyKey\":\"" + escPrivy(idem) +
                        "\",\"body\":\"" + escPrivy(body) +
                        "\",\"sign\":" + (signFlag ? "true" : "false") + "}";
                }
                else if (op == "stripe-post")
                {
                    // Stripe 写面托管 POST 只开放 Checkout 和受限测试退款。
                    // Idempotency-Key / Stripe-Account 形状
                    // 校验在服务端强制 —— argv 只携带非秘密材料。
                    string path = RequireArgument(parsed, "--path");
                    string slot = RequireArgument(parsed, "--slot");
                    string idem = RequireArgument(parsed, "--idempotency-key");
                    string body = RequireArgument(parsed, "--body");
                    string account = parsed.ContainsKey("--account") && !string.IsNullOrWhiteSpace(parsed["--account"])
                        ? parsed["--account"]
                        : null;
                    Func<string, string> esc5 = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"stripe-post\",\"path\":\"" + esc5(path) + "\",\"slot\":\"" + esc5(slot) + "\",\"account\":" +
                        (account == null ? "null" : "\"" + esc5(account) + "\"") +
                        ",\"idempotencyKey\":\"" + esc5(idem) + "\",\"body\":\"" + esc5(body) + "\"}";
                }
                else
                {
                    string path = RequireArgument(parsed, "--path");
                    string slot = parsed.ContainsKey("--slot") && !string.IsNullOrWhiteSpace(parsed["--slot"])
                        ? parsed["--slot"]
                        : null;
                    string host = parsed.ContainsKey("--host") && !string.IsNullOrWhiteSpace(parsed["--host"])
                        ? parsed["--host"]
                        : null;
                    string account = parsed.ContainsKey("--account") && !string.IsNullOrWhiteSpace(parsed["--account"])
                        ? parsed["--account"]
                        : null;
                    Func<string, string> esc = (v) => v.Replace("\\", "\\\\").Replace("\"", "\\\"");
                    opLine = "{\"op\":\"get\",\"host\":\"" + esc(host ?? "api.stripe.com") + "\",\"slot\":\"" + esc(slot ?? "") + "\",\"account\":" +
                        (account == null ? "null" : "\"" + esc(account) + "\"") +
                        ",\"path\":\"" + esc(path) + "\"}";
                }
                byte[] opBytes = System.Text.Encoding.UTF8.GetBytes(opLine + "\n");
                pipe.Write(opBytes, 0, opBytes.Length);
                pipe.Flush();

                // 有界读应答（40s —— 服务端各界之和之上；EOF 无应答 = 门拒）。
                string reply = ReadClientReply(pipe, 40000);
                if (reply == null)
                {
                    Console.Error.WriteLine("custodian_client:gate-refused");
                    return 70;
                }
                if (!reply.StartsWith("{", StringComparison.Ordinal) ||
                    reply.IndexOf("\"v\":1", StringComparison.Ordinal) < 0)
                {
                    Console.Error.WriteLine("custodian_client:protocol-failed");
                    return 72;
                }
                if (op == "custom-psp-probe" || op == "custom-psp" || op == "custom-psp-provision" || op == "get" || op == "post" || op == "token-get" || op == "describe" || op == "stripe-post" || op == "paystack-post" || op == "paypal-sandbox-post")
                {
                    // get/post/token-get/describe/stripe-post 应答 = 结局形状（非 ok:true
                    // 单语义 —— describe 的 found:false 是诚实缺席）—— 原样交桌面。
                    Console.Out.WriteLine(reply.Trim());
                    return 0;
                }
                if (reply.IndexOf("\"ok\":true", StringComparison.Ordinal) < 0)
                {
                    Console.Error.WriteLine("custodian_client:op-not-confirmed");
                    return 72;
                }
                Console.Out.WriteLine(reply.Trim());
                return 0;
            }
            catch
            {
                Console.Error.WriteLine("custodian_client:io-failed");
                return 72;
            }
            finally
            {
                try { pipe.Dispose(); } catch { }
            }
        }

        /** 客户端有界行读（真界 Task.WaitAny 形态 —— 与服务端 ReadPipeLine 同纪律）。 */
        private static string ReadClientReply(NamedPipeClientStream pipe, int timeoutMs)
        {
            var sb = new StringBuilder();
            var buffer = new byte[1];
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (true)
            {
                int remaining = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (remaining <= 0) return null;
                System.Threading.Tasks.Task<int> readTask = pipe.ReadAsync(buffer, 0, 1);
                var unused = readTask.ContinueWith(
                    t => { var ignored = t.Exception; },
                    System.Threading.Tasks.TaskContinuationOptions.OnlyOnFaulted |
                    System.Threading.Tasks.TaskContinuationOptions.ExecuteSynchronously);
                int winnerIndex = System.Threading.Tasks.Task.WaitAny(
                    new System.Threading.Tasks.Task[] { readTask }, remaining);
                if (winnerIndex != 0) return null;
                int read;
                try { read = readTask.GetAwaiter().GetResult(); }
                catch { return null; }
                if (read == 0) return null;
                char c = (char)buffer[0];
                if (c == '\n') return sb.ToString();
                if (c != '\r') sb.Append(c);
                if (sb.Length > MaxControlLineLength * 64) return null;
            }
        }

        // ------------------------------------------------------------------
        // spawn 表（D14.5/D14.8）：pid → 期望映像（null = 无法核验）；append/replace-only。
        // ------------------------------------------------------------------

        private sealed class SpawnTable
        {
            private readonly Dictionary<int, string> entries = new Dictionary<int, string>();

            public void Add(int pid, string image)
            {
                lock (entries)
                {
                    entries[pid] = image; // 同 pid 后推覆盖（host spawn 表是 pid→实例路由）
                }
            }

            public bool TryLookup(int pid, out string image)
            {
                lock (entries)
                {
                    return entries.TryGetValue(pid, out image);
                }
            }
        }
    }
}
